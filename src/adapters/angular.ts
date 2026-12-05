import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Suite } from '../suites.js';
import { readTestTarget } from './angularWorkspace.js';
import { cleanupOnInterrupt } from './interrupt.js';
import { permissionExecArgv, scratchEnv, withNodeOptionsKept } from './permissions.js';
import { typecheck } from './typecheck.js';
import { AdapterError, MutationUnavailableError, type LanguageAdapter, type RunResult } from './types.js';
import { runtimeFiles } from './witnessSink.js';
import { fileKey, readMetaRecords, reportOutcomes, runVitest, sandboxLines, setupFileSource, snapshotSafeEnv, supportedVitestMajor, unhandledErrors, vitestMajor, withSigusr1Disabled, type SandboxSetting, type VitestJson } from './vitest.js';

export type RunNodeFn = (
  root: string,
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<{ code: number | null; stderr: string }>;

type Deps = { run?: RunNodeFn; ngEntry?: (root: string) => string };

const NL = '\n';
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

/**
 * The vitest config `ng test --runner-config` loads for an evidence run: the target's own runnerConfig (a repo-relative
 * path; `true` is refused when the config loads) when it has one, with the test processes put under Node's permission
 * model (`sandboxLines`). @angular/build:unit-test merges this file's `test` section (minus include, projects, watch,
 * reporters) into the single project it builds, and vitest reads `pool` and `execArgv` per project (checked live with
 * @angular/build 21.2 and vitest 5.0.5 on a real Angular app, 2026-11-24).
 */
export function ngRunnerConfig(runnerConfig: unknown, permission: SandboxSetting): string {
  const own = typeof runnerConfig === 'string' && runnerConfig.trim() !== '' ? runnerConfig.trim().split(String.fromCharCode(92)).join('/').replace(/^\.\//, '') : null;
  return [
    own ? `import base from ${JSON.stringify('./' + own)};` : 'const base = {};',
    'export default async (env) => {',
    "  const cfg = (await (typeof base === 'function' ? base(env) : base)) ?? {};",
    ...sandboxLines(permission),
    // test.projects is dropped by the builder (it builds its own single project), so only the top level is sandboxed.
    '  return { ...cfg, test: { ...cfg.test, ...sandbox, env: { ...baseEnv, ...sandboxEnv } } };',
    '};',
    '',
  ].join(NL);
}

const empty = (): RunResult => ({ outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() });

function defaultNgEntry(root: string): string {
  const entry = path.join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
  if (!existsSync(entry)) throw new AdapterError(`ng not found: install @angular/cli in ${root}`);
  return entry;
}

function merge(into: RunResult, from: RunResult): void {
  into.outcomes.push(...from.outcomes);
  into.runErrors.push(...from.runErrors);
  into.loadFailures.push(...from.loadFailures);
  for (const [id, set] of from.witnessed) into.witnessed.set(id, new Set([...(into.witnessed.get(id) ?? []), ...set]));
  for (const [id, byFile] of from.properties) {
    const cur = into.properties.get(id) ?? new Map<string, { numRuns: number; numSkips: number }>();
    for (const [f, v] of byFile) cur.set(f, v);
    into.properties.set(id, cur);
  }
  // Each run already deduplicated by (caller, why); keep that across the per-file reruns.
  const seen = new Set((into.witnessRefusals ?? []).map((r) => JSON.stringify([r.caller, r.why])));
  for (const r of from.witnessRefusals ?? []) {
    const key = JSON.stringify([r.caller, r.why]);
    if (seen.has(key)) continue;
    seen.add(key);
    (into.witnessRefusals ??= []).push(r);
  }
}

/** One `ng test` run over `files`: the result, or `noReport` (with the run's stderr) when the build produced no report. */
async function runOnce(
  run: RunNodeFn,
  ngEntry: (root: string) => string,
  root: string,
  files: string[],
  opts: Parameters<LanguageAdapter['runTests']>[2],
  suite: Suite,
): Promise<{ result: RunResult } | { noReport: string }> {
  const entry = ngEntry(root);
  let target;
  try {
    target = readTestTarget(root, suite.angular?.project ?? null, suite.angular?.target ?? 'test');
  } catch (e) {
    throw new AdapterError((e as Error).message);
  }
  const tmp = mkdtempSync(path.join(tmpdir(), 'lemmata-ng-'));
  // ng test joins --setup-files and --ts-config onto the workspace root, so both live in the repo root and are
  // named relatively (an absolute %TEMP% path on another drive does not resolve). The report may stay in tmp.
  const tag = randomBytes(6).toString('hex');
  const setupName = `.lemmata-setup-${tag}.mjs`;
  const setupPath = path.join(root, setupName);
  const tsconfigName = `.lemmata-ng-tsconfig-${tag}.json`;
  const tsconfigPath = path.join(root, tsconfigName);
  const runnerName = `.lemmata-ng-vitest-${tag}.config.mjs`;
  const runnerPath = path.join(root, runnerName);
  // What the test processes may write and get as os.tmpdir(): a sibling of tmp (which holds the report), never inside it.
  const scratch = mkdtempSync(path.join(tmpdir(), 'lemmata-ng-scratch-'));
  const removeTemp = (): void => {
    rmSync(setupPath, { force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(tsconfigPath, { force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(runnerPath, { force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(tmp, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  const release = cleanupOnInterrupt(removeTemp);
  try {
    const runKey = 'lemmata_' + randomBytes(12).toString('hex');
    const reportFile = path.join(tmp, 'report.json');
    writeFileSync(setupPath, setupFileSource(runKey, { sink: setupPath, evidence: files.map((f) => path.resolve(root, f)), runtime: runtimeFiles(root), fcIdentity: false, rawFrames: false, allowBuiltins: opts?.allowBuiltins ?? [], host: 'node' }));
    const abs = files.map((f) => path.resolve(root, f));
    const posixRel = (p: string): string => path.relative(root, path.resolve(root, p)).split(path.sep).join('/');
    // The angular compiler refuses evidence outside the compilation: extend the suite tsconfig with the files.
    // `files` adds to the inherited `include`; without a suite tsconfig ng test keeps its own.
    if (suite.tsconfig) {
      writeFileSync(tsconfigPath, JSON.stringify({ extends: './' + posixRel(suite.tsconfig), files: files.map(posixRel) }, null, 2) + NL);
    }
    // The test processes run under Node's permission model when this Node has it, through a generated runner config
    // in the root (named relatively, like the setup file) that wraps the target's own.
    const execArgv = permissionExecArgv({ root, scratch, permissions: opts?.permissions });
    if (execArgv !== null) {
      const major = supportedVitestMajor(vitestMajor(root), 'ng test runs');
      // projects: false: the builder drops test.projects and builds its own single project, so they are neither
      // rewritten nor refused here.
      writeFileSync(runnerPath, ngRunnerConfig(target.options.runnerConfig, { execArgv, vitestMajor: major, env: scratchEnv(scratch), projects: false }));
    }
    // `ng test <project>` runs the `test` target (the shape checked live); any other target is run by name.
    const targetName = suite.angular?.target ?? 'test';
    const args = [
      entry,
      ...(targetName === 'test' ? ['test', target.project] : ['run', `${target.project}:${targetName}`]),
      '--watch=false',
      ...(suite.tsconfig ? ['--ts-config', tsconfigName] : []),
      ...(execArgv !== null ? ['--runner-config', runnerName] : []),
      ...abs.flatMap((a) => ['--include', a]),
      ...target.setupFiles.flatMap((s) => ['--setup-files', s]),
      '--setup-files',
      setupName,
      '--reporters',
      'json',
      // The dot reporter is there only so unhandled errors get printed to stderr; --output-file applies to the first reporter.
      '--reporters',
      'dot',
      '--output-file',
      reportFile,
    ];
    // The run function spawns `node <entry> ...args`; the entry is the first argument, as for runVitest.
    const vr = await run(root, args[0]!, args.slice(1), withSigusr1Disabled(withNodeOptionsKept(snapshotSafeEnv({ ...(opts?.env ?? process.env), NO_COLOR: '1', FORCE_COLOR: '0' }))), opts?.timeoutMs);
    if (!existsSync(reportFile)) return { noReport: vr.stderr };
    let json: VitestJson;
    try {
      json = JSON.parse(readFileSync(reportFile, 'utf8')) as VitestJson;
    } catch (e) {
      throw new AdapterError(`ng test JSON report unreadable: ${(e as Error).message}`);
    }
    if (!Array.isArray(json.testResults)) throw new AdapterError('ng test JSON report has no testResults');
    const rel = (n: string): string => path.relative(root, n).split(path.sep).join('/');
    const requested = new Set(abs.map(fileKey));
    const extra = json.testResults.filter((tr) => !requested.has(fileKey(tr.name)));
    if (extra.length > 0) {
      throw new AdapterError(`ng test ran files outside the evidence set: ${extra.map((tr) => rel(tr.name)).join(', ')}`);
    }
    const seen = new Set(json.testResults.map((tr) => fileKey(tr.name)));
    const missing = files.filter((f) => !seen.has(fileKey(path.resolve(root, f))));
    if (missing.length > 0) throw new AdapterError(`ng test did not report results for: ${missing.join(', ')}`);
    const { broken, loadFailures, outcomes } = reportOutcomes(json, rel);
    const runFailed = vr.code !== 0 || json.success === false || (json.numFailedTestSuites ?? 0) > 0;
    const unexplained = json.testResults.some((tr) => tr.status === 'failed' && !broken.includes(tr));
    if (runFailed && (loadFailures.length === 0 || unexplained) && !outcomes.some((o) => o.status === 'fail')) {
      const detail = vr.stderr.replace(ANSI, '').trim().slice(0, 2000);
      throw new AdapterError(`ng test run failed (exit ${vr.code}) but no test failed${detail ? ':' + NL + detail : ''}`);
    }
    const relByKey = new Map(files.map((f) => [fileKey(path.resolve(root, f)), rel(path.resolve(root, f))]));
    const { witnessed, properties, refusals } = readMetaRecords(json, runKey, (f) => (f ? relByKey.get(fileKey(f)) : undefined), root);
    const runErrors = unhandledErrors(vr.stderr.replace(ANSI, ''), runFailed);
    return { result: { outcomes, witnessed, runErrors, loadFailures, properties, ...(refusals.length > 0 ? { witnessRefusals: refusals } : {}) } };
  } finally {
    try {
      removeTemp();
    } finally {
      release();
    }
  }
}

export function angularAdapter(suite: Suite, deps: Deps = {}): LanguageAdapter {
  const run: RunNodeFn = deps.run ?? runVitest;
  const ngEntry = deps.ngEntry ?? defaultNgEntry;
  const loadFailure = (file: string, stderr: string) => ({
    file,
    message: stderr.replace(ANSI, '').trim().slice(0, 500) || 'ng test produced no report',
  });
  return {
    name: 'angular',
    typecheck: (root, files, opts) => typecheck(root, files, { ...opts, tsconfig: suite.tsconfig }),
    runMutation: async () => {
      throw new MutationUnavailableError('web-suite', 'no mutation runner for ng test');
    },
    runTests: async (root, files, opts) => {
      if (files.length === 0) return empty();
      const first = await runOnce(run, ngEntry, root, files, opts, suite);
      if ('result' in first) return first.result;
      if (files.length === 1) return { ...empty(), loadFailures: [loadFailure(files[0]!, first.noReport)] };
      // The whole build failed: rerun each file alone so one broken file does not hide the others.
      const merged = empty();
      for (const f of files) {
        const one = await runOnce(run, ngEntry, root, [f], opts, suite);
        if ('result' in one) merge(merged, one.result);
        else merged.loadFailures.push(loadFailure(f, one.noReport));
      }
      return merged;
    },
  };
}
