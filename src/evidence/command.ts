import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'tinyglobby';
import { readTestTarget } from '../adapters/angularWorkspace.js';
import { vitestAdapter } from '../adapters/vitest.js';
import { permissionsNonDefault } from '../adapters/permissions.js';
import { loadConfig, type Config } from '../config.js';
import type { CostMeter } from '../llm/meter.js';
import type { LlmClient } from '../llm/types.js';
import { prepareFailed, runPrepare } from '../verify/prepare.js';
import { checkLock } from '../lock/lock.js';
import { specIdOfHeader } from '../plan/check.js';
import type { Rule, RuleSet } from '../rules/schema.js';
import { loadRuleSets } from '../rules/store.js';
import { activeRules, isSuperseded, ruleKey, supersedeState } from '../rules/supersede.js';
import { LINK_SUFFIX, linkedFunction } from '../proof/link.js';
import type { PlanDoc, SpecAdapter } from '../specs/types.js';
import { MAIN_SUITE, evidenceDraftsName, evidenceReviewName, listSuites, suiteOfRule, type Suite } from '../suites.js';
import type { CliResult } from '../verify.js';
import { EVIDENCE_RUN_LABEL, estimateFromHistory } from './costEstimate.js';
import { contractFile, loadContract, saveContract, withLockedScopes, type Contract } from './contract.js';
import { exportedDeclarations, importedModules } from './declarations.js';
import { ruleIdsInSource } from './ruleIds.js';
import { removeStaleTrialFiles, trialDidRun, trialSections, trialSummary, type TrialRunner } from './trial.js';
import { proposeScope, scopedCounts, staleScopeEntries, survivorInScope, type FunctionCounts, type ScopeProposalResult } from './scope.js';
import { currentSurvivors, ruleTestFiles } from './survivorList.js';
import type { SurvivorRecord } from './survivors.js';
import { findWiring, type WiringFile } from './wiring.js';
import type { LinkedFunction } from './prompt.js';
import { isTestSetupPath, nextMutantsFileName, writeEvidence, type EvidenceDraft, type EvidenceInput, type TrialReport } from './writer.js';

const MAX_HARNESSES = 20;
/** At most this many modules imported by the declared files are added to the writer's declarations. */
const MAX_IMPORTED = 30;
/** survivors mode: at most this many survivors per writer call */
const SURVIVOR_BATCH = 40;

const NL = String.fromCharCode(10);
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const GUARDED = (p: string): boolean =>
  p.startsWith('.lemmata/rules/') || p.startsWith('.lemmata/contracts/') || (p.startsWith('.lemmata/conformance/') && p.endsWith(LINK_SUFFIX)) || p === '.lemmata/config.yaml';

/** Rule ids that already appear as a `[id]` token in any file under one suite's evidence dir. */
async function taggedRuleIds(root: string, evidenceDir: string): Promise<Set<string>> {
  const found = new Set<string>();
  const files = await glob([`${evidenceDir}/**`], { cwd: root, onlyFiles: true, dot: true, ignore: ['**/node_modules/**'] });
  for (const f of files) {
    const text = await readFile(path.join(root, f), 'utf8').catch(() => '');
    for (const id of ruleIdsInSource(text)) found.add(id);
  }
  return found;
}

/**
 * Why the trial did not run: the `--no-trial` flag, `evidence.trial: false` in config, nothing turning it on (the default),
 * or a suite without a trial: its runner has no runtime import guard, or it runs in a package root (its drafts are never
 * run before review).
 */
type TrialOff =
  | { reason: 'flag' | 'config' | 'default' }
  /** packageRoot: a guarded `runner: vitest` suite's package (the trial is not available there); null = no guard */
  | { reason: 'suite'; suite: string; packageRoot: string | null };

/** Why a suite has no trial, for the summary and the review title. */
function suiteTrialOff(off: { suite: string; packageRoot: string | null }): string {
  return off.packageRoot !== null
    ? `${off.suite} suite: trial at HEAD not available for package-root suites`
    : `${off.suite} suite: no runtime import guard`;
}

/** The summary's trial part when the trial is off. */
function trialOffSummary(off: TrialOff): string {
  if (off.reason === 'suite') return `trial at HEAD: off (${suiteTrialOff(off)})`;
  if (off.reason === 'flag') return 'trial at HEAD: off (--no-trial)';
  if (off.reason === 'config') return 'trial at HEAD: off (evidence.trial is false)';
  return 'trial at HEAD: off (default; turn on with evidence.trial: true or --trial)';
}

/** The review file's `## Trial at HEAD: off` text. */
function trialOffDetail(off: TrialOff): string {
  if (off.reason === 'suite' && off.packageRoot !== null) {
    return `The ${off.suite} suite runs its tests in the package ${off.packageRoot}; lemmata does not run its drafted tests at HEAD, so they are never run before review. Read them before accepting.`;
  }
  if (off.reason === 'suite') {
    return `The ${off.suite} suite runs without lemmata's runtime import guard, so its drafted tests are never run before review. Read them before accepting.`;
  }
  if (off.reason === 'flag') return 'Turned off for this run with --no-trial. The drafted tests were not run against the current code.';
  if (off.reason === 'config') {
    return 'Turned off in .lemmata/config.yaml (evidence: { trial: false }). The drafted tests were not run against the current code.';
  }
  return 'Off by default: the drafted tests are unreviewed LLM-written code and were not run against the current code. Turn the trial on with evidence: { trial: true } in .lemmata/config.yaml or --trial.';
}

/** survivors mode: one rule's current survivor list, numbered S1…Sn by file then line, in writer-call batches */
type SurvivorPlan = {
  score: { covered: number; killed: number };
  batches: { id: string; record: SurvivorRecord }[][];
};

/** survivors mode: what the run drafted for one rule */
type SurvivorRun = {
  ruleId: string;
  score: { covered: number; killed: number };
  list: { id: string; record: SurvivorRecord }[];
  batches: number;
  files: string[];
  /** every batch of the rule ran (no failed or skipped batch), so every survivor it was sent has had its chance at a verdict */
  complete: boolean;
};

/** survivors mode: the scope proposed for a rule without one, or why none was made */
type ScopeProposal =
  | ({ ruleId: string; examples: { example: string; reason: string }[] } & ScopeProposalResult)
  | { ruleId: string; incomplete: true };

function survivorPlan(score: SurvivorPlan['score'], survivors: SurvivorRecord[]): SurvivorPlan {
  const sorted = [...survivors].sort(
    (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0),
  );
  const list = sorted.map((record, i) => ({ id: `S${i + 1}`, record }));
  const batches: SurvivorPlan['batches'] = [];
  for (let i = 0; i < list.length; i += SURVIVOR_BATCH) batches.push(list.slice(i, i + SURVIVOR_BATCH));
  return { score, batches };
}

const plural = (n: number, one: string, many: string = `${one}es`): string => `${n} ${n === 1 ? one : many}`;
/** A rule's survivors-mode summary line; says so when a scope was proposed (it is only seen again at `lock --accept`). */
const survivorLine = (s: SurvivorRun, proposals: ScopeProposal[]): string => {
  const p = proposals.find((x) => x.ruleId === s.ruleId);
  const proposed = p && !('incomplete' in p) ? `, scope proposed (${plural(p.scope.length, 'entry', 'entries')})` : '';
  return `${s.ruleId}: ${plural(s.list.length, 'survivor', 'survivors')} in ${plural(s.batches, 'batch')} -> ${s.files.join(', ') || '(no file kept)'}${proposed}`;
};

/** The review's survivors-mode sections: what each rule was sent, and the survivors the writer called not about it. */
function survivorSections(specId: string, draft: EvidenceDraft, runs: SurvivorRun[], proposals: ScopeProposal[]): string[] {
  const out: string[] = [];
  out.push(
    '## Survivors',
    '',
    ...runs.map(
      (s) =>
        `- ${s.ruleId}: ${plural(s.list.length, 'survivor', 'survivors')} (score ${s.score.killed}/${s.score.covered}), ${plural(s.batches, 'batch')} -> ${s.files.join(', ') || '(no file kept)'}`,
    ),
    '',
  );
  const notAbout: string[] = [];
  for (const s of runs) {
    const byId = new Map(s.list.map((x) => [x.id, x.record]));
    const lines = draft.notAboutRule
      .filter((n) => n.ruleId === s.ruleId)
      .map((n) => {
        const r = byId.get(n.survivor);
        return `- ${n.survivor} ${r ? `${r.file}:${r.line}` : '(not in the list)'} — ${n.reason}`;
      });
    if (lines.length > 0) notAbout.push(`### ${s.ruleId}`, '', ...lines, '');
  }
  if (notAbout.length > 0) out.push('## Not about the rule', '', ...notAbout);
  if (proposals.length > 0) {
    out.push('## Proposed scope', '');
    for (const p of proposals) {
      out.push(`### ${p.ruleId}`, '');
      if ('incomplete' in p) {
        out.push('No scope proposed: the run stopped at a failed batch, so not every survivor got a verdict.', '');
        continue;
      }
      out.push(
        'In the draft contract (the rule is scored on these functions only):',
        '',
        ...p.scope.map((e) => `- ${e}`),
        '',
        'Left out (every survivor not about the rule, none killed):',
        '',
        ...p.excluded.map((x, i) => `- ${x.entry}: ${plural(x.survivors, 'survivor', 'survivors')}, e.g. ${p.examples[i]!.example} — ${p.examples[i]!.reason}`),
        '',
        ...p.classBody.map(
          (c) => `- class-body code outside any member in ${c.entry}: ${plural(c.mutants, 'mutant', 'mutants')}, left out (add ${c.entry} by hand to count the whole class)`,
        ),
        ...p.reincluded.map((r) => `- ${r.entry} is re-included by ${r.by} (same name)`),
        ...(p.classBody.length + p.reincluded.length > 0 ? [''] : []),
      );
    }
    if (proposals.some((p) => !('incomplete' in p))) {
      out.push(
        `To decline a proposed scope, delete the rule's entry under \`scopes:\` in the draft contract \`.lemmata/drafts/${specId}.contract.yaml\` before \`lock --accept\`; accepting it needs \`lock --accept --allow-changes\`.`,
        '',
      );
    }
  }
  return out;
}

/** Modules imported by the declared files: sent to the writer, or left out by MAX_IMPORTED. */
type Imported = { added: string[]; capped: string[] };

function renderReview(
  specId: string,
  rules: Rule[],
  draft: EvidenceDraft,
  failures: { file: string; reason: string }[],
  costUsd: number | null,
  trialOff: TrialOff | null,
  wiring: WiringFile[],
  wiringMissing: string[],
  guides: WiringFile[] = [],
  guidesMissing: string[] = [],
  refused: { path: string; reason: string }[] = [],
  survivors: SurvivorRun[] | null = null,
  proposals: ScopeProposal[] = [],
  imported: Imported = { added: [], capped: [] },
  keptStrings: string[] = [],
): string {
  const proposed = draft.contract.entries.filter((e) => e.origin === 'proposed');
  const problems = [
    ...failures.map((f) => `- ${f.file}: could not read declarations (${f.reason})`),
    ...wiringMissing.map((p) => `- ${p}: wiring file from evidence.wiring not found; it was not sent to the writer`),
    ...guidesMissing.map((p) => `- ${p}: guide file from evidence.guides not found; it was not sent to the writer`),
    ...refused.map((r) => `- ${r.path}: not sent to the writer: ${r.reason}`),
    ...draft.problems.map((p) => `- ${p.ruleId ?? 'general'}: ${p.problem}`),
  ];
  const out: string[] = [`# Evidence review: ${specId}`, ''];
  out.push('Review these drafts, then run `lemmata lock --accept` to move them into the evidence directory.', '');
  out.push(
    [
      `${rules.length} rules`,
      `${draft.files.length} files`,
      `${proposed.length} proposed interfaces`,
      `${problems.length} problems`,
      `${draft.skipped.length} skipped`,
      ...(survivors === null ? [] : [plural(survivors.reduce((n, s) => n + s.batches, 0), 'batch')]),
      ...(costUsd === null ? [] : [`cost $${costUsd.toFixed(2)}`]),
    ].join(' · '),
    '',
  );
  const section = (title: string, lines: string[]) => {
    if (lines.length > 0) out.push(`## ${title}`, '', ...lines, '');
  };
  section(
    'Proposed interfaces',
    proposed.map((e) => `- ${e.module}#${e.export}: ${e.signature} (rules: ${e.rules.join(', ') || '-'})`),
  );
  if (survivors !== null) out.push(...survivorSections(specId, draft, survivors, proposals));
  section('Problems', problems);
  section('Skipped', draft.skipped.map((s) => `- ${s.ruleId}: ${s.reason}`));
  if (draft.trial) out.push(...trialSections(draft.trial));
  if (trialOff !== null) {
    const title = trialOff.reason === 'suite' ? `Trial at HEAD: off (${suiteTrialOff(trialOff)})` : 'Trial at HEAD: off';
    out.push(`## ${title}`, '', trialOffDetail(trialOff), '');
  }
  section('Testing guides sent to the writer', guides.map((g) => `- ${g.path}${g.truncated ? ' (truncated)' : ''}`));
  section('Wiring files sent to the writer', wiring.map((w) => `- ${w.path}${w.truncated ? ' (truncated)' : ''}`));
  section('Declarations sent with their string values', keptStrings.map((p) => `- ${p}`));
  section('Imported modules added to the declarations', imported.added.map((p) => `- ${p}`));
  section(`Imported modules not sent (limit of ${MAX_IMPORTED})`, imported.capped.map((p) => `- ${p}`));
  return out.join(NL);
}

const entryKey = (e: { module: string; export: string }): string => `${e.module}#${e.export}`;

/**
 * The draft contract is per spec, shared by its suites: keep what an earlier run of another suite drafted for that
 * suite's rules (`other`), interfaces and scopes, so writing one suite never drops another suite's drafts before they
 * are accepted.
 */
function withOtherSuites(next: Contract, prior: Contract | null, other: Set<string>): Contract {
  if (prior === null || other.size === 0) return next;
  const out = new Map(next.entries.map((e) => [entryKey(e), e]));
  for (const e of prior.entries) {
    const theirs = e.rules.filter((id) => other.has(id));
    if (theirs.length === 0) continue;
    const cur = out.get(entryKey(e));
    out.set(entryKey(e), cur ? { ...cur, rules: [...new Set([...cur.rules, ...theirs])] } : { ...e, rules: theirs });
  }
  const scopes = { ...next.scopes };
  for (const [id, scope] of Object.entries(prior.scopes ?? {})) if (other.has(id)) scopes[id] = scope;
  return { specId: next.specId, entries: [...out.values()], ...(Object.keys(scopes).length > 0 ? { scopes } : {}) };
}

/**
 * survivors mode: one batch's trial report with the rule's entries named by `label` (its batch, and the file it
 * kept), so the merged report of a rule's batches counts and names batches, not the one rule over and over.
 */
function batchTrial(t: TrialReport, ruleId: string, label: string): TrialReport {
  const name = <T extends { ruleId: string }>(x: T): T => (x.ruleId === ruleId ? { ...x, ruleId: label } : x);
  return {
    green: t.green.map((id) => (id === ruleId ? label : id)),
    flagged: t.flagged.map(name),
    droppedRed: t.droppedRed.map(name),
    droppedRefused: t.droppedRefused.map(name),
    repaired: t.repaired.map(name),
    notTrialled: t.notTrialled.map(name),
    couldNotRun: t.couldNotRun.map((c) => ({ ...c, batch: label })),
  };
}

/**
 * survivors mode for one spec: per rule, one writer call per batch of its survivor list. Each call sees the rule's
 * evidence files and the files the earlier calls of this run drafted, read-only; its `<ruleId>.test.ts` is renamed to
 * the first free `<ruleId>.mutants[-N].test.ts` of the spec's evidence dir. The calls' drafts make one draft.
 * A call that throws (model error, cost ceiling) stops the run there: the batches before it are kept, the failed
 * batch and every batch after it (not attempted) become problems naming their survivors, and `failed` says why.
 */
async function draftSurvivors(
  root: string,
  config: Config,
  base: Omit<EvidenceInput, 'rules'>,
  rules: Rule[],
  plans: Map<string, SurvivorPlan>,
  llm: LlmClient,
): Promise<{ draft: EvidenceDraft; runs: SurvivorRun[]; failed: string | null }> {
  const dirRel = `${base.evidenceDir}/${base.specId}`;
  const taken = new Set(await readdir(path.join(root, ...dirRel.split('/'))).catch(() => [] as string[]));
  const contract = new Map((base.lockedContract?.entries ?? []).map((e) => [entryKey(e), e]));
  const draft: EvidenceDraft = {
    files: [],
    contract: { specId: base.specId, entries: [] },
    problems: [],
    skipped: [],
    trial: base.trial === null ? null : { green: [], flagged: [], droppedRed: [], droppedRefused: [], repaired: [], notTrialled: [], couldNotRun: [] },
    notAboutRule: [],
  };
  const runs: SurvivorRun[] = [];
  let failed: string | null = null;
  const ids = (list: { id: string }[]): string => list.map((x) => x.id).join(', ');
  for (const rule of rules) {
    const plan = plans.get(rule.id)!;
    const of = plan.batches.length;
    if (failed !== null) {
      runs.push({ ruleId: rule.id, score: plan.score, list: plan.batches.flat(), batches: of, files: [], complete: false });
      for (const [k, list] of plan.batches.entries()) {
        draft.problems.push({ ruleId: rule.id, problem: `batch ${k + 1} of ${of} not attempted after the failed batch; its survivors were not drafted: ${ids(list)}` });
      }
      continue;
    }
    const existing: { path: string; content: string }[] = [];
    for (const f of await ruleTestFiles(root, config, rule.id)) {
      existing.push({ path: f, content: await readFile(path.join(root, ...f.split('/')), 'utf8') });
    }
    const run: SurvivorRun = { ruleId: rule.id, score: plan.score, list: plan.batches.flat(), batches: plan.batches.length, files: [], complete: false };
    for (const [k, list] of plan.batches.entries()) {
      if (failed !== null) {
        draft.problems.push({ ruleId: rule.id, problem: `batch ${k + 1} of ${of} not attempted after the failed batch; its survivors were not drafted: ${ids(list)}` });
        continue;
      }
      let d: EvidenceDraft;
      try {
        d = await writeEvidence({ ...base, rules: [rule], survivors: { ruleId: rule.id, list, existing: [...existing] } }, llm);
      } catch (e) {
        // Nothing of this batch is kept; the batches before it are already paid for and stay.
        failed = (e instanceof Error ? e.message : String(e)).split(/\s+/).filter((w) => w !== '').join(' ');
        draft.problems.push({ ruleId: rule.id, problem: `batch ${k + 1} of ${of} failed (${failed}); its survivors were not drafted: ${ids(list)}` });
        continue;
      }
      const kept = run.files.length;
      for (const f of d.files) {
        if (f.path !== `${rule.id}.test.ts`) {
          draft.problems.push({ ruleId: rule.id, problem: `dropped file "${f.path}": survivors mode writes only the rule's mutants file` });
          continue;
        }
        const name = nextMutantsFileName(rule.id, taken);
        taken.add(name);
        run.files.push(name);
        draft.files.push({ path: name, content: f.content });
        existing.push({ path: `${dirRel}/${name}`, content: f.content });
      }
      for (const e of d.contract.entries) {
        const prev = contract.get(entryKey(e));
        contract.set(entryKey(e), prev ? { ...e, rules: [...new Set([...prev.rules, ...e.rules])] } : e);
      }
      draft.problems.push(...d.problems);
      draft.skipped.push(...d.skipped);
      draft.notAboutRule.push(...d.notAboutRule);
      if (draft.trial !== null && d.trial !== null) {
        const file = run.files.length > kept ? `: ${run.files[run.files.length - 1]}` : '';
        const t = batchTrial(d.trial, rule.id, `${rule.id} (batch ${k + 1} of ${of}${file})`);
        for (const key of Object.keys(draft.trial) as (keyof TrialReport)[]) (draft.trial[key] as unknown[]).push(...t[key]);
      }
    }
    run.complete = failed === null;
    runs.push(run);
  }
  draft.contract.entries = [...contract.values()];
  return { draft, runs, failed };
}

/**
 * Declarations the writer sees for one spec: the modules its plans name, its locked contract's modules, the modules of
 * the functions its rules are linked to and the repo's test harnesses, plus the `.d.ts` of the spec's existing helpers in the suite's evidence dir.
 */
async function specDeclarations(
  root: string,
  suite: Suite,
  specId: string,
  specPlans: PlanDoc[],
  lockedContract: Contract | null,
  harnesses: string[],
  linked: LinkedFunction[],
): Promise<{ declarations: Map<string, string>; failures: { file: string; reason: string }[]; helpers: Map<string, string>; imported: Imported; keptStrings: string[] }> {
  const wanted = new Set<string>();
  for (const p of specPlans) for (const l of p.lines) for (const m of l.matchAll(/\b[\w./-]+\.ts\b/g)) wanted.add(m[0]);
  for (const e of lockedContract?.entries ?? []) wanted.add(e.module);
  for (const l of linked) wanted.add(l.file).add(l.definedIn);
  // The locked contract's modules are the rules' targets, reviewed and locked: their string values (an `as const` kit's
  // ids) are what the tests check, so they are kept. Files a plan only mentions, harnesses and imported modules stay
  // redacted (a plan names many files, a config with a hardcoded key among them).
  const targets = new Set((lockedContract?.entries ?? []).map((e) => e.module));
  for (const h of harnesses) wanted.add(h);
  // A package-root suite's code is typed by its own tsconfig; main and angular suites keep the repo's tsconfig.json.
  const tsconfig = suite.root !== null ? suite.tsconfig : null;
  // Types the declared files import (Config, RuleSet, ...): without them the writer cannot build the inputs. One hop, capped.
  const reach = importedModules(root, [...wanted].sort(), tsconfig, [suite.evidenceDir]);
  const imported: Imported = { added: reach.slice(0, MAX_IMPORTED), capped: reach.slice(MAX_IMPORTED) };
  const { declarations, failures } = exportedDeclarations(root, [...wanted, ...imported.added].sort(), tsconfig, { keepStrings: targets });
  const keptStrings = [...targets].filter((f) => declarations.has(f)).sort();

  const helpers = new Map<string, string>();
  const helperDir = path.join(root, ...suite.evidenceDir.split('/'), specId, 'helpers');
  const names = (await readdir(helperDir).catch(() => [] as string[])).filter((n) => n.endsWith('.ts')).sort();
  if (names.length > 0) {
    const rel = (n: string) => `${suite.evidenceDir}/${specId}/helpers/${n}`;
    // Helpers are test code the writer wrote: all their comments (how to call them) go back to it.
    const res = exportedDeclarations(root, names.map(rel), tsconfig, { allComments: true });
    failures.push(...res.failures);
    for (const n of names) {
      const text = res.declarations.get(rel(n));
      if (text !== undefined) helpers.set(`helpers/${n}`, text);
    }
  }
  return { declarations, failures, helpers, imported, keptStrings };
}

export async function runEvidence(
  root: string,
  deps: { adapter: SpecAdapter; llm: LlmClient | (() => LlmClient); meter?: CostMeter; runner?: TrialRunner },
  /**
   * trial: undefined = use config.evidence.trial; neither set = off; a suite with
   * `trial: false` never runs it. suite: the one suite written by this run (default main). survivors: draft
   * `<ruleId>.mutants[-N].test.ts` aimed at each named rule's current survivor list (needs `rules`; main suite only).
   */
  opts: {
    spec?: string;
    rules?: string[];
    trial?: boolean;
    suite?: string;
    survivors?: boolean;
    /** without `rules`: draft every rule without evidence, not only the blocking ones (criticality in blockOn) */
    all?: boolean;
    /** the plan line (how many rules, estimated cost), given before any model call */
    onPlan?: (line: string) => void;
  },
): Promise<CliResult> {
  const startSpent = deps.meter?.spentUsd ?? 0;
  try {
    if (opts.survivors && (opts.rules ?? []).length === 0) {
      return fail('lemmata: --survivors needs --rule <id...>: it drafts tests aimed at the surviving mutants of the named rules');
    }
    const config = await loadConfig(root);
    const suites = listSuites(config);
    const suite: Suite | undefined = suites.find((s) => s.name === (opts.suite ?? MAIN_SUITE));
    if (!suite) {
      return fail(`lemmata: unknown suite "${opts.suite}"; known suites: ${suites.map((s) => s.name).join(', ')}`);
    }
    const mainOnly = "lemmata: --survivors is for main-suite rules only (survivor lists come from verify's mutation run of the main suite)";
    if (opts.survivors && suite.name !== MAIN_SUITE) return fail(`${mainOnly}; --suite ${suite.name} was given`);
    // A trial killed too hard to clean up leaves unreviewed tests that vitest's default include would run.
    const leftovers = await removeStaleTrialFiles(root, suites.filter((s) => s.trial).map((s) => s.evidenceDir));
    const lock = await checkLock(root, config);
    if (lock === 'missing') {
      return fail('lemmata: rules are not locked; run lemmata lock --accept (no .lemmata/lock.json)');
    }
    const dirty = lock.filter((v) => GUARDED(v.path));
    if (dirty.length > 0) {
      return fail(
        [
          'lemmata: locked rules, contracts, links or config changed since the lock; review, then run lemmata lock --accept:',
          ...dirty.map((v) => `  ${v.path} (${v.change})`),
        ].join(NL),
      );
    }
    const sets = await loadRuleSets(root);
    if (opts.spec !== undefined && !sets.some((s) => s.specId === opts.spec)) {
      return fail(`lemmata: unknown spec "${opts.spec}"; locked specs: ${sets.map((s) => s.specId).join(', ') || '(none)'}`);
    }
    const chosen: RuleSet[] = opts.spec === undefined ? sets : sets.filter((s) => s.specId === opts.spec);
    const known = new Set(chosen.flatMap((s) => s.rules.map((r) => r.id)));
    const unknown = (opts.rules ?? []).filter((id) => !known.has(id));
    if (unknown.length > 0) {
      return fail(
        `lemmata: unknown rule ${unknown.map((u) => `"${u}"`).join(', ')}${opts.spec === undefined ? '' : ` in spec ${opts.spec}`}; locked rules: ${[...known].sort().join(', ') || '(none)'}`,
      );
    }
    // A superseded rule is never drafted; naming one is an error, not a silent no-op.
    const state = supersedeState(sets);
    for (const id of opts.rules ?? []) {
      const set = chosen.find((s) => isSuperseded(state, s.specId, id));
      if (set) return fail(`${id} is superseded by ${state.superseded.get(ruleKey(set.specId, id))!.rules.join(', ')}; no evidence drafted`);
    }
    if (opts.survivors) {
      const off = chosen
        .flatMap((s) => s.rules)
        .filter((r) => opts.rules!.includes(r.id) && suiteOfRule(config, r).name !== MAIN_SUITE)
        .map((r) => `${r.id} is in suite ${suiteOfRule(config, r).name}`);
      if (off.length > 0) return fail(`${mainOnly}: ${off.join(', ')}`);
    }

    // A rule has evidence only when its tag is in its own suite's dir: a tag elsewhere runs under another runner.
    const tagged = new Map<string, Set<string>>();
    for (const s of suites) tagged.set(s.name, await taggedRuleIds(root, s.evidenceDir));
    // One suite per run keeps each spec's draft dir and review file about one runner.
    let todo: { set: RuleSet; rules: Rule[] }[] = [];
    const elsewhere = new Map<string, number>();
    const named = opts.rules !== undefined && opts.rules.length > 0;
    // Plain runs draft only the rules that turn a report red without evidence; the others cost as much to draft.
    let leftOut = 0;
    for (const set of chosen) {
      const wanted = named
        ? activeRules(set, state).filter((r) => opts.rules!.includes(r.id))
        : activeRules(set, state).filter((r) => !tagged.get(suiteOfRule(config, r).name)!.has(r.id));
      const rules: Rule[] = [];
      for (const r of wanted) {
        const name = suiteOfRule(config, r).name;
        if (name !== suite.name) elsewhere.set(name, (elsewhere.get(name) ?? 0) + 1);
        else if (named || opts.all || config.blockOn.includes(r.criticality)) rules.push(r);
        else leftOut++;
      }
      if (rules.length > 0) todo.push({ set, rules });
    }
    const otherSuites = suites
      .filter((s) => elsewhere.has(s.name))
      .map((s) => `${elsewhere.get(s.name)} rule(s) in suite ${s.name}: run lemmata evidence${s.name === MAIN_SUITE ? '' : ` --suite ${s.name}`}`);
    const leftOutNote =
      leftOut === 0 ? [] : [`${plural(leftOut, 'non-blocking rule', 'non-blocking rules')} without evidence left out (--all drafts them too)`];
    if (todo.length === 0) {
      return {
        exitCode: 0,
        summary:
          [
            otherSuites.length === 0 && leftOut === 0
              ? 'lemmata evidence: nothing to write (every locked rule already has evidence)'
              : otherSuites.length === 0
                ? 'lemmata evidence: nothing to write'
                : `lemmata evidence: nothing to write in suite ${suite.name}`,
            ...leftOutNote,
            ...otherSuites,
          ].join(NL) + NL,
      };
    }

    // survivors mode: read every named rule's list before any build or model call; a rule without a current list,
    // at or above the threshold, or with nothing surviving is reported and left out, the others still run.
    // A rule with a locked scope is drafted for, and judged on, the survivors and counts inside it.
    const survivorPlans = new Map<string, SurvivorPlan>();
    /** survivors mode: per-function counts of each planned rule without a scope, for the scope proposal */
    const unscopedCounts = new Map<string, FunctionCounts>();
    const survivorNotes: string[] = [];
    let stale = false;
    if (opts.survivors) {
      for (const t of todo) {
        const keep: Rule[] = [];
        const locked = await loadContract(root, t.set.specId, 'locked');
        for (const r of t.rules) {
          const scope = locked?.scopes?.[r.id];
          const cur = await currentSurvivors(root, config, r.id, scope);
          if (!cur.ok) {
            stale = true;
            survivorNotes.push(cur.reason);
            continue;
          }
          const staleEntries = scope ? staleScopeEntries(root, cur.counts, scope, cur.targets) : [];
          if (staleEntries.length > 0) {
            survivorNotes.push(
              `${r.id}: scope entries that match no function now: ${staleEntries.join(', ')}; verify does not count the rule's mutation score until the contract's scope is fixed`,
            );
          }
          const counts = scope ? scopedCounts(cur.counts, scope) : cur.score;
          const list = scope ? cur.survivors.filter((s) => survivorInScope(s, scope)) : cur.survivors;
          const score = counts.covered ? counts.killed / counts.covered : 0;
          // With few mutants a proof counts only when none survives, so the last ones are worth a test above the threshold too.
          const forProof = counts.covered < config.verify.mutationMinMutants && list.length > 0 && (await linkedFunction(root, r.id, config)) !== null;
          if (score >= config.mutationThreshold && !forProof) {
            survivorNotes.push(
              `${r.id}: mutation score ${(Math.floor(score * 100) / 100).toFixed(2)} is at or above the threshold ${config.mutationThreshold.toFixed(2)}; nothing to draft`,
            );
            continue;
          }
          if (list.length === 0) {
            survivorNotes.push(`${r.id}: no surviving mutants recorded${scope ? ' in its scope' : ''}; nothing to draft`);
            continue;
          }
          survivorPlans.set(r.id, survivorPlan(counts, list));
          if (!scope) unscopedCounts.set(r.id, cur.counts);
          keep.push(r);
        }
        t.rules = keep;
      }
      todo = todo.filter((t) => t.rules.length > 0);
      if (todo.length === 0) return { exitCode: stale ? 1 : 0, summary: [...survivorNotes, 'lemmata evidence: nothing to write'].join(NL) + NL };
    }

    // Plain runs: say what is drafted and what it should cost before any build or model call, and stop when the
    // estimate is already above the ceiling (the ceiling alone stops a run only after the money is spent).
    const ruleCount = todo.reduce((n, t) => n + t.rules.length, 0);
    if (!opts.survivors) {
      const est = await estimateFromHistory(root);
      const what = `drafting ${plural(ruleCount, 'rule', 'rules')} in ${plural(todo.length, 'spec', 'specs')}`;
      const usd = (n: number): string => `$${n.toFixed(2)}`;
      const basis = est === null ? '' : `${usd(est.perRuleUsd)} per rule over the last ${plural(est.runs, 'run', 'runs')}`;
      opts.onPlan?.(
        est === null
          ? `lemmata evidence: ${what}; no cost estimate yet (no earlier evidence run recorded)${NL}`
          : `lemmata evidence: ${what}; estimated cost ~${usd(est.perRuleUsd * ruleCount)} (${basis})${NL}`,
      );
      if (est !== null && est.perRuleUsd * ruleCount > config.costCeilingUsd) {
        return fail(
          [
            `lemmata: estimated cost ~${usd(est.perRuleUsd * ruleCount)} for ${plural(ruleCount, 'rule', 'rules')} is above costCeilingUsd ${usd(config.costCeilingUsd)} (${basis}); nothing was drafted`,
            'Narrow the run with --spec or --rule, or raise costCeilingUsd in .lemmata/config.yaml.',
          ].join(NL),
        );
      }
    }

    const plans = await deps.adapter.listPlans(root);
    const planSpecId = (p: PlanDoc): string | null => {
      if (p.specPath === null) return null;
      try {
        return specIdOfHeader(p.specPath);
      } catch {
        return null;
      }
    };

    // Existing test harnesses (testing/, test-support/, *-harness.ts, ...): without their declarations the
    // writer cannot build the app's dependencies and skips rules that need them. Declarations only, capped.
    const harnesses = (
      await glob(['**/*.{ts,tsx}'], {
        cwd: root,
        onlyFiles: true,
        ignore: ['**/node_modules/**', '**/dist/**', '.lemmata/**', ...suites.map((s) => `${s.evidenceDir}/**`), '**/*.test.*', '**/*.spec.*', '**/*.d.ts'],
      })
    )
      .filter(isTestSetupPath)
      .sort()
      .slice(0, MAX_HARNESSES);

    // Built only now, so a missing key or price cannot hide the problems above.
    const llm = typeof deps.llm === 'function' ? deps.llm() : deps.llm;
    // The trial runs unreviewed LLM-written tests here: off unless turned on (opts.trial or config).
    // A suite without the runtime import guard never runs them, whatever is asked.
    const explicit = suite.trial ? (opts.trial ?? config.evidence.trial) : false;
    const enabled = explicit === true;
    const trialOff: TrialOff | null = enabled
      ? null
      : !suite.trial
        ? { reason: 'suite', suite: suite.name, packageRoot: suite.root }
        : explicit === false
          ? { reason: opts.trial === false ? 'flag' : 'config' }
          : { reason: 'default' };
    const testSetup =
      suite.runner === 'angular' && suite.angular ? readTestTarget(root, suite.angular.project, suite.angular.target).setupFiles : undefined;
    // The trial runs the tests against the built code: build once, before any model call is spent.
    if (enabled) {
      const err = await runPrepare(root, config);
      if (err !== null) return { exitCode: 1, summary: `lemmata: ${prepareFailed(err, { tail: true })}${NL}` };
    }
    let trialRan = false;
    const wiringMissing: string[] = [];
    // Secret-looking files and files whose real path leaves the repo are never sent to the model.
    const refused: { path: string; reason: string }[] = [];
    const wiring = await findWiring(root, config.evidence.wiring, config.evidenceDir, wiringMissing, refused);
    // Guides are read like configured wiring files: exactly the listed files, capped, missing ones reported.
    const guidesMissing: string[] = [];
    const guides = await findWiring(root, config.evidence.guides, config.evidenceDir, guidesMissing, refused);
    const lines: string[] = [];
    let stopped: string[] | null = null;
    for (const [i, { set, rules }] of todo.entries()) {
      const specId = set.specId;
      const before = deps.meter?.spentUsd ?? 0;
      try {
        const specPlans = plans.filter((p) => planSpecId(p) === specId);
        const lockedContract = await loadContract(root, specId, 'locked');
        // Only main-suite rules have links that are proved.
        const linked: LinkedFunction[] = [];
        if (suite.name === MAIN_SUITE) {
          for (const r of rules) {
            const fn = await linkedFunction(root, r.id, config);
            if (fn !== null) linked.push({ ruleId: r.id, ...fn });
          }
        }
        const { declarations, failures, helpers, imported, keptStrings } = await specDeclarations(root, suite, specId, specPlans, lockedContract, harnesses, linked);
        const base: Omit<EvidenceInput, 'rules'> = {
          root,
          specId,
          evidenceDir: suite.evidenceDir,
          verify: config.verify,
          allowBuiltins: config.evidence.allowBuiltins,
          ...(permissionsNonDefault(config.evidence.permissions) ? { permissions: config.evidence.permissions } : {}),
          suite,
          ...(testSetup ? { testSetup } : {}),
          plans: specPlans,
          declarations,
          helpers,
          lockedContract,
          linked,
          wiring,
          guides,
          trial: enabled ? { runner: deps.runner ?? vitestAdapter } : null,
        };
        let draft: EvidenceDraft;
        let runs: SurvivorRun[] | null = null;
        let failedBatch: string | null = null;
        const proposals: ScopeProposal[] = [];
        if (opts.survivors) {
          ({ draft, runs, failed: failedBatch } = await draftSurvivors(root, config, base, rules, survivorPlans, llm));
          for (const run of runs) {
            const counts = unscopedCounts.get(run.ruleId);
            if (counts === undefined) continue;
            const verdicts = new Map(draft.notAboutRule.filter((n) => n.ruleId === run.ruleId).map((n) => [n.survivor, n.reason]));
            if (!run.complete) {
              // Only a rule the writer already judged some survivors of could have had a proposal.
              if (verdicts.size > 0) proposals.push({ ruleId: run.ruleId, incomplete: true });
              continue;
            }
            const notAbout = new Set(run.list.flatMap((x, i) => (verdicts.has(x.id) ? [i] : [])));
            const p = proposeScope(counts, run.list.map((x) => x.record), notAbout);
            if (p === null) continue;
            draft.contract.scopes = { ...draft.contract.scopes, [run.ruleId]: p.scope };
            proposals.push({
              ruleId: run.ruleId,
              ...p,
              examples: p.excluded.map((x) => {
                const id = run.list[x.reasonIndex]!.id;
                return { example: id, reason: verdicts.get(id)! };
              }),
            });
          }
        } else draft = await writeEvidence({ ...base, rules }, llm);

        const evDir = path.join(root, '.lemmata', 'drafts', evidenceDraftsName(suite.name), specId);
        const reviewFile = path.join(root, '.lemmata', 'drafts', evidenceReviewName(specId, suite.name));
        const otherIds = new Set(set.rules.filter((r) => suiteOfRule(config, r).name !== suite.name).map((r) => r.id));
        const prior = otherIds.size === 0 ? null : await loadContract(root, specId, 'draft').catch(() => null);
        const others = withOtherSuites(withLockedScopes({ specId, entries: [] }, lockedContract), prior, otherIds);
        try {
          // The review goes first so a stale one never describes drafts that are already replaced.
          await rm(reviewFile, { force: true });
          await rm(evDir, { recursive: true, force: true });
          for (const f of draft.files) {
            const abs = path.join(evDir, ...f.path.split('/'));
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, f.content, 'utf8');
          }
          await saveContract(root, withOtherSuites(withLockedScopes(draft.contract, lockedContract), prior, otherIds), 'draft');
          const cost = deps.meter ? deps.meter.spentUsd - before : null;
          await writeFile(reviewFile, renderReview(specId, rules, draft, failures, cost, trialOff, wiring, wiringMissing, guides, guidesMissing, refused, runs, proposals, imported, keptStrings), 'utf8');
        } catch (e) {
          // Half-written drafts must not reach lock --accept: drop this suite's evidence drafts for the spec,
          // keeping only the contract entries and scopes another suite's run drafted.
          await Promise.allSettled([
            rm(evDir, { recursive: true, force: true }),
            rm(reviewFile, { force: true }),
            others.entries.length > 0 || Object.keys(others.scopes ?? {}).some((id) => otherIds.has(id))
              ? saveContract(root, others, 'draft')
              : rm(contractFile(root, specId, 'draft'), { force: true }),
          ]);
          throw e;
        }
        if (draft.trial && trialDidRun(draft.trial)) trialRan = true;
        lines.push(
          `${specId}: ${draft.files.length} files, ${draft.problems.length + failures.length + wiringMissing.length + guidesMissing.length + refused.length} problems, ${draft.skipped.length} skipped, ${draft.trial ? trialSummary(draft.trial, runs === null ? 'rules' : 'batches') : trialOff ? trialOffSummary(trialOff) : 'trial at HEAD: off'} -> .lemmata/drafts/${evidenceDraftsName(suite.name)}/${specId}/`,
          ...(runs ?? []).map((r) => `  ${survivorLine(r, proposals)}`),
        );
        if (failedBatch !== null) {
          // survivors mode: what was paid for is written; no further call is made after a failed one.
          stopped = [
            `lemmata: survivors mode stopped at a failed batch (${failedBatch}); the batches before it were written, the rest is listed as problems in the review`,
            ...(i + 1 < todo.length ? [`not done (nothing written for them): ${todo.slice(i + 1).map((t) => t.set.specId).join(', ')}`] : []),
          ];
          break;
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return fail(
          [
            `lemmata: ${message}`,
            ...survivorNotes,
            ...(lines.length > 0 ? ['drafts written:', ...lines.map((l) => `  ${l}`)] : []),
            `not done (nothing written for them): ${todo.slice(i).map((t) => t.set.specId).join(', ')}`,
            ...(deps.meter ? [`cost so far: $${deps.meter.spentUsd.toFixed(2)}`] : []),
          ].join(NL),
        );
      }
    }
    // Every spec was written: the run's cost per rule feeds the next runs' estimates.
    if (deps.meter && !opts.survivors) {
      await deps.meter.recordRun(EVIDENCE_RUN_LABEL, { rules: ruleCount, runCostUsd: deps.meter.spentUsd - startSpent });
    }
    return {
      exitCode: stale || stopped !== null ? 1 : 0,
      summary:
        [
          ...survivorNotes,
          ...lines,
          ...(stopped ?? []),
          ...leftOutNote,
          ...otherSuites,
          ...(leftovers.length > 0
            ? [`warning: could not remove leftovers of an interrupted trial (they hold unreviewed tests; delete them): ${leftovers.join(', ')}`]
            : []),
          'Next: review .lemmata/drafts/*.evidence-review.md, then run `lemmata lock --accept`.',
          ...(trialRan
            ? [
                'The drafted tests ran against the current code with only basic system environment variables. This is not isolation: the tests can read any file your account can read. Pass --no-trial or set evidence: { trial: false } to skip that.',
              ]
            : []),
          ...(deps.meter ? [`cost: $${deps.meter.spentUsd.toFixed(2)}`] : []),
        ].join(NL) + NL,
    };
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
}
