import { access, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { loadConfig, type Config } from '../config.js';
import { drawnFrom, expandProbes } from '../conformance/probes.js';
import { caseSiteProblems, type CaseFile } from '../conformance/schema.js';
import { planReferences, referenceDraftIds, type PlannedRule, type ReferencePlan } from '../conformance/lockReferences.js';
import { REFERENCE_SUFFIX, referenceRel } from '../conformance/reference.js';
import { LINK_SUFFIX, linkedRules, linkRel } from '../proof/link.js';
import { planLinks, type LinkPlan } from '../proof/lockLinks.js';
import { loadCases } from '../conformance/store.js';
import { MAIN_SUITE, evidenceDraftsName, evidenceReviewName, listSuites, suiteOfRule, type Suite } from '../suites.js';
import { isRepoRelativePosixPath, loadContract, moduleUnderDir, saveContract, type Contract } from '../evidence/contract.js';
import { evidenceRuleId, isEvidenceFilePath } from '../evidence/writer.js';
import { extractRules, type Extraction } from '../extract/extract.js';
import type { CostMeter } from '../llm/meter.js';
import { CostCeilingError, LlmError, type LlmClient } from '../llm/types.js';
import { reviewRules, type ReviewResult } from '../review/review.js';
import { NO_EVIDENCE_KINDS, RuleSetSchema, SPEC_ID_PATTERN, isUnpinned, type Rule, type RuleSet } from '../rules/schema.js';
import { draftsDir, loadDraftSets, loadRuleSets, saveRuleSet } from '../rules/store.js';
import { activeRules, isOlderSpec, isSuperseded, specDate, supersedeState } from '../rules/supersede.js';
import { detectSuperseded, type Candidate, type SupersedeProposal } from '../supersede/detect.js';
import { renderSupersedeSection } from '../supersede/review.js';
import { loadSupersedesDrafts, saveSupersedesDraft, supersedesDraftPath, supersedesReviewPath } from '../supersede/store.js';
import { rulePrefix } from '../specs/superpowers.js';
import type { SpecAdapter, SpecDoc } from '../specs/types.js';
import { lockAccept, lockNeeds, unguardedReminder, unguardedSuiteOf, type CliResult } from '../verify.js';
import { hashFile } from './hash.js';
import { checkLock, readLock, type LockViolation } from './lock.js';

export type LockDeps = {
  adapter: SpecAdapter;
  extractor: LlmClient;
  reviewers: LlmClient[];
  /** reasons a reviewer is not in `reviewers` (e.g. no Gemini key) */
  skipped: string[];
  meter: CostMeter;
};

const NL = '\n';
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const posix = (p: string): string => p.split('\\').join('/').replace(/^\.\//, '');
const draftRel = (spec: SpecDoc): string => `.lemmata/drafts/${spec.specId}.rules.yaml`;

/** Locked rules/config files that changed since lock.json was written (none when there is no lock yet). */
async function tamperedSinceLock(root: string, everything?: { creating: Set<string> }): Promise<LockViolation[]> {
  const found = await checkLock(root, await loadConfig(root));
  if (found === 'missing') return [];
  // with drafts to promote, every locked file counts (a hash would bless an agent's edit to evidence or protected files),
  // except paths this accept is itself about to create
  if (everything) return found.filter((v) => !(v.change === 'added' && everything.creating.has(v.path)));
  return found.filter((v) => v.path.startsWith('.lemmata/rules/') || v.path.startsWith('.lemmata/contracts/') || v.path === '.lemmata/config.yaml');
}
const shownViolation = (v: LockViolation): string => `${v.path} (${v.change})`;

/**
 * L3 evidence needs a fast-check property test; without fast-check in the repo the drafter skips every L3 rule after
 * the model calls are paid for. Says so at accept time, for main-suite rules (other suites resolve from their own root).
 */
function fastCheckWarning(root: string, rules: readonly Rule[]): string | null {
  const ids = rules.filter((r) => r.target_level === 'L3' && r.suite === undefined).map((r) => r.id);
  if (ids.length === 0) return null;
  try {
    createRequire(join(root, 'package.json')).resolve('fast-check');
    return null;
  } catch {
    return `⚠ ${ids.length} rule(s) target L3 (${ids.join(', ')}), which needs fast-check property tests, but fast-check is not installed: add it (e.g. pnpm add -D fast-check) before \`lemmata evidence\`.`;
  }
}

const CHANGE_FIELDS = ['statement', 'criticality', 'target_level', 'pinned', 'kind', 'witness', 'suite', 'supersededBy'] as const;
type ChangeField = (typeof CHANGE_FIELDS)[number];
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
const shown = (f: ChangeField, v: unknown): string =>
  f === 'suite' ? String(v ?? MAIN_SUITE) : f === 'statement' || f === 'witness' ? JSON.stringify(v ?? null) : f === 'pinned' ? canon(v) : f === 'supersededBy' ? (v === undefined ? 'none' : canon(v)) : String(v);

type FieldChange = { field: ChangeField; from: string; to: string };
type RuleChange = { id: string; fields: FieldChange[] | 'dropped' };

/** Weakenings (§6.8): any locked rule that changed in a guarded field or vanished from the draft. */
function changesAgainst(locked: RuleSet | undefined, draft: RuleSet): RuleChange[] {
  if (!locked) return [];
  const byId = new Map(draft.rules.map((r) => [r.id, r]));
  const found: RuleChange[] = [];
  for (const old of locked.rules) {
    const now: Rule | undefined = byId.get(old.id);
    if (!now) {
      found.push({ id: old.id, fields: 'dropped' });
      continue;
    }
    const fields = CHANGE_FIELDS.filter((f) =>
      f === 'suite' ? (old.suite ?? MAIN_SUITE) !== (now.suite ?? MAIN_SUITE) : canon(old[f]) !== canon(now[f]),
    ).map((f) => ({
      field: f,
      from: shown(f, old[f]),
      to: shown(f, now[f]),
    }));
    if (fields.length > 0) found.push({ id: old.id, fields });
  }
  return found;
}

const fieldLine = (f: FieldChange): string => `${f.field}: ${f.from} → ${f.to}`;

function changeLines(c: RuleChange): string[] {
  if (c.fields === 'dropped') return [`${c.id}: missing from draft (rule would be dropped)`];
  return [`${c.id}: changed ${c.fields.map((f) => f.field).join(', ')}`, ...c.fields.map((f) => `    ${fieldLine(f)}`)];
}

function renderReview(
  spec: SpecDoc,
  locked: RuleSet | undefined,
  ex: Extraction,
  rv: ReviewResult,
  skipped: string[],
  costUsd: number,
  supersede: { lines: string[]; problems: string[] },
): string {
  const lineOf = new Map(ex.set.rules.map((r) => [r.id, r.source.line]));
  const out: string[] = [`# Draft review: ${spec.specId}`, ''];
  out.push('Pin numbers by editing the draft YAML (replace each `TODO`), then run `lemmata lock --accept`.', '');
  if (skipped.length > 0) out.push(`⚠ ${skipped.length} reviewer(s) skipped - see Skipped`, '');
  out.push(
    `${ex.set.rules.length} rules · ${ex.ambiguities.length} need a number · ${ex.rejected.length} rejected · cost $${costUsd.toFixed(2)}`,
    '',
  );
  const section = (title: string, lines: string[]) => {
    if (lines.length > 0) out.push(`## ${title}`, '', ...lines, '');
  };
  section(
    'Pin these',
    ex.ambiguities.map((a) => `- ${a.ruleId}: "${a.phrase}" - ${a.question} (${spec.path}:${lineOf.get(a.ruleId) ?? '?'})`),
  );
  section(
    'Reviewer findings',
    rv.findings.map(
      (f) => {
        const at = f.line !== null ? ` (line ${f.line})` : f.citedLine !== null ? ' (line unverified)' : '';
        return `- ${f.ruleId ?? 'missing'}: ${f.problem}${at} - ${f.detail} [${f.reviewer}]`;
      },
    ),
  );
  section(
    'Changed from locked rules',
    changesAgainst(locked, ex.set).flatMap((c) =>
      c.fields === 'dropped'
        ? []
        : [`- ${c.id} (accepting this draft needs --allow-changes)`, ...c.fields.map((f) => `  - ${fieldLine(f)}`)],
    ),
  );
  section(
    'Rejected by quote check',
    ex.rejected.map((r) => `- "${r.statement}" - model cited line ${r.citedLine} (quote not found): "${r.quote}"`),
  );
  section(
    'Dropped from locked rules',
    ex.dropped.map((id) => `- ${id} (accepting this draft needs --allow-changes)`),
  );
  if (supersede.lines.length > 0) out.push(...supersede.lines);
  const noEvidence = ex.set.rules.filter((r) => NO_EVIDENCE_KINDS.has(r.kind));
  section(
    'No evidence will be written',
    noEvidence.length === 0
      ? []
      : [
          '`lemmata evidence` skips these kinds: they stand for assumptions about things outside the repository. If a rule',
          'describes the repository\'s own code (a route, a flag, a response), change the kind to "behavior" before accepting.',
          '',
          ...noEvidence.map((r) => `- ${r.id} (${r.kind}): ${r.statement}`),
        ],
  );
  section('Problems', [...ex.problems, ...supersede.problems].map((p) => `- ${p}`));
  const suiteNames = [...new Set(ex.set.rules.map((r) => r.suite).filter((s): s is string => s !== undefined && s !== MAIN_SUITE))];
  for (const name of suiteNames) {
    section(`Suite: ${name}`, ex.set.rules.filter((r) => r.suite === name).map((r) => `- ${r.id}: ${r.statement}`));
  }
  section('Skipped', skipped.map((s) => `- ${s}`));
  return out.join(NL);
}

async function writeDraft(root: string, spec: SpecDoc, ex: Extraction, md: string): Promise<void> {
  const dir = draftsDir(root);
  await mkdir(dir, { recursive: true });
  // review first: a lone yaml must never be promotable after a failed md write
  await writeFile(join(dir, `${spec.specId}.review.md`), md, 'utf8');
  await writeFile(join(dir, `${spec.specId}.rules.yaml`), stringify(ex.set), 'utf8');
}

/** The active rules of each locked or drafted spec in `sets` dated strictly before `specPath`. */
export function olderCandidates(specId: string, specPath: string, sets: RuleSet[]): Candidate[] {
  const state = supersedeState(sets);
  return sets
    .filter((s) => s.specId !== specId && isOlderSpec(s.spec, specPath))
    .map((s) => ({ specId: s.specId, specPath: s.spec, rules: activeRules(s, state) }));
}

/**
 * The superseded-rule check for one spec's rules against `older` candidates, with its review-file lines.
 * A failed model call only skips the check (`notRun`, and the lines say so); a cost ceiling propagates.
 */
export async function runSupersedeCheck(
  spec: SpecDoc,
  newRules: Rule[],
  older: Candidate[],
  llm: LlmClient,
): Promise<{ proposals: SupersedeProposal[]; partial: number; lines: string[]; problems: string[]; notRun?: string }> {
  let found: Awaited<ReturnType<typeof detectSuperseded>> = { proposals: [], partial: [], problems: [] };
  let notRun: string | undefined;
  try {
    found = await detectSuperseded(spec, newRules, older, llm);
  } catch (e) {
    if (!(e instanceof LlmError)) throw e;
    notRun = e.message;
  }
  const statements = new Map<string, { statement: string; specPath: string }>([
    ...older.flatMap((c) => c.rules.map((r) => [r.id, { statement: r.statement, specPath: c.specPath }] as const)),
    ...newRules.map((r) => [r.id, { statement: r.statement, specPath: spec.path }] as const),
  ]);
  return {
    proposals: found.proposals,
    partial: found.partial.length,
    lines: renderSupersedeSection(spec.specId, found.proposals, found.partial, statements, notRun),
    problems: found.problems,
    ...(notRun === undefined ? {} : { notRun }),
  };
}

/**
 * A pending `.supersedes.yaml` may hold a person's confirm/reject edits: the check is not run again for its spec and
 * the file (and its review) stay as they are. Returns the line saying so, or null when none is pending.
 */
export async function pendingSupersedes(root: string, specId: string): Promise<string | null> {
  if (!(await exists(supersedesDraftPath(root, specId)))) return null;
  return `kept: .lemmata/drafts/${specId}.supersedes.yaml pending (superseded-rule check not run; delete it to check ${specId} again)`;
}

/** Refusal when locked rules, contracts or config changed since the last lock; null when they did not. */
export async function tamperRefusal(root: string): Promise<CliResult | null> {
  let tampered: LockViolation[];
  try {
    tampered = await tamperedSinceLock(root);
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  if (tampered.length === 0) return null;
  return fail(
    [
      'lemmata: locked rules, contracts or config changed since the last lock; drafting from them would bless the change:',
      ...tampered.map((t) => `  ${shownViolation(t)}`),
      'Restore these files, or approve them with `lemmata lock --accept --allow-changes`.',
    ].join(NL),
  );
}

export async function lockDraft(root: string, deps: LockDeps, opts: { spec?: string }): Promise<CliResult> {
  const all = await deps.adapter.listSpecs(root);
  const want = opts.spec === undefined ? undefined : posix(opts.spec);
  // oldest first, so a newer spec's superseded-rule check sees the rules drafted for older ones; undated specs last
  const specs = (want === undefined ? all : all.filter((s) => s.path === want))
    .map((s) => ({ s, date: specDate(s.path) }))
    .sort((a, b) => (a.date === b.date ? 0 : a.date === null ? 1 : b.date === null ? -1 : a.date < b.date ? -1 : 1))
    .map(({ s }) => s);
  if (specs.length === 0) {
    return fail(
      want === undefined
        ? 'lemmata: no specs found to draft rules from.'
        : `lemmata: no spec at "${want}"; known specs: ${all.map((s) => s.path).join(', ') || '(none)'}`,
    );
  }
  const byPrefix = new Map<string, string[]>();
  for (const s of all) byPrefix.set(rulePrefix(s.specId), [...(byPrefix.get(rulePrefix(s.specId)) ?? []), s.path]);
  const clashes = [...byPrefix].filter(([, paths]) => paths.length > 1);
  if (clashes.length > 0) {
    return fail(
      [
        'lemmata: these specs would share rule ids; rename one so their ids differ:',
        ...clashes.map(([prefix, paths]) => `  ${prefix}-NNN: ${paths.join(', ')}`),
      ].join(NL),
    );
  }
  const refused = await tamperRefusal(root);
  if (refused) return refused;
  let suites: Suite[];
  try {
    suites = listSuites(await loadConfig(root));
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  const existing = new Map((await loadRuleSets(root)).map((s) => [s.specId, s]));
  // candidates for the superseded-rule check: locked sets, each replaced by its draft once drafted in this run
  const pool = new Map(existing);
  const done: string[] = [];
  const kept: string[] = [];
  const lines: string[] = [];
  const skipped = [...deps.skipped];
  for (const [i, spec] of specs.entries()) {
    const draftPath = draftRel(spec);
    if (await exists(join(root, draftPath))) {
      kept.push(spec.path);
      lines.push(`draft kept: ${draftPath} (delete it to re-draft)`);
      continue;
    }
    const before = deps.meter.spentUsd;
    try {
      const ex = await extractRules(spec, deps.extractor, existing.get(spec.specId) ?? null, { suites });
      const rv = await reviewRules(spec, ex.set, deps.reviewers);
      skipped.push(...rv.skipped);
      pool.set(spec.specId, ex.set);
      const pending = await pendingSupersedes(root, spec.specId);
      // only the drafted rules still graded can replace an older rule (a carried marker keeps a rule superseded)
      const newer = activeRules(ex.set, supersedeState([...pool.values()]));
      const sup: { proposals: SupersedeProposal[]; lines: string[]; problems: string[]; notRun?: string } = pending
        ? { proposals: [], lines: [pending, ''], problems: [] }
        : await runSupersedeCheck(spec, newer, olderCandidates(spec.specId, spec.path, [...pool.values()]), deps.extractor);
      const md = renderReview(spec, existing.get(spec.specId), ex, rv, [...deps.skipped, ...rv.skipped], deps.meter.spentUsd - before, sup);
      await writeDraft(root, spec, ex, md);
      if (!pending) {
        await saveSupersedesDraft(root, spec.specId, sup.proposals);
        // this run's check is in the review above; an earlier `lock --check-superseded` review is stale now
        // (unless the check did not run: then the earlier review is all there is)
        if (sup.notRun === undefined) await rm(supersedesReviewPath(root, spec.specId), { force: true });
      }
      const replaced = sup.proposals.length > 0 ? `, ${sup.proposals.length} replaced rules proposed` : '';
      lines.push(
        `${spec.specId}: ${ex.set.rules.length} rules, ${ex.ambiguities.length} need a number${replaced} -> .lemmata/drafts/${spec.specId}.rules.yaml`,
        ...(pending ? [`  ${pending}`] : []),
        ...(sup.notRun !== undefined ? [`  superseded-rule check did not run: ${sup.notRun}`] : []),
      );
    } catch (e) {
      if (!(e instanceof LlmError || e instanceof CostCeilingError)) throw e;
      const notDone = [spec.path];
      for (const s of specs.slice(i + 1)) (await exists(join(root, draftRel(s))) ? kept : notDone).push(s.path);
      return fail(
        [
          `lemmata: ${e.message}`,
          ...(done.length > 0 ? [`drafts written: ${done.join(', ')}`] : []),
          ...(kept.length > 0 ? [`draft kept (already existed): ${kept.join(', ')}`] : []),
          `not done (nothing written for them): ${notDone.join(', ')}`,
          `cost so far: $${deps.meter.spentUsd.toFixed(2)}`,
        ].join(NL),
      );
    }
    done.push(spec.path);
  }
  return {
    exitCode: 0,
    summary:
      [
        ...lines,
        ...skipped.map((m) => `⚠ ${m}`),
        'Next: pin each TODO in the drafts (see .lemmata/drafts/*.review.md), then run `lemmata lock --accept`.',
        `cost: $${deps.meter.spentUsd.toFixed(2)}`,
      ].join(NL) + NL,
  };
}


type EvidenceFile = { suite: string; specId: string; path: string; target: string; draft: string; content: Buffer };

async function walk(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
    if (e.isDirectory()) out.push(...(await walk(dir, rel)));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

/** `<specId>/<path>` for main drafts, `evidence-<suite>/<specId>/<path>` for another suite's. */
const draftLabel = (f: EvidenceFile): string =>
  f.suite === MAIN_SUITE ? `${f.specId}/${f.path}` : `${evidenceDraftsName(f.suite)}/${f.specId}/${f.path}`;

/** Evidence drafts of every suite: `.lemmata/drafts/evidence/` (main) and `.lemmata/drafts/evidence-<suite>/`. */
async function loadEvidenceDrafts(root: string, suites: Suite[]): Promise<EvidenceFile[]> {
  let names: string[];
  try {
    names = (await readdir(draftsDir(root), { withFileTypes: true }))
      .filter((e) => e.isDirectory() && (e.name === 'evidence' || e.name.startsWith('evidence-')))
      .map((e) => e.name)
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const files: EvidenceFile[] = [];
  for (const name of names) {
    const suite = suites.find((s) => evidenceDraftsName(s.name) === name);
    if (!suite) {
      throw new Error(
        `evidence draft directory "${name}" names unknown suite "${name.slice('evidence-'.length)}"; known suites: ${suites.map((s) => s.name).join(', ')}`,
      );
    }
    const base = join(draftsDir(root), name);
    const specIds = (await readdir(base, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const specId of specIds) {
      if (!SPEC_ID_PATTERN.test(specId)) throw new Error(`evidence draft directory "${specId}" is not a valid spec id`);
      for (const path of await walk(join(base, specId))) {
        if (!isRepoRelativePosixPath(path)) throw new Error(`evidence draft path "${specId}/${path}" is not a safe relative path`);
        const parts = path.split('/');
        files.push({
          suite: suite.name,
          specId,
          path,
          target: join(root, ...suite.evidenceDir.split('/'), specId, ...parts),
          draft: join(base, specId, ...parts),
          content: await readFile(join(base, specId, ...parts)),
        });
      }
    }
  }
  return files;
}

async function loadContractDrafts(root: string): Promise<Contract[]> {
  let names: string[];
  try {
    names = await readdir(draftsDir(root));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: Contract[] = [];
  for (const n of names.filter((x) => x.endsWith('.contract.yaml')).sort()) {
    const c = await loadContract(root, n.slice(0, -'.contract.yaml'.length), 'draft');
    if (c) out.push(c);
  }
  return out;
}

type CaseDraft = { ruleId: string; file: CaseFile };
const CASES_SUFFIX = '.cases.json';
const caseDraftRel = (ruleId: string): string => `.lemmata/drafts/${ruleId}${CASES_SUFFIX}`;
const caseLockedRel = (ruleId: string): string => `.lemmata/conformance/${ruleId}${CASES_SUFFIX}`;

/** Drafted case sets, schema-checked; one that already carries probeInputs is refused (lemmata expands them). */
async function loadCaseDrafts(root: string): Promise<CaseDraft[]> {
  const names = (await readdir(draftsDir(root)).catch(() => [] as string[])).filter((n) => n.endsWith(CASES_SUFFIX)).sort();
  const out: CaseDraft[] = [];
  for (const n of names) {
    const ruleId = n.slice(0, -CASES_SUFFIX.length);
    const file = await loadCases(root, ruleId, 'draft');
    if (!file) continue;
    if (file.probeInputs !== undefined) {
      throw new Error(`${caseDraftRel(ruleId)} carries probeInputs; lemmata expands them from probes when locking: remove them from the draft`);
    }
    out.push({ ruleId, file });
  }
  return out;
}

function contractChanges(locked: Contract | null, draft: Contract): { approvals: string[]; notes: string[] } {
  const sorted = (r: string[]): string => [...new Set(r)].sort().join(',');
  const lines: string[] = [];
  const notes: string[] = [];
  const oldScopes = locked?.scopes ?? {};
  const newScopes = draft.scopes ?? {};
  for (const ruleId of [...new Set([...Object.keys(oldScopes), ...Object.keys(newScopes)])].sort()) {
    const was = oldScopes[ruleId];
    const is = newScopes[ruleId];
    if (is === undefined) notes.push(`contract: scope ${ruleId} removed (scored on whole files again)`);
    else if (sorted(was ?? []) !== sorted(is) || was === undefined) {
      lines.push(`contract: scope ${ruleId} ${was === undefined ? '-' : sorted(was) || '-'} -> ${sorted(is) || '-'}`);
    }
  }
  if (!locked) return { approvals: lines, notes };
  const now = new Map(draft.entries.map((e) => [`${e.module}#${e.export}`, e]));
  for (const old of locked.entries) {
    const key = `${old.module}#${old.export}`;
    const e = now.get(key);
    if (!e) {
      lines.push(`contract: ${key} (dropped)`);
      continue;
    }
    if (e.signature !== old.signature) lines.push(`contract: ${key} signature ${old.signature} -> ${e.signature}`);
    if (sorted(e.rules) !== sorted(old.rules)) {
      lines.push(`contract: ${key} rules ${sorted(old.rules) || '-'} -> ${sorted(e.rules) || '-'}`);
    }
    if (e.origin !== old.origin) lines.push(`contract: ${key} origin ${old.origin} -> ${e.origin}`);
  }
  return { approvals: lines, notes };
}

/** Draft rules files (by name) whose YAML content declares this specId; the file name need not match. */
async function draftRuleFiles(root: string, specId: string): Promise<string[]> {
  const found: string[] = [];
  for (const n of await readdir(draftsDir(root)).catch(() => [] as string[])) {
    if (!n.endsWith('.rules.yaml')) continue;
    try {
      const raw = parse(await readFile(join(draftsDir(root), n), 'utf8')) as { specId?: unknown } | null;
      if (raw?.specId === specId) found.push(n);
    } catch {
      // an unreadable draft would already have failed loadDraftSets
    }
  }
  return found;
}

/**
 * Re-lock with no draft to promote. Like a promotion, every locked file counts: an edit to config
 * (mutationThreshold, evidence.permissions), evidence or protected setup since the lock needs --allow-changes,
 * or an agent could loosen it and bless the edit with a bare `lock --accept`.
 */
async function relockOnly(root: string, allowChanges: boolean): Promise<CliResult> {
  let plan: ReferencePlan;
  let links: LinkPlan;
  let tampered: LockViolation[] = [];
  try {
    const sets = await loadRuleSets(root);
    const state = supersedeState(sets);
    const config = await loadConfig(root);
    const owner = new Map(sets.flatMap((s) => s.rules.map((r) => [r.id, s.specId] as const)));
    const linked = new Set(await linkedRules(root, 'locked'));
    const inactive = (id: string): string | null => {
      const specId = owner.get(id);
      if (specId === undefined) return `${id} is not a locked rule`;
      return isSuperseded(state, specId, id) ? `${id} is superseded` : null;
    };
    plan = await planReferences(root, config, { cases: [], references: [] }, (id) => inactive(id) ?? (config.conformance?.rules[id]?.length || linked.has(id) ? null : noOracle(id)));
    const ruleOf = new Map(sets.flatMap((s) => s.rules.map((r) => [r.id, r] as const)));
    links = await planLinks(root, config, [], () => false, (await readLock(root))?.files ?? {}, (id) => inactive(id) ?? otherSuite(config, ruleOf.get(id)!));
    if (plan.writes.length > 0) tampered = await tamperedSinceLock(root, { creating: new Set() });
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  if (plan.problems.length > 0) return fail(referenceRefusal(plan));
  if (links.problems.length > 0) return fail(linkRefusal(links));
  if (plan.writes.length === 0) {
    const r = await lockAccept(root, { allowChanges, strict: true });
    const said = [...plan.approvals.map((a) => `  ${a}`), ...plan.notes];
    return said.length > 0 ? { ...r, summary: `${r.summary.trimEnd()}${NL}${said.join(NL)}${NL}` } : r;
  }
  // A reference or case file was edited or removed by hand: its probe outcomes are written again before it is hashed.
  const lines = [...tampered.map((t) => `  edited since lock: ${shownViolation(t)}`), ...plan.approvals.map((a) => `  ${a}`)];
  if (!allowChanges) return fail([`lemmata: refusing to change locked conformance cases without approval; review each, then re-run with --allow-changes:`, ...lines].join(NL));
  const before = new Map<string, Buffer>();
  const restore = async (): Promise<string[]> => {
    const stuck: string[] = [];
    for (const [file, data] of before) await writeFile(file, data).catch(() => void stuck.push(posix(file.slice(root.length + 1))));
    return stuck;
  };
  let result: CliResult;
  try {
    // with no draft, a write only ever replaces a locked case file
    for (const x of plan.writes) before.set(join(root, x.rel), await readFile(join(root, x.rel)));
    for (const x of plan.writes) await writeFile(join(root, x.rel), x.text, 'utf8');
    result = await lockAccept(root, { allowChanges, strict: true, approved: new Set(plan.writes.map((x) => x.rel)) });
  } catch (e) {
    result = fail(`lemmata: ${(e as Error).message}`);
  }
  if (result.exitCode !== 0) {
    const stuck = await restore();
    return stuck.length > 0 ? fail(`${result.summary.trimEnd()}${NL}rollback incomplete: ${stuck.join(', ')}`) : result;
  }
  return { ...result, summary: [`Changes approved:`, ...lines, ...plan.notes, ''].join(NL) + result.summary };
}

const noOracle = (id: string): string => `${id} has no sites in conformance.rules and no link`;
/** Mutation testing, which L4 builds on, runs in the main suite only. */
const otherSuite = (config: Config, rule: Rule): string | null => {
  const { name } = suiteOfRule(config, rule);
  return name === MAIN_SUITE ? null : `${rule.id} is in suite ${name}; only rules of the main suite can be proved`;
};
const linkRefusal = (plan: LinkPlan): string => ['lemmata: refusing links (--allow-changes cannot approve this):', ...plan.problems.map((p) => `  ${p}`)].join(NL);
const referenceRefusal = (plan: ReferencePlan): string =>
  ['lemmata: refusing conformance cases that do not fit their reference function (--allow-changes cannot approve this):', ...plan.problems.map((p) => `  ${p}`)].join(NL);

/**
 * What `lock --accept` would do with the drafts. refusal: what it says when it takes them on no terms. any: whether there
 * are drafts at all. needs: what it asks --allow-changes for. rules: the case sets as they would be locked. evidence: there
 * are evidence drafts. links: rules whose link to the code is drafted.
 */
export type DraftPlan = { any: boolean; needs: string[]; notes: string[]; rules: PlannedRule[]; evidence: boolean; links: string[] };
export type DraftPreview = { refusal: string } | DraftPlan;

/**
 * Takes the drafts through every check of an accept, up to where it would write; nothing is written. Only findings in
 * modules the drafted tests are the first to reach stay unknown: they are looked for once the files are in place.
 */
export async function previewDrafts(root: string, opts: { spec?: string }): Promise<DraftPreview> {
  const seen: DraftPlan[] = [];
  const r = await accept(root, { allowChanges: true, ...opts }, (plan) => void seen.push(plan));
  return seen[0] ?? { refusal: r.summary };
}

/**
 * Promote reviewed drafts and re-lock. spec: only that spec's drafts; other specs' drafts stay in .lemmata/drafts/.
 * keepDrafts: promote none and only re-lock what is already locked (e.g. an edited config) while drafts stay pending.
 */
export async function acceptDrafts(root: string, opts: AcceptOpts): Promise<CliResult> {
  return accept(root, opts);
}

type AcceptOpts = { allowChanges: boolean; spec?: string; keepDrafts?: boolean };
const PREVIEWED: CliResult = { exitCode: 0, summary: '' };

/** preview: is given the plan instead of anything being written. */
async function accept(root: string, opts: AcceptOpts, preview?: (plan: DraftPlan) => void): Promise<CliResult> {
  const nothing = (): CliResult => {
    preview!({ any: false, needs: [], notes: [], rules: [], evidence: false, links: [] });
    return PREVIEWED;
  };
  // Nothing to accept outside a project: without this, a run from the wrong folder (e.g. inside .lemmata/) wrote an
  // empty lock there and reported success.
  if (!(await exists(join(root, '.lemmata')))) {
    return fail(`lemmata: no .lemmata/ folder in ${root}: run from the repository root (or pass --root); \`lemmata lock\` creates it`);
  }
  if (opts.keepDrafts) {
    if (opts.spec !== undefined) return fail('lemmata: --keep-drafts promotes no drafts, so it cannot be combined with --spec');
    return relockOnly(root, opts.allowChanges);
  }
  let drafts: RuleSet[];
  let locked: RuleSet[];
  let evidence: EvidenceFile[];
  let contracts: Contract[];
  let lockedContracts: (Contract | null)[];
  let suites: Suite[];
  let config: Config;
  let supersedes: Awaited<ReturnType<typeof loadSupersedesDrafts>>;
  let cases: CaseDraft[];
  let references: string[];
  let links: string[];
  try {
    drafts = await loadDraftSets(root);
    supersedes = await loadSupersedesDrafts(root);
    cases = await loadCaseDrafts(root);
    references = await referenceDraftIds(root);
    links = await linkedRules(root, 'draft');
    locked = await loadRuleSets(root);
    config = await loadConfig(root);
    suites = listSuites(config);
    evidence = await loadEvidenceDrafts(root, suites);
    contracts = await loadContractDrafts(root);
    lockedContracts = await Promise.all(contracts.map((c) => loadContract(root, c.specId, 'locked')));
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  const only = opts.spec;
  let ruleFiles: string[] = [];
  if (only !== undefined) {
    drafts = drafts.filter((d) => d.specId === only);
    evidence = evidence.filter((f) => f.specId === only);
    contracts = contracts.filter((c) => c.specId === only);
    supersedes = supersedes.filter((s) => s.specId === only);
    // a case set belongs to the spec of its rule (locked, or in this spec's draft)
    const ofSpec = new Set([...locked, ...drafts].filter((s) => s.specId === only).flatMap((s) => s.rules.map((r) => r.id)));
    cases = cases.filter((c) => ofSpec.has(c.ruleId));
    references = references.filter((id) => ofSpec.has(id));
    links = links.filter((id) => ofSpec.has(id));
    lockedContracts = await Promise.all(contracts.map((c) => loadContract(root, c.specId, 'locked')));
    ruleFiles = await draftRuleFiles(root, only);
    if (drafts.length === 0 && evidence.length === 0 && contracts.length === 0 && supersedes.length === 0 && cases.length === 0 && references.length === 0 && links.length === 0) {
      if (preview) return nothing();
      return fail(`lemmata: no drafts for spec "${only}" in .lemmata/drafts/ (give the specId written inside the draft, not a file name or path)`);
    }
  }
  if (drafts.length === 0 && evidence.length === 0 && contracts.length === 0 && supersedes.length === 0 && cases.length === 0 && references.length === 0 && links.length === 0) {
    return preview ? nothing() : relockOnly(root, opts.allowChanges);
  }

  // a rule of a suite that is not configured could never be run or graded: never approvable
  const known = suites.map((s) => s.name);
  const strays = drafts.flatMap((d) =>
    d.rules.filter((r) => !known.includes(r.suite ?? MAIN_SUITE)).map((r) => `${r.id} (${d.specId} draft) names suite "${r.suite}"`),
  );
  if (strays.length > 0) {
    return fail(
      [`lemmata: refusing draft rules of a suite that is not configured (known suites: ${known.join(', ')}; --allow-changes cannot approve this):`, ...strays.map((c) => `  ${c}`)].join(NL),
    );
  }

  // A marker enters only through .supersedes.yaml (where every check runs) and leaves only by editing the locked rules
  // file: a rules draft never adds, changes or removes one. Each drafted rule takes the marker of the same locked rule
  // (none when it is not locked), as a re-draft carries it; a draft written before a marker changed still accepts.
  const lockedMarkers = new Map<string, Map<string, Rule['supersededBy']>>();
  for (const s of locked) lockedMarkers.set(s.specId, new Map(s.rules.map((r) => [r.id, r.supersededBy])));
  const markerNotes: string[] = [];
  drafts = drafts.map((d) => ({
    ...d,
    rules: d.rules.map((r) => {
      const keep = lockedMarkers.get(d.specId)?.get(r.id);
      if (canon(r.supersededBy) === canon(keep)) return r;
      markerNotes.push(`${r.id} (${d.specId} draft): supersededBy in the draft ignored; markers change only through .supersedes.yaml or the locked rules file`);
      const { supersededBy: _ignored, ...rest } = r;
      return keep === undefined ? rest : { ...rest, supersededBy: keep };
    }),
  }));

  const rel = (abs: string): string => posix(abs.slice(root.length + 1));
  const creating = new Set<string>([
    ...drafts.map((d) => `.lemmata/rules/${d.specId}.rules.yaml`),
    ...contracts.map((c) => `.lemmata/contracts/${c.specId}.contract.yaml`),
    ...evidence.map((f) => rel(f.target)),
    ...cases.map((c) => caseLockedRel(c.ruleId)),
    ...references.map((id) => referenceRel(id, 'locked')),
    ...links.map((id) => linkRel(id, 'locked')),
  ]);
  let tampered: LockViolation[];
  let lockFiles: Record<string, string>;
  try {
    tampered = await tamperedSinceLock(root, { creating });
    lockFiles = (await readLock(root))?.files ?? {};
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  const badPaths = evidence.filter((f) => !isEvidenceFilePath(f.path)).map((f) => `evidence: ${draftLabel(f)} is not a valid evidence path`);
  if (badPaths.length > 0) {
    return fail(['lemmata: refusing evidence paths outside the writer grammar (--allow-changes cannot approve this):', ...badPaths.map((c) => `  ${c}`)].join(NL));
  }
  // a contract stub under an evidence dir would overwrite evidence during typecheck: never approvable
  const evidenceModules = contracts.flatMap((c) =>
    c.entries.flatMap((e) =>
      suites
        .filter((s) => moduleUnderDir(e.module, s.evidenceDir))
        .map((s) => `contract: ${c.specId} ${e.module}#${e.export} is under the evidence dir ${s.evidenceDir}`),
    ),
  );
  if (evidenceModules.length > 0) {
    return fail(['lemmata: refusing contract modules inside the evidence dir (--allow-changes cannot approve this):', ...evidenceModules.map((c) => `  ${c}`)].join(NL));
  }
  // evidence for a rule outside its spec would vouch for another spec's rule: never approvable
  const specRules = new Map<string, Set<string>>();
  for (const set of [...locked, ...drafts]) {
    const ids = specRules.get(set.specId) ?? new Set<string>();
    for (const r of set.rules) ids.add(r.id);
    specRules.set(set.specId, ids);
  }
  const foreign = evidence
    .filter((f) => f.path.endsWith('.test.ts') && !specRules.get(f.specId)?.has(evidenceRuleId(f.path) ?? f.path))
    .map((f) => `evidence: ${draftLabel(f)} names a rule that is not in ${f.specId}`);
  if (foreign.length > 0) {
    return fail(['lemmata: refusing evidence for rules outside its spec (--allow-changes cannot approve this):', ...foreign.map((c) => `  ${c}`)].join(NL));
  }
  // evidence in another suite's dir runs under that suite's runner (a web suite: no trial, no import guard): never approvable
  const ruleSuite = new Map<string, string>();
  for (const set of [...locked, ...drafts]) for (const r of set.rules) ruleSuite.set(`${set.specId}\u0000${r.id}`, r.suite ?? MAIN_SUITE);
  const misplaced = evidence.flatMap((f) => {
    if (!f.path.endsWith('.test.ts')) return [];
    const id = evidenceRuleId(f.path) ?? f.path;
    const own = ruleSuite.get(`${f.specId}\u0000${id}`);
    return own === undefined || own === f.suite ? [] : [`evidence: ${draftLabel(f)} is for rule ${id} of suite ${own}, not suite ${f.suite}`];
  });
  if (misplaced.length > 0) {
    return fail(['lemmata: refusing evidence drafted for another suite (--allow-changes cannot approve this):', ...misplaced.map((c) => `  ${c}`)].join(NL));
  }
  // case-variant paths overwrite each other on case-insensitive filesystems: never approvable
  const folded = new Map(Object.keys(lockFiles).map((k) => [k.toLowerCase(), k]));
  const seen = new Map<string, string>();
  const caseClashes: string[] = [];
  for (const f of evidence) {
    const key = rel(f.target);
    const lockedKey = folded.get(key.toLowerCase());
    if (lockedKey !== undefined && lockedKey !== key) {
      caseClashes.push(`evidence: ${key} differs only in case from locked ${lockedKey}`);
    }
    const prior = seen.get(key.toLowerCase());
    if (prior !== undefined && prior !== key) {
      caseClashes.push(`evidence: ${key} differs only in case from draft ${prior}`);
    }
    seen.set(key.toLowerCase(), key);
  }
  if (caseClashes.length > 0) {
    return fail(['lemmata: refusing case-variant evidence paths (--allow-changes cannot approve this):', ...caseClashes.map((c) => `  ${c}`)].join(NL));
  }

  const todos = drafts.flatMap((d) =>
    d.rules.flatMap((r) =>
      Object.entries(r.pinned)
        .filter(([, v]) => isUnpinned(v))
        .map(([phrase]) => `${r.id}: "${phrase}" is still TODO (${d.specId} draft)`),
    ),
  );
  if (todos.length > 0) {
    return fail(['lemmata: pin these before accepting (edit the draft YAML):', ...todos.map((t) => `  ${t}`)].join(NL));
  }

  const lockedById = new Map(locked.map((s) => [s.specId, s]));
  // superseded-rule entries, checked against the drafts of this run merged over the locked sets: never approvable
  const merged = new Map(lockedById);
  for (const d of drafts) merged.set(d.specId, d);
  const ruleAt = new Map<string, { set: RuleSet; rule: Rule }>();
  const specsOf = new Map<string, string[]>();
  for (const set of merged.values()) {
    for (const r of set.rules) {
      ruleAt.set(r.id, { set, rule: r });
      specsOf.set(r.id, [...(specsOf.get(r.id) ?? []), set.specId]);
    }
  }
  // a rule whose marker dangles is active again, so an entry may replace its marker
  const mergedState = supersedeState([...merged.values()]);
  const superseding: { specId: string; rule: string; by: string[]; reason: string; file: string }[] = [];
  const badEntries: string[] = [];
  for (const s of supersedes) {
    const file = `${s.specId}.supersedes.yaml`;
    for (const e of s.entries) {
      const at = `${file}: ${e.rule}`;
      // an id in two specs would leave it unclear which rule the entry means
      const shared = [e.rule, ...e.by].filter((id) => (specsOf.get(id)?.length ?? 0) > 1);
      if (shared.length > 0) {
        badEntries.push(...shared.map((id) => `${at}: ${id} is a rule id of more than one spec (${[...specsOf.get(id)!].sort().join(', ')})`));
        continue;
      }
      const old = ruleAt.get(e.rule);
      if (!old) {
        badEntries.push(`${at} is not a locked rule or a rule being accepted`);
        continue;
      }
      const live = isSuperseded(mergedState, old.set.specId, e.rule);
      if (live || superseding.some((x) => x.rule === e.rule)) {
        const by = live ? `by ${old.rule.supersededBy!.rules.join(', ')}` : 'by an earlier entry';
        badEntries.push(`${at} is already superseded ${by}`);
        continue;
      }
      const wrong = e.by.flatMap((id) => {
        const now = ruleAt.get(id);
        if (!now) return [`${at} superseded by ${id}: ${id} is not a locked rule or a rule being accepted`];
        return isOlderSpec(old.set.spec, now.set.spec)
          ? []
          : [`${at} superseded by ${id}: ${id} is in ${now.set.spec}, which is not dated later than ${old.set.spec}`];
      });
      if (wrong.length > 0) badEntries.push(...wrong);
      else superseding.push({ specId: old.set.specId, rule: e.rule, by: e.by, reason: e.reason, file });
    }
  }
  if (badEntries.length > 0) {
    return fail(['lemmata: refusing superseded-rule entries (--allow-changes cannot approve this):', ...badEntries.map((c) => `  ${c}`)].join(NL));
  }
  // A case set must be for a rule still graded after this accept (a re-drafted set may drop it, an entry may supersede
  // it) and gradable at the sites registered for it, or through its link: never approvable otherwise.
  const linked = new Set([...links, ...(await linkedRules(root, 'locked'))]);
  const inactive = (id: string): string | null => {
    const own = ruleAt.get(id);
    if (!own) return `${id} is not a locked rule or a rule being accepted`;
    if (isSuperseded(mergedState, own.set.specId, id) || superseding.some((x) => x.rule === id)) return `${id} is superseded`;
    return null;
  };
  const caseRefusal = (id: string): string | null => inactive(id) ?? (config.conformance?.rules[id]?.length || linked.has(id) ? null : noOracle(id));
  const badCases = cases.flatMap((c) => {
    const at = caseDraftRel(c.ruleId);
    const why = caseRefusal(c.ruleId);
    return why !== null ? [`${at}: ${why}`] : caseSiteProblems(c.file, config.conformance?.rules[c.ruleId] ?? []).map((p) => `${at}: ${p}`);
  });
  if (badCases.length > 0) {
    return fail(['lemmata: refusing conformance case drafts (--allow-changes cannot approve this):', ...badCases.map((c) => `  ${c}`)].join(NL));
  }
  // probes become concrete inputs here, so the locked file (and its hash) holds exactly what every site runs
  const expanded = cases.map((c) => ({
    ruleId: c.ruleId,
    file: { ...c.file, ...(c.file.probes ? { probeInputs: expandProbes(drawnFrom(c.file)!) } : {}) } as CaseFile,
  }));
  let conformance: ReferencePlan;
  let linkPlan: LinkPlan;
  try {
    conformance = await planReferences(root, config, { cases: expanded, references }, caseRefusal);
    linkPlan = await planLinks(root, config, links, (id, what) => (what === 'cases' ? cases.some((c) => c.ruleId === id) : references.includes(id)), lockFiles, (id) => inactive(id) ?? otherSuite(config, ruleAt.get(id)!.rule));
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  if (linkPlan.problems.length > 0) return fail(linkRefusal(linkPlan));
  if (conformance.problems.length > 0) return fail(referenceRefusal(conformance));
  const supersededLine = (x: (typeof superseding)[number]): string => `${x.rule} superseded by ${x.by.join(', ')}`;
  // superseding a locked rule changes a locked rule set, like any other change to it
  const supersedeApprovals = superseding
    .filter((x) => lockedById.get(x.specId)?.rules.some((r) => r.id === x.rule))
    .map((x) => `${supersededLine(x)} (${x.file})`);
  const changes = drafts.flatMap((d) => changesAgainst(lockedById.get(d.specId), d));
  const evidenceChanged: string[] = [];
  const toWrite: EvidenceFile[] = [];
  try {
  for (const f of evidence) {
    const key = rel(f.target);
    const lockedHash = Object.hasOwn(lockFiles, key) ? lockFiles[key] : undefined;
    if (lockedHash !== undefined && lockedHash !== (await hashFile(f.draft))) {
      evidenceChanged.push(`evidence: ${key} (replaced)`);
    }
    let disk: Buffer | null = null;
    try {
      disk = await readFile(f.target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (disk === null || !disk.equals(f.content)) toWrite.push(f);
  }
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  const contractDiffs = contracts.map((c, i) => contractChanges(lockedContracts[i]!, c));
  const contractNotes = contractDiffs.flatMap((d) => d.notes);
  const approvals = [...changes.flatMap(changeLines), ...evidenceChanged, ...contractDiffs.flatMap((d) => d.approvals), ...conformance.approvals, ...linkPlan.approvals];
  const needsApproval = [...approvals, ...supersedeApprovals];
  // Hand edits to a non-main suite's evidence, setup files or test target run with no runtime import guard:
  // name the suite with the edits.
  let suiteOfEdit: (path: string) => string | null;
  try {
    suiteOfEdit = unguardedSuiteOf(root, config);
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  const angularSuites = new Set(Object.entries(config.suites).filter(([, s]) => s.runner === 'angular').map(([n]) => n));
  const tamperedSuites = new Set(
    tampered
      .flatMap((t) =>
        t.path === 'angular.json' && angularSuites.has(t.change.split(' ')[0]!)
          ? [t.change.split(' ')[0]!]
          : // the package name scopes what every suite's reached modules may keep on globalThis
            t.path === 'package.json' && t.change.startsWith('name')
            ? [...angularSuites]
            : [suiteOfEdit(t.path)],
      )
      .filter((n): n is string => n !== null),
  );
  if ((needsApproval.length > 0 || tampered.length > 0) && !opts.allowChanges) {
    return fail(
      [
        'lemmata: refusing to change locked rules, evidence, contracts, conformance cases or config without approval; review each, then re-run with --allow-changes:',
        ...tampered.map((t) => `  edited since lock: ${shownViolation(t)}`),
        ...needsApproval.map((c) => `  ${c}`),
        ...suites.filter((s) => tamperedSuites.has(s.name)).map((s) => unguardedReminder(s.name)),
      ].join(NL),
    );
  }

  // Mark each superseded rule in its set before anything is written and hashed: a draft of this run when its spec
  // has one, otherwise the locked set, which is then written back.
  const marked = new Map<string, RuleSet>();
  for (const x of superseding) {
    const set = marked.get(x.specId) ?? merged.get(x.specId)!;
    const supersededBy = { rules: x.by, reason: x.reason };
    marked.set(x.specId, { ...set, rules: set.rules.map((r) => (r.id === x.rule ? { ...r, supersededBy } : r)) });
  }
  drafts = drafts.map((d) => marked.get(d.specId) ?? d);
  const relocked = [...marked.values()].filter((s) => !drafts.some((d) => d.specId === s.specId));
  const relockedPaths = relocked.map((s) => `.lemmata/rules/${s.specId}.rules.yaml`);
  // every set about to be written must load again, or no command could read the lock afterwards
  const invalid = [...drafts, ...relocked].flatMap((s) => {
    const r = RuleSetSchema.safeParse(s);
    return r.success ? [] : r.error.issues.map((i) => `${s.specId}: ${i.path.join('.')}: ${i.message}`);
  });
  if (invalid.length > 0) {
    return fail(['lemmata: refusing to write rule sets that would not load:', ...invalid.map((c) => `  ${c}`)].join(NL));
  }

  const approved = new Set([...creating, ...relockedPaths, ...tampered.map((t) => t.path)]);
  if (preview) {
    let atLock: string[];
    try {
      atLock = await lockNeeds(root, { approved, drafted: new Set(evidence.filter((f) => /\.test\.tsx?$/.test(f.path)).map((f) => f.suite)) });
    } catch (e) {
      return fail(`lemmata: ${(e as Error).message}`);
    }
    const needs = [...tampered.map((t) => `edited since lock: ${shownViolation(t)}`), ...needsApproval, ...atLock];
    preview({ any: true, needs, notes: [...conformance.notes, ...markerNotes, ...contractNotes], rules: conformance.rules, evidence: evidence.length > 0, links });
    return PREVIEWED;
  }

  // Promote transactionally: any failure restores every file touched and keeps the drafts.
  const targets = [
    ...[...drafts, ...relocked].map((d) => join(root, '.lemmata', 'rules', `${d.specId}.rules.yaml`)),
    ...contracts.map((c) => join(root, '.lemmata', 'contracts', `${c.specId}.contract.yaml`)),
    ...toWrite.map((f) => f.target),
    ...[...conformance.writes, ...linkPlan.writes].map((x) => join(root, x.rel)),
  ];
  const snapshot = new Map<string, Buffer | null>();
  const missingDirs = new Set<string>();
  for (const file of targets) {
    snapshot.set(file, await readFile(file).catch(() => null));
    for (let d = dirname(file); d.length > root.length && d.startsWith(root); d = dirname(d)) {
      if (!(await exists(d))) missingDirs.add(d);
    }
  }
  const restore = async (): Promise<string[]> => {
    const stuck: string[] = [];
    for (const [file, data] of snapshot) {
      try {
        if (data === null) await rm(file, { force: true });
        else await writeFile(file, data);
      } catch {
        stuck.push(rel(file));
      }
    }
    for (const d of [...missingDirs].sort((a, b) => b.length - a.length)) await rmdir(d).catch(() => undefined);
    return stuck;
  };
  const rollback = async (cause: string): Promise<CliResult> => {
    const stuck = await restore();
    return fail(stuck.length > 0 ? `${cause}${NL}rollback incomplete: ${stuck.join(', ')}` : cause);
  };
  let locked2: CliResult;
  try {
    for (const d of [...drafts, ...relocked]) await saveRuleSet(root, d);
    for (const f of toWrite) {
      await mkdir(dirname(f.target), { recursive: true });
      await writeFile(f.target, f.content);
    }
    for (const c of contracts) await saveContract(root, c, 'locked');
    for (const x of [...conformance.writes, ...linkPlan.writes]) {
      await mkdir(dirname(join(root, x.rel)), { recursive: true });
      await writeFile(join(root, x.rel), x.text, 'utf8');
    }
    // promoted drafts and approved edits are listed here; anything else unguarded still needs the flag
    locked2 = await lockAccept(root, { allowChanges: opts.allowChanges, approved });
  } catch (e) {
    return rollback(`lemmata: ${(e as Error).message}`);
  }
  if (locked2.exitCode !== 0) {
    const stuck = await restore();
    return stuck.length > 0 ? fail(`${locked2.summary.trimEnd()}${NL}rollback incomplete: ${stuck.join(', ')}`) : locked2;
  }
  if (only === undefined) await rm(draftsDir(root), { recursive: true, force: true });
  else {
    const dd = draftsDir(root);
    // exact names only: ids may contain dots, so "foo" must never match the drafts of "foo.bar"
    const reviews = suites.map((s) => evidenceReviewName(only, s.name));
    const caseFiles = [...cases.map((c) => c.ruleId), ...references, ...links].flatMap((id) => [`${id}${CASES_SUFFIX}`, `${id}${REFERENCE_SUFFIX}`, `${id}${LINK_SUFFIX}`, `${id}.cases.review.md`]);
    for (const n of [...ruleFiles, `${only}.review.md`, ...reviews, `${only}.contract.yaml`, `${only}.supersedes.yaml`, `${only}.supersedes.review.md`, ...caseFiles]) {
      await rm(join(dd, n), { force: true });
    }
    for (const s of suites) {
      await rm(join(dd, evidenceDraftsName(s.name), only), { recursive: true, force: true });
      await rmdir(join(dd, evidenceDraftsName(s.name))).catch(() => undefined);
    }
    await rmdir(dd).catch(() => undefined);
  }
  const count = drafts.reduce((n, d) => n + d.rules.length, 0);
  const parts = [
    drafts.length > 0 ? `Accepted ${drafts.length} draft rule set(s), ${count} rules.` : '',
    evidence.length > 0 || contracts.length > 0
      ? [
          `Promoted ${evidence.length} evidence file(s), ${contracts.length} contract(s):`,
          ...evidence.map((f) => `  ${rel(f.target)}`),
          ...contracts.map((c) => `  .lemmata/contracts/${c.specId}.contract.yaml`),
        ].join(NL)
      : '',
    superseding.length > 0 ? [`Superseded ${superseding.length} rule(s):`, ...superseding.map((x) => `  ${supersededLine(x)}`)].join(NL) : '',
    cases.length > 0 ? [`Accepted ${cases.length} conformance case set(s):`, ...cases.map((c) => `  ${caseLockedRel(c.ruleId)}`)].join(NL) : '',
    references.length > 0 ? [`Accepted ${references.length} reference function(s):`, ...references.map((id) => `  ${referenceRel(id, 'locked')}`)].join(NL) : '',
    links.length > 0 ? [`Accepted ${links.length} link(s):`, ...links.map((id) => `  ${linkRel(id, 'locked')}`)].join(NL) : '',
    conformance.notes.join(NL),
  ].filter(Boolean);
  // Angular suites run without the runtime import guard: say so whenever their files are accepted.
  const unguardedSuites = new Set([...evidence.filter((f) => angularSuites.has(f.suite)).map((f) => f.suite), ...tamperedSuites]);
  const unguarded = suites.filter((s) => unguardedSuites.has(s.name)).map((s) => unguardedReminder(s.name));
  const accepted = [...parts, ...unguarded].map((p) => p + NL).join('');
  const approvedLines = [...tampered.map((t) => `edited since lock: ${shownViolation(t)}`), ...approvals];
  const approvedText =
    approvedLines.length > 0 ? `Changes approved:${NL}${approvedLines.map((c) => `  ${c}${NL}`).join('')}` : '';
  const noted = [...markerNotes, ...contractNotes].map((n) => `${n}${NL}`).join('');
  const l3 = fastCheckWarning(root, drafts.flatMap((d) => d.rules));
  return { exitCode: 0, summary: accepted + approvedText + noted + (l3 ? l3 + NL : '') + locked2.summary };
}
