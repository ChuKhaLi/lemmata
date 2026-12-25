import type { Config } from '../config.js';
import { existsSync, rmdirSync, unlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanupOnInterrupt } from '../adapters/interrupt.js';
import { linkPackageModules, newOverlayDir, removeOverlay } from '../adapters/overlay.js';
import { toPackagePath, toRepoPath } from '../adapters/packageRoot.js';
import { typecheck, type TypeErrorEntry } from '../adapters/typecheck.js';
import type { LlmClient } from '../llm/types.js';
import type { GuardWhy } from '../runtime/guard.js';
import type { WitnessWhy } from '../adapters/witnessSink.js';
import { NO_EVIDENCE_KINDS, RULE_ID_PATTERN, type Rule } from '../rules/schema.js';
import type { PlanDoc } from '../specs/types.js';
import type { Suite } from '../suites.js';
import { scanEvidenceFile, scanHelperFile } from './cheats.js';
import { ContractEntrySchema, contractStubs, moduleUnderDir, type Contract, type ContractEntry } from './contract.js';
import {
  EVIDENCE_SURVIVORS_SYSTEM,
  EVIDENCE_SYSTEM,
  EvidenceOutputSchema,
  evidenceRepairUser,
  evidenceTrialRepairUser,
  evidenceUser,
  type EvidenceOutput,
  type EvidencePromptContext,
} from './prompt.js';
import { ruleTestFacts } from './ruleIds.js';
import { ruleResults, trialRun, type RuleState, type TrialResult, type TrialRunner } from './trial.js';

/** Why a run refused something: an import (guard) or a witness call (sink). */
export type RefusedWhy = GuardWhy | WitnessWhy;

export type EvidenceInput = {
  root: string;
  specId: string;
  evidenceDir: string;
  rules: Rule[];
  plans: PlanDoc[];
  declarations: Map<string, string>;
  /** path → .d.ts of existing helpers */
  helpers: Map<string, string>;
  lockedContract: Contract | null;
  /** the functions the rules' locked links call (L4) */
  linked?: EvidencePromptContext['linked'];
  /** composition-root files shown to the writer in full; `[]` sends none */
  wiring: { path: string; text: string; truncated: boolean }[];
  /** maintainer-written guides on how to test this repo (evidence.guides), shown in full; absent = none */
  guides?: { path: string; text: string; truncated: boolean }[];
  /** the repo's verify config: tsconfig for the typecheck, witness mode and vitest config for the trial */
  verify?: Config['verify'];
  /** the suite the drafts are for (evidenceDir above is its dir); absent = main. Its tsconfig types the drafts. */
  suite?: Suite;
  /** evidence.allowBuiltins: Node builtins helpers may load on top of the default allowlist (absent = none) */
  allowBuiltins?: string[];
  /** evidence.permissions: what the trial's test processes may do under Node's permission model (absent = defaults) */
  permissions?: Config['evidence']['permissions'];
  /** setup files the suite's test target runs before every test, named to the writer */
  testSetup?: string[];
  /** run each batch at HEAD and repair red tests once; `null` = off */
  trial: { runner: TrialRunner; /** replaces `trialRun` (tests) */ run?: typeof trialRun } | null;
  /** survivors mode: exactly one rule, its surviving mutants and existing tests; no helpers, no new interfaces */
  survivors?: EvidencePromptContext['survivors'];
};

/**
 * Typecheck drafts of a package-root suite inside its package (`pkgRoot`, repo-relative) with its own tsconfig: the
 * overlay mirrors the repo, so the package's part of it is `<overlay>/<pkgRoot>`. Files go in package-relative (the
 * overlay is outside the package: `../..` paths) and errors come back repo-relative.
 */
async function packageTypecheck(
  root: string,
  pkgRoot: string,
  files: string[],
  overlay: string,
  tsconfig: string | null,
): Promise<TypeErrorEntry[]> {
  const errors = await typecheck(
    path.join(root, ...pkgRoot.split('/')),
    files.map((f) => path.posix.relative(pkgRoot, f)),
    { overlayRoot: path.join(overlay, ...pkgRoot.split('/')), tsconfig: tsconfig === null ? null : toPackagePath(pkgRoot, tsconfig) },
  );
  return errors.map((e) => ({ ...e, file: toRepoPath(pkgRoot, e.file) }));
}

export type EvidenceProblem = { ruleId: string | null; problem: string };
type DraftFile = { path: string; content: string };

export type TrialReport = {
  /** green at HEAD in the batch run that decided the batch */
  green: string[];
  /** red at HEAD, kept unchanged because the writer says the code breaks the rule */
  flagged: { ruleId: string; reason: string; failure: string }[];
  /** not green at HEAD after the trial repair: dropped */
  droppedRed: { ruleId: string; failure: string }[];
  /** an import or witness call in the draft was refused at run time: dropped without a repair round */
  droppedRefused: { ruleId: string; why: RefusedWhy }[];
  /** not green before the trial repair, green after it; `failure` is the one that triggered the repair */
  repaired: { ruleId: string; failure: string }[];
  /** kept without a trial run */
  notTrialled: { ruleId: string; reason: string }[];
  /** batches kept as the static checks left them */
  couldNotRun: { batch: string; message: string }[];
};

export type EvidenceDraft = {
  /** path relative to <specId>/ */
  files: DraftFile[];
  contract: Contract;
  problems: EvidenceProblem[];
  skipped: { ruleId: string; reason: string }[];
  /** `null` when the trial is off */
  trial: TrialReport | null;
  /** survivors mode: survivors the writer answered no test for, with why; `[]` outside survivors mode */
  notAboutRule: NotAboutRule[];
};

export type NotAboutRule = { ruleId: string; survivor: string; reason: string };

const CHUNK_SIZE = 15;
const NOT_WRITTEN = new Set<Rule['kind']>(['external-contract', 'global']);
const HELPER_PATH = /^helpers\/[A-Za-z0-9_][A-Za-z0-9._-]*\.ts$/;
const RULE_FILE = /^(R-[a-z0-9-]+-\d{3})\.test\.ts$/;
/**
 * Test scaffolding by whole directory names or file stems, never by a word inside a name:
 * `ab-test/assign.ts`, `send-test-email.ts` and `fixtures/schedule.ts` are product code.
 */
const TEST_SETUP_DIR = /^(?:tests?|testing|testkit|__tests__|__mocks__|__fixtures__|test-?(?:utils?|support|helpers))$/i;
// Plain names too (harness.ts, fixture.ts: a real repo's story-ad harnesses), and a test-support suffix
// (sell-test-support.ts); missing them hid the harness that drives a story video to its final review.
const TEST_SETUP_STEM =
  /^(?:testkit|testing|test-?(?:utils?|support|helpers)|setup-?tests?|fixtures?|harness|mocks?|fakes?)$|[-.](?:fixtures?|harness|testkit|mocks?|fakes?|test-?(?:utils?|support|helpers))$/i;
export const isTestSetupPath = (module: string): boolean => {
  const parts = module.split('/');
  const stem = (parts.pop() ?? '').replace(/\.[cm]?tsx?$/, '');
  return parts.some((d) => TEST_SETUP_DIR.test(d)) || TEST_SETUP_STEM.test(stem);
};

const entryKey = (e: { module: string; export: string }) => `${e.module}\u0000${e.export}`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const needsProperty = (r: Rule) => r.target_level === 'L3' || r.target_level === 'L4';
const isHelperPath = (p: string) => HELPER_PATH.test(p) && !p.endsWith('.test.ts');

const MUTANTS_PATH = /^(R-[a-z0-9-]+-\d{3})\.mutants(-([2-9]|[1-9]\d+))?\.test\.ts$/;

/** The rule an evidence test path belongs to (`<id>.test.ts` or `<id>.mutants[-N].test.ts`), else null. */
export function evidenceRuleId(p: string): string | null {
  if (p.endsWith('.test.ts')) {
    const id = p.slice(0, -'.test.ts'.length);
    if (RULE_ID_PATTERN.test(id)) return id;
  }
  return MUTANTS_PATH.exec(p)?.[1] ?? null;
}

/** `<id>.mutants.test.ts` for n = 1, else `<id>.mutants-<n>.test.ts`. */
export const mutantsFileName = (ruleId: string, n: number): string =>
  n === 1 ? `${ruleId}.mutants.test.ts` : `${ruleId}.mutants-${n}.test.ts`;

/** The first mutants file name of a rule not in `taken`. */
export function nextMutantsFileName(ruleId: string, taken: ReadonlySet<string>): string {
  let n = 1;
  while (taken.has(mutantsFileName(ruleId, n))) n++;
  return mutantsFileName(ruleId, n);
}

/** Exactly the paths the writer can emit: `<ruleId>.test.ts`, `<ruleId>.mutants[-N].test.ts` or `helpers/<name>.ts`. */
export const isEvidenceFilePath = (p: string): boolean =>
  isHelperPath(p) || (p.endsWith('.test.ts') && evidenceRuleId(p) !== null);

/** Accepted content of one model response for one chunk. */
type ChunkState = {
  files: Map<string, string>;
  entries: Map<string, ContractEntry>;
  /** invalid contract entries of the latest response */
  contractIssues: { rules: string[]; message: string }[];
  skipped: Map<string, string>;
};

type CheckResult = {
  ruleFailures: Map<string, string[]>;
  /** failures not attributable to an assigned rule */
  general: string[];
  /** helper files that failed a check */
  badHelpers: Set<string>;
};

function normalizeDir(d: string): string {
  const n = path.posix.normalize(d.split(String.fromCharCode(92)).join('/')).replace(/\/+$/, '');
  return n === '.' ? '' : n.replace(/^\.\//, '');
}

/** Turn a response into chunk state; path violations are dropped (never repaired) and reported. */
function accept(data: EvidenceOutput, assigned: Set<string>, pathProblems: EvidenceProblem[], evidenceDir: string): ChunkState {
  const files = new Map<string, string>();
  for (const f of data.files) {
    const ruleFile = RULE_FILE.exec(f.path);
    const ok = (ruleFile !== null && assigned.has(ruleFile[1]!)) || isHelperPath(f.path);
    if (!ok) {
      const base = f.path.split(/[\\/]/).pop() ?? '';
      const owner = RULE_FILE.exec(base)?.[1];
      pathProblems.push({
        ruleId: owner !== undefined && assigned.has(owner) ? owner : null,
        problem: `dropped file "${f.path}": path must be "<ruleId>.test.ts" for a rule in this request or "helpers/<name>.ts"`,
      });
      continue;
    }
    if (files.has(f.path)) {
      pathProblems.push({
        ruleId: ruleFile?.[1] ?? null,
        problem: `dropped duplicate file "${f.path}" (the first copy was kept)`,
      });
      continue;
    }
    files.set(f.path, f.content);
  }

  const entries = new Map<string, ContractEntry>();
  const contractIssues: ChunkState['contractIssues'] = [];
  for (const e of data.contract) {
    const parsed = ContractEntrySchema.safeParse(e);
    if (parsed.success && moduleUnderDir(parsed.data.module, evidenceDir)) {
      // The overlay stub for it would overwrite an evidence file during typecheck.
      contractIssues.push({
        rules: e.rules,
        message: `contract entry ${e.module}#${e.export} dropped: module is under the evidence dir ${normalizeDir(evidenceDir)}`,
      });
    } else if (parsed.success && parsed.data.origin === 'proposed' && isTestSetupPath(parsed.data.module)) {
      // A proposed module is product code someone must build; test scaffolding there is never built.
      // Plan modules are named by a person in the plan, so they are never second-guessed.
      contractIssues.push({
        rules: e.rules,
        message: `contract entry ${e.module}#${e.export} dropped: it is test setup, which goes in helpers/<name>.ts, not in a ${parsed.data.origin} product module`,
      });
    } else if (parsed.success) entries.set(entryKey(parsed.data), parsed.data);
    else {
      const why = parsed.error.issues.map((i) => `${i.path.join('.') || 'entry'}: ${i.message}`).join('; ');
      // An existing export is typechecked against the real code, never a stub, so a malformed signature
      // only loses the contract pin: drop the entry, keep the tests (no rule fails, no repair for it).
      const onlySignature = e.origin === 'existing' && parsed.error.issues.every((i) => i.path[0] === 'signature');
      contractIssues.push(
        onlySignature
          ? { rules: [], message: `contract entry ${e.module}#${e.export} dropped (the test is kept; existing code is checked as it is): ${why}` }
          : { rules: e.rules, message: `contract entry ${e.module}#${e.export} dropped: ${why}` },
      );
    }
  }

  const skipped = new Map<string, string>();
  for (const s of data.skipped) {
    if (assigned.has(s.ruleId) && !files.has(`${s.ruleId}.test.ts`)) skipped.set(s.ruleId, s.reason);
  }
  return { files, entries, contractIssues, skipped };
}

// Survivors mode (design: survivor evidence). Every model response passes through `received` before `accept`.

/** The system text of every call: survivors mode adds its addendum. */
const systemFor = (input: EvidenceInput): string =>
  input.survivors ? `${EVIDENCE_SYSTEM}\n\n${EVIDENCE_SURVIVORS_SYSTEM}` : EVIDENCE_SYSTEM;

/** Survivors mode: helpers and plan/proposed contract entries are dropped, each as a problem; the rest is kept. */
function survivorsOnly(ruleId: string, data: EvidenceOutput, problems: EvidenceProblem[]): EvidenceOutput {
  const files = data.files.filter((f) => {
    if (!isHelperPath(f.path)) return true;
    problems.push({ ruleId, problem: `dropped file "${f.path}": survivors mode writes no helpers (import an existing one)` });
    return false;
  });
  const contract = data.contract.filter((e) => {
    if (e.origin === 'existing') return true;
    problems.push({
      ruleId,
      problem: `contract entry ${e.module}#${e.export} dropped: survivors mode adds no new interfaces (${e.origin}); only "existing" entries are kept`,
    });
    return false;
  });
  return { ...data, files, contract };
}

/** Survivors mode: note the response's notAboutRule answers for the rule's listed survivors; the last answer wins. */
function noteNotAboutRule(s: NonNullable<EvidenceInput['survivors']>, data: EvidenceOutput, into: Map<string, NotAboutRule>): void {
  const listed = new Set(s.list.map((x) => x.id));
  for (const n of data.notAboutRule ?? []) {
    if (n.ruleId === s.ruleId && listed.has(n.survivor)) into.set(n.survivor, n);
  }
}

/** A model response as the checks see it; outside survivors mode it is unchanged and nothing is noted. */
function received(input: EvidenceInput, data: EvidenceOutput, problems: EvidenceProblem[], notAbout: Map<string, NotAboutRule>): EvidenceOutput {
  const s = input.survivors;
  if (!s) return data;
  noteNotAboutRule(s, data, notAbout);
  return survivorsOnly(s.ruleId, data, problems);
}

/** Rule ids whose test file imports the helper at `helperPath`. */
function helperUsers(helperPath: string, files: Map<string, string>, assigned: Set<string>): string[] {
  const name = escapeRe(helperPath.slice('helpers/'.length, -'.ts'.length));
  const ref = new RegExp(`helpers/${name}(?:\\.[jt]s)?['"\`]`);
  const users: string[] = [];
  for (const [p, text] of files) {
    const id = RULE_FILE.exec(p)?.[1];
    if (id !== undefined && assigned.has(id) && ref.test(text)) users.push(id);
  }
  return users;
}

async function check(
  input: EvidenceInput,
  specDir: string,
  rules: Rule[],
  st: ChunkState,
  base: Map<string, ContractEntry>,
  /** helpers written by earlier chunks of this spec: fixed, every later test imports these copies */
  kept: Map<string, string>,
  /** kept helpers this chunk sent a different copy of (already removed from st.files) */
  rewrites: Set<string>,
  /** survivors mode: notAboutRule answers by survivor id so far */
  notAbout?: Map<string, NotAboutRule>,
): Promise<CheckResult> {
  const assigned = new Set(rules.map((r) => r.id));
  // Survivors mode: no file is a finished answer when every listed survivor is answered in notAboutRule.
  const allNotAbout = (id: string): boolean =>
    input.survivors?.ruleId === id && input.survivors.list.every((x) => notAbout?.has(x.id) ?? false);
  const ruleFailures = new Map<string, string[]>();
  const general: string[] = [];
  const badHelpers = new Set<string>();
  const fail = (id: string, msg: string) => ruleFailures.set(id, [...(ruleFailures.get(id) ?? []), msg]);
  const helperFail = (p: string, msg: string) => {
    badHelpers.add(p);
    const users = helperUsers(p, st.files, assigned);
    if (users.length === 0) general.push(`${msg} (helper dropped)`);
    for (const id of users) fail(id, msg);
  };


  // Cheats, and witness()/checkProperty() calls that live in helpers (runtime ignores them there).
  for (const [p, text] of st.files) {
    const owner = RULE_FILE.exec(p)?.[1];
    // Helpers get the same checks verify applies to them (no test registration or test-runtime imports).
    // The scan judges out-of-repo imports from the repo-relative path, as verify does.
    const repoPath = specDir ? `${specDir}/${p}` : p;
    for (const c of owner !== undefined ? scanEvidenceFile(repoPath, text) : scanHelperFile(repoPath, text, { allowBuiltins: input.allowBuiltins ?? [] })) {
      const msg = `${p}:${c.line}: cheat "${c.code}"`;
      if (owner !== undefined) fail(owner, msg);
      else helperFail(p, msg);
    }
    if (owner === undefined && /\b(?:witness|checkProperty)\s*\(/.test(text)) {
      helperFail(p, `${p}: helpers must not call witness() or checkProperty(); call them in the rule's own .test.ts`);
    }
  }

  // Each assigned rule: its own file, tagged test name, witness, property test when L3+.
  for (const r of rules) {
    const file = `${r.id}.test.ts`;
    const text = st.files.get(file);
    if (text === undefined) {
      if (!st.skipped.has(r.id) && !allNotAbout(r.id)) fail(r.id, `no file ${file} for ${r.id}`);
      continue;
    }
    // From the syntax tree: a call or tag inside a comment or string does not count.
    const facts = ruleTestFacts(file, text, r.id);
    if (!facts.taggedTest) fail(r.id, `${file}: no test name contains [${r.id}]`);
    if (!facts.witnessCall) {
      fail(r.id, `${file}: does not call witness('${r.id}') in the test file (imported from 'lemmata/witness')`);
    }
    if (needsProperty(r) && !facts.propertyCall) {
      fail(r.id, `${file}: target ${r.target_level} needs a property test calling checkProperty('${r.id}', fc, fc.property(...)) in the test file`);
    }
  }

  for (const issue of st.contractIssues) {
    const owners = issue.rules.filter((id) => assigned.has(id));
    if (owners.length === 0) general.push(issue.message);
    for (const id of owners) fail(id, issue.message);
  }

  // One typecheck over every draft file, placed in an overlay under the target root.
  if (st.files.size > 0) {
    const entries = new Map(base);
    for (const [k, e] of st.entries) entries.set(k, e);
    const stubs = contractStubs(input.root, { specId: input.specId, entries: [...entries.values()] });
    const overlay = newOverlayDir(input.root);
    const tmp = path.dirname(overlay);
    const overlayRel = path.relative(input.root, overlay).split(path.sep).join('/');
    const draftPrefix = `${overlayRel}/${specDir ? specDir + '/' : ''}`;
    const links: string[] = [];
    // Ctrl+C or a kill mid-check must not leave the overlay linked to a real node_modules (a later recursive delete of
    // .lemmata/tmp would reach through it): unlink the package links; the overlay's own files are harmless.
    const release = cleanupOnInterrupt(() => {
      for (const l of links) {
        try {
          unlinkSync(l);
        } catch {
          try {
            rmdirSync(l);
          } catch {
            // best effort
          }
        }
      }
    });
    try {
      const listed: string[] = [];
      // Earlier chunks' helpers are in the overlay as they were kept; this chunk's copies of them are not.
      const overlayFiles = new Map(kept);
      for (const [p, text] of st.files) if (!kept.has(p)) overlayFiles.set(p, text);
      for (const [p, text] of overlayFiles) {
        const abs = path.join(overlay, ...specDir.split('/').filter(Boolean), ...p.split('/'));
        await mkdir(path.dirname(abs), { recursive: true });
        // 'wx': never replace a file already in the overlay (paths that alias on this filesystem).
        try {
          await writeFile(abs, text, { encoding: 'utf8', flag: 'wx' });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          const msg = `${p}: collides with another draft file on this filesystem`;
          const owner = RULE_FILE.exec(p)?.[1];
          if (owner !== undefined && assigned.has(owner)) fail(owner, msg);
          else helperFail(p, msg);
          continue;
        }
        listed.push(`${draftPrefix}${p}`);
      }
      for (const [mod, text] of stubs) {
        const abs = path.join(overlay, ...mod.split('/'));
        await mkdir(path.dirname(abs), { recursive: true });
        try {
          await writeFile(abs, text, { encoding: 'utf8', flag: 'wx' });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          const msg = `contract stub ${mod} collides with a draft file; move the module out of the evidence dir`;
          const owners = [...entries.values()]
            .filter((x) => x.module === mod)
            .flatMap((x) => x.rules)
            .filter((id) => assigned.has(id));
          if (owners.length === 0) general.push(msg);
          for (const id of new Set(owners)) fail(id, msg);
        }
      }
      const pkgRoot = input.suite?.root ?? null;
      // A package suite's drafts resolve bare imports through the package's own node_modules, linked into the overlay.
      const linked = pkgRoot === null ? [...stubs.keys()] : [...stubs.keys(), `${pkgRoot}/package.json`];
      await linkPackageModules(input.root, overlay, linked, links);
      const tsconfig = input.suite ? input.suite.tsconfig : (input.verify?.tsconfig ?? null);
      const errors: TypeErrorEntry[] =
        pkgRoot === null
          ? await typecheck(input.root, listed, { overlayRoot: overlay, tsconfig })
          : await packageTypecheck(input.root, pkgRoot, listed, overlay, tsconfig);
      for (const e of errors) {
        if (e.file.startsWith(draftPrefix)) {
          const rel = e.file.slice(draftPrefix.length);
          const msg = `${rel}:${e.line}: ${e.message}`;
          const owner = RULE_FILE.exec(rel)?.[1];
          if (owner !== undefined && assigned.has(owner)) fail(owner, msg);
          else if (st.files.has(rel)) helperFail(rel, msg);
          else general.push(msg);
        } else if (e.file.startsWith(`${overlayRel}/`)) {
          const mod = e.file.slice(overlayRel.length + 1);
          const msg = `contract stub ${mod}:${e.line}: ${e.message}`;
          const owners = [...entries.values()]
            .filter((x) => x.module === mod)
            .flatMap((x) => x.rules)
            .filter((id) => assigned.has(id));
          if (owners.length === 0) general.push(msg);
          for (const id of new Set(owners)) fail(id, msg);
        }
        // Errors in the repository's own files are not the draft's fault; verify reports them.
      }
    } finally {
      release();
      const warning = await removeOverlay(overlay, links, tmp);
      if (warning) general.push(warning);
    }
  }
  // A rule that fails while importing a helper it tried to rewrite gets told why its copy is gone.
  for (const p of rewrites) {
    for (const id of helperUsers(p, st.files, assigned)) {
      if (ruleFailures.has(id)) {
        fail(id, `${p} already exists from an earlier batch of this spec and your rewrite was dropped; import it unchanged or put new code in a new helper file`);
      }
    }
  }
  return { ruleFailures, general, badHelpers };
}

function failureList(res: CheckResult): string[] {
  return [
    ...[...res.ruleFailures].flatMap(([id, msgs]) => msgs.map((m) => `${id}: ${m}`)),
    ...res.general,
  ];
}

/**
 * Merge a repair response: only failing rules' files are replaced; passing rules' files are kept.
 * A failing rule's file the repair did not resend is kept as it was and checked again (its failure
 * may have been a helper or contract entry the repair fixed), unless the repair skipped the rule.
 */
function mergeRepair(st: ChunkState, rep: ChunkState, res: CheckResult, assigned: Set<string>): ChunkState {
  const failing = new Set(res.ruleFailures.keys());
  const files = new Map(st.files);
  for (const id of failing) {
    const fixed = rep.files.get(`${id}.test.ts`);
    if (fixed !== undefined) files.set(`${id}.test.ts`, fixed);
    else if (rep.skipped.has(id)) files.delete(`${id}.test.ts`);
  }
  const passingFiles = new Map([...st.files].filter(([p]) => {
    const id = RULE_FILE.exec(p)?.[1];
    return id !== undefined && !failing.has(id);
  }));
  for (const [p, text] of rep.files) {
    if (!isHelperPath(p)) continue;
    // A helper that a passing rule imports is kept as it was.
    if (!st.files.has(p) || helperUsers(p, passingFiles, assigned).length === 0) files.set(p, text);
  }
  const skipped = new Map(st.skipped);
  for (const [id, reason] of rep.skipped) {
    if (failing.has(id) && !files.has(`${id}.test.ts`)) skipped.set(id, reason);
  }
  const entries = new Map(st.entries);
  for (const [k, e] of rep.entries) entries.set(k, e);
  return { files, entries, contractIssues: rep.contractIssues, skipped };
}

const emptyTrialReport = (): TrialReport => ({ green: [], flagged: [], droppedRed: [], droppedRefused: [], repaired: [], notTrialled: [], couldNotRun: [] });
const firstLine = (s: string) => s.split('\n')[0] ?? '';
const assertionCount = (text: string) => text.match(/\bexpect\s*\(|\bassert\s*\(|\bassert\.\w+\s*\(/g)?.length ?? 0;

/** Repo-relative module paths (no extension) that a file in `dir` imports by relative path. */
const resolvedImports = (dir: string, text: string): string[] =>
  [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) =>
    path.posix.normalize(path.posix.join(dir, m[1]!)).replace(/\.[cm]?[jt]sx?$/, ''),
  );

/** `helpers/<name>.ts` files a test imports, directly or through other helpers. */
function helperClosure(specDir: string, testText: string, files: Map<string, string>): string[] {
  const prefix = `${specDir}/helpers/`;
  const out = new Set<string>();
  const queue: [string, string][] = [[specDir, testText]];
  while (queue.length > 0) {
    const [dir, text] = queue.pop()!;
    for (const mod of resolvedImports(dir, text)) {
      if (!mod.startsWith(prefix)) continue;
      const p = `helpers/${mod.slice(prefix.length)}.ts`;
      if (out.has(p)) continue;
      out.add(p);
      const t = files.get(p);
      if (t !== undefined) queue.push([`${specDir}/helpers`, t]);
    }
  }
  return [...out];
}

/** A rule whose test reaches a plan/proposed contract module missing at HEAD cannot run there yet. */
function aheadOfCode(root: string, specDir: string, id: string, files: Map<string, string>, entries: ContractEntry[]): boolean {
  const missing = entries.filter((e) => e.origin !== 'existing' && !existsSync(path.join(root, ...e.module.split('/'))));
  if (missing.length === 0) return false;
  if (missing.some((e) => e.rules.includes(id))) return true;
  const text = files.get(`${id}.test.ts`) ?? '';
  const imported = new Set(resolvedImports(specDir, text));
  for (const h of helperClosure(specDir, text, files)) {
    for (const m of resolvedImports(`${specDir}/helpers`, files.get(h) ?? '')) imported.add(m);
  }
  return missing.some((e) => {
    const m = e.module.replace(/\.[cm]?[jt]sx?$/, '');
    return imported.has(m) || imported.has(m.replace(/\/index$/, ''));
  });
}

/** Why a repaired test file looks weaker than the one it replaces, or null. */
function weakened(old: string, next: string, rule: Rule): string | null {
  const [was, now] = [assertionCount(old), assertionCount(next)];
  if (now < was) return `fewer expect/assert calls: ${now} instead of ${was}`;
  for (const v of Object.values(rule.pinned)) {
    const s = String(v);
    if (old.includes(s) && !next.includes(s)) return `pinned value ${s} is gone`;
  }
  return null;
}

type RuleOutcomes = Map<string, { state: RuleState; failure: string }>;

/**
 * One trial run of a batch's tests for `ids`, with its own and the kept helpers; not ok = no result per test.
 * `refused`: rules the runtime import guard refused an import for (their own test, or a helper they reach).
 * A refusal no draft can be blamed for makes the run not ok and sets `refusedAll` to its `why`: every draft of the
 * run is then suspect (on POSIX Vite resolves `/`-prefixed specifiers with no importer, so the main attack comes
 * back unattributed). A not-ok run still carries the refusals it could attribute.
 */
async function runBatch(
  input: EvidenceInput,
  runner: TrialRunner,
  ids: string[],
  files: Map<string, string>,
  kept: Map<string, string>,
  problems: EvidenceProblem[],
): Promise<
  | { ok: true; results: RuleOutcomes; refused: Map<string, RefusedWhy>; /** this batch's own helpers the guard refused an import in */ refusedHelpers: Map<string, RefusedWhy> }
  | { ok: false; message: string; refused?: Map<string, RefusedWhy>; refusedHelpers?: Map<string, RefusedWhy>; refusedAll?: RefusedWhy }
> {
  const send = new Map(kept);
  for (const [p, text] of files) if (isHelperPath(p) && !kept.has(p)) send.set(p, text);
  for (const id of ids) {
    const text = files.get(`${id}.test.ts`);
    if (text !== undefined) send.set(`${id}.test.ts`, text);
  }
  let t: TrialResult | null;
  try {
    const run = input.trial?.run ?? trialRun;
    t = await run(input.root, input.evidenceDir, input.specId, [...send].map(([p, content]) => ({ path: p, content })), runner, input.verify || input.allowBuiltins || input.permissions ? { ...(input.verify ? { verify: input.verify } : {}), ...(input.allowBuiltins ? { allowBuiltins: input.allowBuiltins } : {}), ...(input.permissions ? { permissions: input.permissions } : {}) } : undefined);
  } catch (e) {
    // Any error here is a broken environment, never a reason to lose the paid batch (design 6.1a).
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  // No test file left to run: every rule is without a passing test.
  t ??= { kind: 'ran', total: 0, passed: 0, passedFiles: [], failing: [], loadFailures: [], runErrors: [], typeErrors: [], refused: [] };
  if (t.leftover !== undefined) problems.push({ ruleId: null, problem: t.leftover });
  if (t.kind === 'error') return { ok: false, message: t.message };
  // Refusals first: a refused import can also surface as a run error, and must not be kept for that.
  const specDir = [normalizeDir(input.evidenceDir), input.specId].filter(Boolean).join('/');
  const refused = new Map<string, RefusedWhy>();
  const refusedHelpers = new Map<string, RefusedWhy>();
  let refusedAll: RefusedWhy | undefined;
  for (const r of t.refused) {
    const owners =
      r.file === null
        ? []
        : ids.filter((id) => r.file === `${id}.test.ts` || helperClosure(specDir, send.get(`${id}.test.ts`) ?? '', send).includes(r.file!));
    // A refused helper of this batch is a draft in its own right, even when only a rule without a trial reaches it.
    const ownHelper = r.file !== null && isHelperPath(r.file) && files.has(r.file) && !kept.has(r.file);
    if (ownHelper && !refusedHelpers.has(r.file!)) refusedHelpers.set(r.file!, r.why);
    if (owners.length === 0 && !ownHelper) refusedAll ??= r.why;
    for (const id of owners) if (!refused.has(id)) refused.set(id, r.why);
  }
  if (refusedAll !== undefined) {
    return { ok: false, message: `a run-time refusal no draft can be blamed for (${refusedAll})`, refused, refusedHelpers, refusedAll };
  }
  if (t.runErrors.length > 0) {
    return { ok: false, message: `errors that cannot be pinned on one test: ${t.runErrors.map(firstLine).join('; ')}`, refused, refusedHelpers };
  }
  return { ok: true, results: ruleResults(t, ids), refused, refusedHelpers };
}

type TrialBatchArgs = {
  input: EvidenceInput;
  runner: TrialRunner;
  specDir: string;
  rules: Rule[];
  tag: string;
  llm: LlmClient;
  ctx: EvidencePromptContext;
  base: Map<string, ContractEntry>;
  kept: Map<string, string>;
  problems: EvidenceProblem[];
  /** survivors mode: notAboutRule answers by survivor id, shared with the chunk's earlier calls */
  notAbout: Map<string, NotAboutRule>;
};

/**
 * Run a statically checked batch at HEAD and repair its non-green tests once (design 6.1, 6.1a).
 * The repair may never bend a test to agree with the code: a repaired file with fewer assertions or
 * without a pinned value is refused, a repair that turns any green rule non-green is undone as a whole, and
 * only an unchanged test failing on an assertion can be kept as a possible code bug.
 */
async function trialBatch(a: TrialBatchArgs, st: ChunkState): Promise<{ st: ChunkState; dropped: string[]; report: TrialReport }> {
  const { input, specDir, kept } = a;
  const report = emptyTrialReport();
  let live = a.rules.filter((r) => st.files.has(`${r.id}.test.ts`));
  const contract = new Map(a.base);
  for (const [k, e] of st.entries) contract.set(k, e);

  // 1. Rules written ahead of their code are kept untried.
  let trialled: string[] = [];
  const all = new Map([...kept, ...st.files]);
  for (const r of live) {
    if (aheadOfCode(input.root, specDir, r.id, all, [...contract.values()])) {
      report.notTrialled.push({ ruleId: r.id, reason: 'interface not built yet' });
    } else trialled.push(r.id);
  }
  if (trialled.length === 0) return { st, dropped: [], report };

  // 2. First run. A draft the import guard refused is dropped at once: no repair round for it.
  const first = await runBatch(input, a.runner, trialled, st.files, kept, a.problems);
  const dropped: string[] = [];
  const dropRefused = (id: string, why: RefusedWhy, files: Map<string, string>) => {
    files.delete(`${id}.test.ts`);
    if (report.droppedRefused.some((d) => d.ruleId === id)) return;
    dropped.push(id);
    report.droppedRefused.push({ ruleId: id, why });
    report.notTrialled = report.notTrialled.filter((n) => n.ruleId !== id);
  };
  /** A refused helper goes with every rule that reaches it, trialled or not. */
  const dropRefusedHelpers = (helpers: Map<string, RefusedWhy>, files: Map<string, string>) => {
    const seen = new Map([...kept, ...files]);
    for (const [h, why] of helpers) {
      for (const r of live) {
        if (helperClosure(specDir, seen.get(`${r.id}.test.ts`) ?? '', seen).includes(h)) dropRefused(r.id, why, files);
      }
      files.delete(h);
    }
  };
  // A batch that cannot run is kept as the static checks left it, except for refused drafts. A refusal no draft can
  // be blamed for drops every trialled draft (fail closed), with the batch helpers only those rules use.
  if (!first.ok) {
    report.couldNotRun.push({ batch: a.tag, message: first.message });
    const all = new Map([...kept, ...st.files]);
    const reach = (ids: string[]) => new Set(ids.flatMap((id) => helperClosure(specDir, all.get(`${id}.test.ts`) ?? '', all)));
    const usedByTrialled = reach(trialled);
    // Attributed refusals keep their own why; with a refusal no draft can be blamed for, every other trialled draft goes too.
    for (const [id, why] of first.refused ?? []) dropRefused(id, why, st.files);
    if (first.refusedHelpers) dropRefusedHelpers(first.refusedHelpers, st.files);
    if (first.refusedAll !== undefined) {
      for (const id of trialled) dropRefused(id, first.refusedAll, st.files);
      const usedByOthers = reach(live.map((r) => r.id).filter((id) => st.files.has(`${id}.test.ts`)));
      for (const h of usedByTrialled) if (st.files.has(h) && !kept.has(h) && !usedByOthers.has(h)) st.files.delete(h);
    }
    return { st, dropped, report };
  }
  for (const [id, why] of first.refused) dropRefused(id, why, st.files);
  dropRefusedHelpers(first.refusedHelpers, st.files);
  const goneNow = new Set(report.droppedRefused.map((d) => d.ruleId));
  trialled = trialled.filter((id) => !goneNow.has(id));
  live = live.filter((r) => !goneNow.has(r.id));
  const before = first.results;
  const notGreen = trialled.filter((id) => before.get(id)!.state !== 'green');
  if (notGreen.length === 0) {
    report.green.push(...trialled);
    return { st, dropped, report };
  }

  // 3. One repair call with the non-green rules' files, this batch's helpers and the failures.
  const ownHelpers = [...st.files].filter(([p]) => isHelperPath(p) && !kept.has(p));
  const reply = await a.llm.call({
    label: `evidence-trial-repair:${a.tag}`,
    system: systemFor(input),
    user: evidenceTrialRepairUser(
      { ...a.ctx, contract: { specId: input.specId, entries: [...contract.values()] } },
      [...notGreen.map((id) => [`${id}.test.ts`, st.files.get(`${id}.test.ts`)!] as const), ...ownHelpers].map(([p, content]) => ({
        path: p,
        content,
      })),
      notGreen.map((id) => ({ ruleId: id, failure: before.get(id)!.failure })),
    ),
    schema: EvidenceOutputSchema,
  });
  const rep = accept(received(input, reply.data, a.problems, a.notAbout), new Set(a.rules.map((r) => r.id)), a.problems, input.evidenceDir);

  // 4. Merge: only non-green rules' files and this batch's helpers may change; weakened tests are refused.
  const cand: ChunkState = { files: new Map(st.files), entries: new Map(st.entries), contractIssues: rep.contractIssues, skipped: st.skipped };
  const byId = new Map(a.rules.map((r) => [r.id, r]));
  for (const id of notGreen) {
    const p = `${id}.test.ts`;
    const old = st.files.get(p)!;
    const fixed = rep.files.get(p);
    if (fixed === undefined || fixed === old) continue;
    const why = weakened(old, fixed, byId.get(id)!);
    if (why === null) cand.files.set(p, fixed);
    else a.problems.push({ ruleId: id, problem: `the trial repair of ${p} was refused (${why}); the earlier file was kept` });
  }
  const rewrites = new Set<string>();
  for (const [p, text] of rep.files) {
    if (!isHelperPath(p)) continue;
    if (!kept.has(p)) cand.files.set(p, text);
    else if (kept.get(p) !== text) rewrites.add(p);
  }
  for (const p of rewrites) {
    a.problems.push({ ruleId: null, problem: `helper "${p}" from an earlier batch was rewritten by the trial repair; the earlier copy was kept` });
  }
  for (const [k, e] of rep.entries) cand.entries.set(k, e);
  for (const h of first.refusedHelpers.keys()) cand.files.delete(h);

  // 5. Static checks again; rules failing them lose their file.
  const res = await check(input, specDir, live, cand, a.base, kept, rewrites, a.notAbout);
  for (const id of res.ruleFailures.keys()) cand.files.delete(`${id}.test.ts`);
  for (const h of res.badHelpers) cand.files.delete(h);

  // 6. Every trialled test runs again; the repair is undone when any rule green before it is not green after.
  const after = await runBatch(input, a.runner, trialled, cand.files, kept, a.problems);
  const lost = after.ok
    ? trialled.filter((id) => before.get(id)!.state === 'green' && (after.refused.has(id) || after.results.get(id)!.state !== 'green'))
    : [];
  let final = before;
  let chosen = st;
  let staticFails = new Map<string, string[]>();
  let refusedNow = new Map<string, RefusedWhy>();
  let refusedHelpersNow = new Map<string, RefusedWhy>();
  const undo = (why: string) =>
    a.problems.push({ ruleId: null, problem: `batch ${a.tag}: ${why}; the batch as it was before the trial repair was kept` });
  if (!after.ok) undo(`the run after the trial repair could not run (${after.message})`);
  else if (lost.length > 0) {
    undo(`a rule green before the trial repair is not green after it: ${lost.join(', ')}`);
  } else if ([...res.ruleFailures.keys()].some((id) => !trialled.includes(id))) {
    // A rule kept without a trial must not be lost to a helper the repair changed.
    undo('the trial repair broke the static checks of a rule that was not trialled');
  } else if (
    live.some((r) => {
      if (trialled.includes(r.id)) return false;
      const seen = new Map([...kept, ...cand.files]);
      return helperClosure(specDir, seen.get(`${r.id}.test.ts`) ?? '', seen).some((h) => after.refusedHelpers.has(h));
    })
  ) {
    undo('the trial repair made a helper that is refused at run time, reached by a rule that was not trialled');
  } else {
    final = after.results;
    chosen = cand;
    refusedNow = after.refused;
    refusedHelpersNow = after.refusedHelpers;
    staticFails = res.ruleFailures;
    for (const g of res.general) a.problems.push({ ruleId: null, problem: g });
  }

  // 7. Classify every trialled rule.
  const breaks = new Map((reply.data.codeBreaksRule ?? []).map((c) => [c.ruleId, c.reason]));
  const was = (p: string) => st.files.get(p) ?? kept.get(p);
  const now = (p: string) => chosen.files.get(p) ?? kept.get(p);
  dropRefusedHelpers(refusedHelpersNow, chosen.files);
  for (const id of trialled) {
    const p = `${id}.test.ts`;
    const refusedWhy = refusedNow.get(id);
    if (refusedWhy === undefined && report.droppedRefused.some((d) => d.ruleId === id)) continue;
    if (refusedWhy !== undefined) {
      dropRefused(id, refusedWhy, chosen.files);
      continue;
    }
    const out = final.get(id)!;
    const prev = before.get(id)!;
    if (out.state === 'green') {
      report.green.push(id);
      if (prev.state !== 'green') report.repaired.push({ ruleId: id, failure: prev.failure });
      continue;
    }
    const text = chosen.files.get(p);
    const unchanged =
      text !== undefined &&
      text === st.files.get(p) &&
      helperClosure(specDir, text, new Map([...kept, ...chosen.files])).every((h) => now(h) === was(h));
    const reason = breaks.get(id);
    if (reason !== undefined && prev.state === 'red' && unchanged) {
      report.flagged.push({ ruleId: id, reason, failure: out.failure });
      continue;
    }
    chosen.files.delete(p);
    dropped.push(id);
    const statics = staticFails.get(id);
    report.droppedRed.push({
      ruleId: id,
      failure: statics ? `${prev.failure}; the repaired file then failed the static checks: ${statics.join('; ')}` : out.failure,
    });
  }
  return { st: chosen, dropped, report };
}

type ChunkResult = {
  files: DraftFile[];
  entries: ContractEntry[];
  problems: EvidenceProblem[];
  skipped: { ruleId: string; reason: string }[];
  trial: TrialReport | null;
  notAboutRule: NotAboutRule[];
};

async function writeChunk(
  input: EvidenceInput,
  specDir: string,
  rules: Rule[],
  tag: string,
  base: Map<string, ContractEntry>,
  llm: LlmClient,
  kept: Map<string, string>,
): Promise<ChunkResult> {
  const assigned = new Set(rules.map((r) => r.id));
  const baseContract: Contract = { specId: input.specId, entries: [...base.values()] };
  const ctx: EvidencePromptContext = {
    specId: input.specId,
    specDir,
    wiring: input.wiring,
    guides: input.guides ?? [],
    rules,
    plans: input.plans,
    declarations: input.declarations,
    // Helpers from earlier chunks are shown in full so this chunk imports them instead of rewriting them.
    helpers: new Map([...input.helpers, ...kept]),
    contract: baseContract,
    linked: (input.linked ?? []).filter((l) => assigned.has(l.ruleId)),
    ...(input.suite ? { suite: input.suite } : {}),
    ...(input.testSetup ? { testSetup: input.testSetup } : {}),
    ...(input.survivors ? { survivors: input.survivors } : {}),
  };
  const problems: EvidenceProblem[] = [];
  const notAbout = new Map<string, NotAboutRule>();
  const first = await llm.call({
    label: `evidence:${tag}`,
    system: systemFor(input),
    user: evidenceUser(ctx),
    schema: EvidenceOutputSchema,
  });
  // An earlier chunk's helper is fixed (its tests import that copy): a different copy from this chunk
  // is removed at once, so a repair that simply imports the kept one is never failed by a stale copy.
  const rewrites = new Set<string>();
  const dropRewrites = (s: ChunkState): ChunkState => {
    for (const [p, text] of [...s.files]) {
      if (kept.has(p) && kept.get(p) !== text) {
        s.files.delete(p);
        rewrites.add(p);
      }
    }
    return s;
  };
  let st = dropRewrites(accept(received(input, first.data, problems, notAbout), assigned, problems, input.evidenceDir));
  let res = await check(input, specDir, rules, st, base, kept, rewrites, notAbout);

  if (res.ruleFailures.size > 0) {
    const merged = new Map(base);
    for (const [k, e] of st.entries) merged.set(k, e);
    const repair = await llm.call({
      label: `evidence-repair:${tag}`,
      system: systemFor(input),
      user: evidenceRepairUser(
        { ...ctx, contract: { specId: input.specId, entries: [...merged.values()] } },
        [...st.files].map(([p, content]) => ({ path: p, content })),
        failureList(res),
      ),
      schema: EvidenceOutputSchema,
    });
    const repaired = accept(received(input, repair.data, problems, notAbout), assigned, problems, input.evidenceDir);
    st = dropRewrites(mergeRepair(st, repaired, res, assigned));
    res = await check(input, specDir, rules, st, base, kept, rewrites, notAbout);
  }
  for (const p of rewrites) {
    problems.push({ ruleId: null, problem: `helper "${p}" was rewritten by a later batch; the earlier copy was kept` });
  }

  // Rules still failing are dropped, with every failure listed.
  const dropped = new Set(res.ruleFailures.keys());
  for (const [id, msgs] of res.ruleFailures) {
    st.files.delete(`${id}.test.ts`);
    for (const m of msgs) problems.push({ ruleId: id, problem: m });
  }
  for (const h of res.badHelpers) st.files.delete(h);
  for (const g of res.general) problems.push({ ruleId: null, problem: g });

  let trial: TrialReport | null = null;
  if (input.trial !== null) {
    const args = { input, runner: input.trial.runner, specDir, rules, tag, llm, ctx, base, kept, problems, notAbout };
    const out = await trialBatch(args, st);
    st = out.st;
    trial = out.report;
    for (const id of out.dropped) dropped.add(id);
    // Design 6.1 step 7: this batch's helpers no remaining test reaches go, so later batches never import them.
    const all = new Map([...kept, ...st.files]);
    const reached = new Set([...st.files].filter(([p]) => RULE_FILE.test(p)).flatMap(([, text]) => helperClosure(specDir, text, all)));
    for (const p of [...st.files.keys()]) if (isHelperPath(p) && !kept.has(p) && !reached.has(p)) st.files.delete(p);
  }

  const entries = [...st.entries.values()].filter(
    (e) => e.rules.length === 0 || !e.rules.every((id) => dropped.has(id)),
  );
  return {
    files: [...st.files].map(([p, content]) => ({ path: p, content })),
    entries,
    problems,
    skipped: [...st.skipped].map(([ruleId, reason]) => ({ ruleId, reason })),
    trial,
    notAboutRule: [...notAbout.values()],
  };
}

/**
 * Ask the model for evidence tests, check every returned file deterministically, give the model
 * one repair round, and return only what passed. The model never sees implementation bodies.
 */
export async function writeEvidence(input: EvidenceInput, llm: LlmClient): Promise<EvidenceDraft> {
  const specDir = [normalizeDir(input.evidenceDir), input.specId].filter(Boolean).join('/');
  const s = input.survivors;
  if (s && (input.rules.length !== 1 || input.rules[0]!.id !== s.ruleId)) {
    throw new Error(`survivors mode takes exactly one rule, ${s.ruleId}; got ${input.rules.map((r) => r.id).join(', ') || 'none'}`);
  }
  const skipped: EvidenceDraft['skipped'] = [];
  const problems: EvidenceProblem[] = [];
  const toWrite: Rule[] = [];
  for (const r of input.rules) {
    if (!RULE_ID_PATTERN.test(r.id)) throw new Error(`Invalid rule id "${r.id}"`);
    if (NO_EVIDENCE_KINDS.has(r.kind)) {
      skipped.push({
        ruleId: r.id,
        reason: `${r.kind} rules get no generated evidence (external contracts are handled separately)`,
      });
    } else toWrite.push(r);
  }

  const contract = new Map<string, ContractEntry>();
  for (const e of input.lockedContract?.entries ?? []) contract.set(entryKey(e), e);
  const files = new Map<string, string>();
  const trial = input.trial === null ? null : emptyTrialReport();
  const notAboutRule: NotAboutRule[] = [];

  const chunks: Rule[][] = [];
  for (let i = 0; i < toWrite.length; i += CHUNK_SIZE) chunks.push(toWrite.slice(i, i + CHUNK_SIZE));
  for (const [i, rules] of chunks.entries()) {
    const tag = chunks.length === 1 ? input.specId : `${input.specId}#${i + 1}`;
    const kept = new Map([...files].filter(([p]) => isHelperPath(p)));
    const res = await writeChunk(input, specDir, rules, tag, contract, llm, kept);
    for (const f of res.files) {
      const prev = files.get(f.path);
      if (prev !== undefined && prev !== f.content) {
        problems.push({ ruleId: null, problem: `helper "${f.path}" was written differently by two requests; the first was kept` });
        continue;
      }
      files.set(f.path, f.content);
    }
    for (const e of res.entries) {
      const prev = contract.get(entryKey(e));
      contract.set(entryKey(e), prev ? { ...e, rules: [...new Set([...prev.rules, ...e.rules])] } : e);
    }
    problems.push(...res.problems);
    skipped.push(...res.skipped);
    notAboutRule.push(...res.notAboutRule);
    if (trial !== null && res.trial !== null) {
      for (const k of Object.keys(trial) as (keyof TrialReport)[]) (trial[k] as unknown[]).push(...res.trial[k]);
    }
  }

  return {
    files: [...files].map(([p, content]) => ({ path: p, content })),
    contract: { specId: input.specId, entries: [...contract.values()] },
    problems,
    skipped,
    trial,
    notAboutRule,
  };
}
