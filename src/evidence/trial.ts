import { randomBytes } from 'node:crypto';
import { rmdirSync, rmSync } from 'node:fs';
import { cp, mkdir, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanupOnInterrupt, type InterruptProc } from '../adapters/interrupt.js';
import type { Config } from '../config.js';
import type { LanguageAdapter } from '../adapters/types.js';
import { trialEnv } from './trialEnv.js';
import { isEvidenceFilePath, type RefusedWhy, type TrialReport } from './writer.js';

/** Same shape as the adapter's runTests (opts: env and timeout) plus typecheck. */
export type TrialRunner = Pick<LanguageAdapter, 'runTests' | 'typecheck'>;

export type TrialResult =
  | {
      kind: 'ran';
      total: number;
      passed: number;
      /** draft paths (relative to the spec's evidence dir) with at least one passing test */
      passedFiles: string[];
      /** draft path (relative to the spec's evidence dir) and full test name */
      failing: { file: string; name: string; message: string; /** failed on an assertion, not another thrown error */ assertion: boolean }[];
      loadFailures: { file: string; message: string }[];
      runErrors: string[];
      /** imports the runtime import guard or witness calls the witness sink refused: the draft path (relative to the spec's evidence dir) of the importer or caller, null when no draft can be blamed */
      refused: { file: string | null; why: RefusedWhy }[];
      /** Vitest strips types, so a missing import is just undefined there and a test can pass vacuously. */
      typeErrors: { file: string; line: number; message: string }[];
      /** set when the trial dir could not be removed afterwards (it holds unreviewed tests) */
      leftover?: string;
    }
  | { kind: 'error'; message: string; leftover?: string };

type Remove = (p: string, o: { recursive: true; force: true; maxRetries: number; retryDelay: number }) => Promise<unknown>;

const exists = (p: string) => stat(p).then(() => true, () => false);

/**
 * Run-time refusals (import guard and witness sink) as draft paths: an importer or caller outside the trial dir, or none, cannot be blamed on one draft.
 * On Windows the trial dir is matched case-insensitively (paths are case-insensitive there).
 */
function refusedDrafts(refusals: { importer: string | null; why: RefusedWhy }[], relDir: string): { file: string | null; why: RefusedWhy }[] {
  const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const prefix = fold(`${relDir}/`);
  const out: { file: string | null; why: RefusedWhy }[] = [];
  for (const r of refusals) {
    const file = r.importer !== null && fold(r.importer).startsWith(prefix) ? r.importer.slice(relDir.length + 1) : null;
    if (!out.some((o) => o.file === file && o.why === r.why)) out.push({ file, why: r.why });
  }
  return out;
}

/**
 * Run draft evidence against the current code before anyone reviews it. The drafts go into a
 * temp dir beside the evidence dir, never inside it (same depth, so relative imports resolve the same),
 * next to a copy of the spec's existing helpers; everything created here is removed afterwards.
 * A draft that fails here is either a wrong test or code that breaks the rule: the reviewer decides.
 * This runs LLM-written code that nobody has reviewed yet, on this machine, with only basic system
 * environment variables (`trialEnv`). That is not isolation: the tests can read any file the user can.
 */
export async function trialRun(
  root: string,
  evidenceDir: string,
  specId: string,
  files: { path: string; content: string }[],
  runner: TrialRunner,
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; proc?: InterruptProc; remove?: Remove; verify?: Config['verify']; allowBuiltins?: string[]; permissions?: Config['evidence']['permissions'] },
): Promise<TrialResult | null> {
  // Only the shapes the writer may emit; nothing is written or run when any path is outside them.
  const bad = files.filter((f) => !isEvidenceFilePath(f.path));
  if (bad.length > 0) {
    return { kind: 'error', message: `bad draft path ${bad.map((f) => JSON.stringify(f.path)).join(', ')}` };
  }
  const tests = files.filter((f) => f.path.endsWith('.test.ts'));
  if (tests.length === 0) return null;
  const evParts = evidenceDir.split(/[\\/]/).filter((s) => s !== '' && s !== '.');
  const evRoot = path.join(root, ...evParts);
  // A sibling of the evidence dir, never inside it: an interrupted trial must not leave unreviewed tests
  // where verify and lock look. <parent>/<trial>/<specId>/ has the same depth as <evidenceDir>/<specId>/.
  const parent = evParts.slice(0, -1);
  const name = `lemmata-trial-${randomBytes(6).toString('hex')}`;
  const trialRoot = path.join(root, ...parent, name);
  const dir = path.join(trialRoot, specId);
  const relDir = [...parent, name, specId].join('/');
  let firstCreated: string | undefined;
  /** Directories this run created on the way to the trial dir (only while empty), nearest first. */
  const createdParents = (): string[] => {
    const out: string[] = [];
    if (firstCreated === undefined) return out;
    for (let d = path.dirname(trialRoot); d.length >= firstCreated.length; d = path.dirname(d)) {
      out.push(d);
      if (d === firstCreated) break;
    }
    return out;
  };
  // Ctrl+C or a kill mid-trial must not leave unreviewed tests in the repo (vitest's default include runs them).
  const release = cleanupOnInterrupt(() => {
    rmSync(trialRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const d of createdParents()) {
      try {
        rmdirSync(d);
      } catch {
        break;
      }
    }
  }, opts?.proc);
  let result: TrialResult;
  try {
    // On Windows mkdir returns the first created dir as a long path (\\?\C:\...); compare plain paths.
    const made = await mkdir(dir, { recursive: true });
    firstCreated = made === undefined ? undefined : path.resolve(made.replace(/^\\\\\?\\/, ''));
    const helpers = path.join(evRoot, specId, 'helpers');
    if (await exists(helpers)) await cp(helpers, path.join(dir, 'helpers'), { recursive: true });
    for (const f of files) {
      const abs = path.join(dir, ...f.path.split('/'));
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, f.content, 'utf8');
    }
    const testPaths = tests.map((f) => `${relDir}/${f.path}`);
    const local = (file: string) => (file.startsWith(`${relDir}/`) ? file.slice(relDir.length + 1) : file);
    // Type errors in the repository's own files are not the drafts' fault (verify reports those).
    // A type-checker crash is recorded, not fatal: the test results are still worth having.
    const typeRunErrors: string[] = [];
    const typeErrors = (
      await runner.typecheck(root, testPaths, ...(opts?.verify ? [{ tsconfig: opts.verify.tsconfig }] : [])).catch((e: unknown) => {
        typeRunErrors.push(`type-check could not run: ${e instanceof Error ? e.message : String(e)}`);
        return [];
      })
    )
      .filter((e) => e.file.startsWith(`${relDir}/`))
      .map((e) => ({ file: local(e.file), line: e.line, message: e.message }));
    const run = await runner.runTests(root, testPaths, {
      env: opts?.env ?? trialEnv(process.env),
      timeoutMs: opts?.timeoutMs ?? 600_000,
      evidenceDir,
      ...(opts?.verify ? { buildOutputs: opts.verify.buildOutputs } : {}),
      ...(opts?.verify ? { witness: opts.verify.witness, vitestConfig: opts.verify.vitestConfig } : {}),
      ...(opts?.allowBuiltins ? { allowBuiltins: opts.allowBuiltins } : {}),
      ...(opts?.permissions ? { permissions: opts.permissions } : {}),
    });
    const clean = (text: string) => text.split(relDir + '/').join('');
    result = {
      typeErrors,
      kind: 'ran',
      total: run.outcomes.length,
      passed: run.outcomes.filter((o) => o.status === 'pass').length,
      passedFiles: [...new Set(run.outcomes.filter((o) => o.status === 'pass').map((o) => local(o.file)))],
      failing: run.outcomes
        .filter((o) => o.status === 'fail')
        .map((o) => ({ file: local(o.file), name: o.name, message: clean(o.message ?? ''), assertion: o.assertion === true })),
      loadFailures: run.loadFailures.map((l) => ({ file: local(l.file), message: clean(l.message) })),
      runErrors: [...typeRunErrors, ...run.runErrors],
      refused: refusedDrafts(
        [...(run.guardRefusals ?? []), ...(run.witnessRefusals ?? []).map((w) => ({ importer: w.caller, why: w.why }))],
        relDir,
      ),
    };
  } catch (e) {
    result = { kind: 'error', message: e instanceof Error ? e.message : String(e) };
  }
  // Cleanup never throws: a paid batch must not be lost to a dir Windows holds a moment longer.
  try {
    try {
      await (opts?.remove ?? rm)(trialRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (e) {
      const rel = path.relative(root, trialRoot).split(path.sep).join('/');
      result.leftover = `could not remove the trial dir ${rel} (it holds unreviewed tests; delete it): ${e instanceof Error ? e.message : String(e)}`;
    }
    // Directories this run created on the way to the trial dir go too (only while empty).
    for (const d of createdParents()) {
      if (!(await rmdir(d).then(() => true, () => false))) break;
    }
  } finally {
    release();
  }
  return result;
}

/**
 * Leftovers of a trial that was killed too hard to clean up (SIGKILL, power loss): `lemmata-trial-*` dirs
 * beside each given evidence dir (every suite that can trial) and wrapper `.lemmata-vitest-*.config.mjs` and meta-mode
 * `.lemmata-setup-*.mjs` files in the root. Both hold or include unreviewed tests that vitest's default include would run.
 * Returns the paths it could not remove, each once.
 */
export async function removeStaleTrialFiles(root: string, evidenceDirs: string[]): Promise<string[]> {
  const parents = new Set(evidenceDirs.map((d) => path.join(root, ...d.split(/[\\/]/).filter((s) => s !== '' && s !== '.').slice(0, -1))));
  const stale: string[] = [];
  for (const parent of parents) {
    for (const e of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory() && /^lemmata-trial-[0-9a-f]+$/.test(e.name)) stale.push(path.join(parent, e.name));
    }
  }
  for (const e of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    // A Stryker run's wrapper (`.lemmata-vitest-lemmata-stryker-*`) is not ours: verify may be mutating right now, and
    // runStryker sweeps its own dead runs' leftovers.
    if (e.isFile() && /^\.lemmata-(vitest-(?!lemmata-stryker-).+\.config|setup-.+)\.mjs$/.test(e.name)) stale.push(path.join(root, e.name));
  }
  const left: string[] = [];
  for (const p of stale) {
    await rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => left.push(path.relative(root, p)));
  }
  return left;
}

/** `red`: a test failed on an assertion; `error`: a test failed on another thrown error (TypeError, an app error...). */
export type RuleState = 'green' | 'red' | 'error' | 'not-loaded' | 'type-error';

/**
 * Per-rule verdict for one batch. A rule is green when its `<id>.test.ts` has a passing test and no
 * type error, load failure or failing test; otherwise the first problem, in that order, is reported.
 * A failing file is `red` only when every failing test in it failed on an assertion, else `error`.
 * Outcomes are matched by file because a test name may cite several rules.
 */
export function ruleResults(
  t: TrialResult & { kind: 'ran' },
  ruleIds: string[],
): Map<string, { state: RuleState; failure: string }> {
  const out = new Map<string, { state: RuleState; failure: string }>();
  for (const id of ruleIds) {
    const file = `${id}.test.ts`;
    const typeErrs = t.typeErrors.filter((e) => e.file === file);
    const load = t.loadFailures.find((l) => l.file === file);
    const fails = t.failing.filter((f) => f.file === file);
    if (typeErrs.length > 0) {
      out.set(id, {
        state: 'type-error',
        failure: `${file} has type errors: ${typeErrs.map((e) => `line ${e.line}: ${e.message}`).join('; ')}`,
      });
    } else if (load) {
      out.set(id, { state: 'not-loaded', failure: `${file} did not load: ${load.message}` });
    } else if (fails.length > 0) {
      const f = fails[0]!;
      // Only an assertion failure can mean the code breaks the rule; any other throw is the test's own problem.
      const state = fails.every((x) => x.assertion) ? 'red' : 'error';
      out.set(id, { state, failure: `${file}: test "${f.name}" failed${f.message ? `: ${f.message}` : ''}` });
    } else if (t.passedFiles.includes(file)) {
      out.set(id, { state: 'green', failure: '' });
    } else {
      out.set(id, { state: 'not-loaded', failure: `${file} has no passing test` });
    }
  }
  return out;
}

const flat = (s: string): string => s.split(/\s+/).filter((w) => w !== '').join(' ');

/** True when at least one batch ran its tests at HEAD (every rule a run decided is green, flagged or dropped). */
export const trialDidRun = (t: TrialReport): boolean => t.green.length + t.flagged.length + t.droppedRed.length + t.droppedRefused.length > 0;

/**
 * One line for the command summary: rules green of those trialled, kept as possible code bugs, dropped as red.
 * survivors mode counts `batches` (one entry per writer call of a rule), not rules.
 */
export function trialSummary(t: TrialReport, unit: 'rules' | 'batches' = 'rules'): string {
  const trialled = t.green.length + t.flagged.length + t.droppedRed.length + t.droppedRefused.length;
  const refused = t.droppedRefused.length > 0 ? `, ${t.droppedRefused.length} dropped as refused at run time` : '';
  const failed =
    t.couldNotRun.length > 0 ? `, could not run: ${t.couldNotRun.map((c) => `${c.batch}: ${flat(c.message)}`).join('; ')}` : '';
  return `trial at HEAD: ${t.green.length}/${trialled} ${unit} green, ${t.flagged.length} kept as possible code bugs, ${t.droppedRed.length} dropped as red${refused}${failed}`;
}

/** Witness-sink refusal reasons as a sentence for the review file (import-guard reasons are shown as they are). */
const WITNESS_WHY_TEXT: Readonly<Record<string, string>> = {
  caller: 'witness was called from a module other than the running evidence test',
  'outside-test': 'witness was called while no test of the file was running',
  tampered: "the witness check's built-ins, sink or test state were tampered with",
  'sink-replaced': 'the witness sink was replaced or could not be set up for the file',
};
const refusedText = (why: string): string => (Object.hasOwn(WITNESS_WHY_TEXT, why) ? `${WITNESS_WHY_TEXT[why]} (${why})` : why);

/** Review sections for the evidence-review file; empty sections are left out. */
export function trialSections(t: TrialReport): string[] {
  const out: string[] = [];
  const section = (title: string, intro: string, lines: string[]) => {
    if (lines.length > 0) out.push(`## ${title}`, '', intro, '', ...lines, '');
  };
  section(
    'Possible code bugs',
    'These tests fail at HEAD and were kept unchanged because the writer says the code breaks the rule. Check each one: it is either a code bug or a wrong test.',
    t.flagged.map((f) => `- ${f.ruleId}: ${flat(f.reason)} (failure: ${flat(f.failure)})`),
  );
  section(
    'Repaired at HEAD: check the assertion still says what the rule says',
    'These tests failed at HEAD and were rewritten once to pass. A repair can bend a test to agree with the code, so read each assertion again.',
    t.repaired.map((r) => `- ${r.ruleId}: was failing with ${flat(r.failure)}`),
  );
  section(
    'Dropped: red at HEAD after repair',
    'These tests were still not green after one repair and are not in the drafts.',
    t.droppedRed.map((d) => `- ${d.ruleId}: ${flat(d.failure)}`),
  );
  section(
    'Dropped: refused at run time',
    'These drafts imported something the runtime import guard refuses, or called witness in a way the witness sink refuses, and were dropped without a repair. The reason is shown, not the path.',
    t.droppedRefused.map((d) => `- ${d.ruleId}: ${refusedText(d.why)}`),
  );
  section(
    'Not trialled: interface not built yet',
    'These tests reach an interface that does not exist at HEAD, so they were kept without running.',
    t.notTrialled.map((n) => `- ${n.ruleId}: ${flat(n.reason)}`),
  );
  section(
    'Trial could not run',
    'These batches were kept as the static checks left them, without a run at HEAD.',
    t.couldNotRun.map((c) => `- ${c.batch}: ${flat(c.message)}`),
  );
  return out;
}
