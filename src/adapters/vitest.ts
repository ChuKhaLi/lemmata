import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { effectiveAllowedBuiltins } from '../evidence/builtins.js';
import { fastCheckPins, type FastCheckPin } from './fastCheckPins.js';
import { extractRuleIds } from '../evidence/ruleIds.js';
import { guardModuleUrl, guardSettings, importLogModuleUrl } from './guardSettings.js';
import { cleanupOnInterrupt } from './interrupt.js';
import { CONFIG_FILES } from './vitestConfigFiles.js';
import { keepNodeOptions, keepRepoExecArgv, permissionExecArgv, runningNodeFlags, scratchEnv, sigusr1Supported, withNodeOptionsKept, type NodeFlags } from './permissions.js';
import { forwardSignals, killTree, runStryker, STRYKER_KILL_GRACE_MS } from './stryker.js';
import { typecheck } from './typecheck.js';
import { AdapterError, type LanguageAdapter, type RunResult, type TestOutcome, type WitnessRefusal } from './types.js';
import type { GuardRefusal, GuardSettings } from '../runtime/guard.js';
import { JUDGE_SOURCE, NORM_SOURCE, pathSpellings, runtimeFiles, type WitnessRecordWithCaller, type WitnessWhy } from './witnessSink.js';

export type VitestJson = {
  success?: boolean;
  numFailedTestSuites?: number;
  testResults?: {
    name: string;
    assertionResults?: { fullName?: string; title?: string; status: string; failureMessages?: string[]; meta?: Record<string, unknown> }[];
    status?: string;
    message?: string;
  }[];
};

const NL = '\n';

type Tally = Pick<RunResult, 'witnessed' | 'properties'>;

function addWitness(t: Tally, id: string, caller: string): void {
  t.witnessed.set(id, (t.witnessed.get(id) ?? new Set()).add(caller));
}

function addProperty(t: Tally, id: string, caller: string, runs: number, skips: number): void {
  const byFile = t.properties.get(id) ?? new Map<string, { numRuns: number; numSkips: number }>();
  const cur = byFile.get(caller) ?? { numRuns: 0, numSkips: 0 };
  // A record is data a test could shape: a negative, fractional or infinite count must not move the totals.
  const count = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  cur.numRuns += count(runs);
  cur.numSkips += count(skips);
  byFile.set(caller, cur);
  t.properties.set(id, byFile);
}

const WHYS: ReadonlySet<string> = new Set<WitnessWhy>(['caller', 'tampered', 'outside-test', 'sink-replaced']);

function realOr(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

const escapes = (rel: string): boolean => rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);

/**
 * Absolute `p` relative to absolute `root` as posix when it lies under it, else null. With `within` (a package-root
 * suite's repo root, containing `root`), a path outside `root` but under `within` keeps its `..` segments.
 */
function relativeWithin(root: string, p: string, within?: string): string | null {
  const rel = path.relative(root, p);
  if (rel === '' || path.isAbsolute(rel)) return null;
  if (escapes(rel)) {
    const w = within === undefined ? '..' : path.relative(within, p);
    if (w === '' || escapes(w)) return null;
  }
  return rel.split(path.sep).join('/');
}

/**
 * `p` relative to `root` as posix when it lies under it (symlinks resolved on both sides), else null. With `within`,
 * also when it lies under `within` (see relativeWithin).
 */
export function repoRelative(root: string, p: string, within?: string): string | null {
  return relativeWithin(realOr(path.resolve(root)), realOr(path.resolve(p)), within === undefined ? undefined : realOr(path.resolve(within)));
}

/**
 * Witness records and refusals from `assertionResults[].meta[runKey]`, set by the generated setup file (last retry
 * attempt only) as `{ records, refusals }` (WitnessMeta), in both witness modes.
 *
 * Records count from passed results only, each credited to `callerRel(record.caller)` (a requested evidence file).
 * The sink only accepts a call from the running test's own file, so a record whose caller is not its result's file
 * cannot happen without tampering: it throws. Fails closed when a passed test carries no value with a `records` array,
 * e.g. a reporter stripped the meta.
 *
 * Refusals are read from every result (any status: a refused test fails), the caller made repo-relative (`null`
 * outside `root` or when the sink could not name one; with `guardRoot`, a caller under it keeps its `..` path),
 * deduplicated by (caller, why); `file` is the first result that carried it.
 */
export function readMetaRecords(
  json: VitestJson,
  runKey: string,
  callerRel: (file: string) => string | undefined,
  root: string,
  guardRoot?: string,
): Tally & { refusals: WitnessRefusal[] } {
  const t: Tally & { refusals: WitnessRefusal[] } = { witnessed: new Map(), properties: new Map(), refusals: [] };
  const seenRefusals = new Set<string>();
  let missing = 0;
  for (const tr of json.testResults ?? []) {
    const own = callerRel(tr.name);
    const ownKey = fileKey(tr.name);
    const file = own ?? repoRelative(root, tr.name) ?? tr.name;
    for (const a of tr.assertionResults ?? []) {
      const value = a.meta?.[runKey];
      const meta = value !== null && typeof value === 'object' ? (value as { records?: unknown; refusals?: unknown }) : undefined;
      if (meta && Array.isArray(meta.refusals)) {
        for (const f of meta.refusals as { why?: unknown; caller?: unknown }[]) {
          if (f === null || typeof f !== 'object') continue;
          // The stored value is the setup file's own frozen object; an unknown reason can only be tampering.
          const why = (typeof f.why === 'string' && WHYS.has(f.why) ? f.why : 'tampered') as WitnessWhy;
          const caller = typeof f.caller === 'string' && f.caller !== '' ? repoRelative(root, f.caller, guardRoot) : null;
          const key = JSON.stringify([caller, why]);
          if (seenRefusals.has(key)) continue;
          seenRefusals.add(key);
          t.refusals.push({ caller, why, file });
        }
      }
      // Only passed results count. A failed one may have died before our afterEach ran (a throwing user hook) or
      // been failed by it (a refusal, or the meta lock refused a tampered test): zero records, no throw.
      if (a.status !== 'passed') continue;
      const recs = meta?.records;
      if (!Array.isArray(recs)) {
        missing++;
        continue;
      }
      for (const r of recs as WitnessRecordWithCaller[]) {
        if (r === null || typeof r !== 'object') continue;
        if (typeof r.caller !== 'string' || r.caller === '' || fileKey(r.caller) !== ownKey) {
          const from = typeof r.caller === 'string' && r.caller !== '' ? (repoRelative(root, r.caller) ?? r.caller) : '<no caller>';
          throw new AdapterError(`witness record from ${from} in the results of ${file}`);
        }
        const caller = callerRel(r.caller);
        if (!caller || typeof r.ruleId !== 'string' || r.ruleId === '') continue;
        if (r.kind === 'witness') addWitness(t, r.ruleId, caller);
        else if (r.kind === 'prop') addProperty(t, r.ruleId, caller, Number(r.numRuns) || 0, Number(r.numSkips) || 0);
      }
    }
  }
  if (missing > 0) {
    throw new AdapterError(
      `vitest JSON report carries no lemmata meta for ${missing} test(s) that ran; is the JSON reporter's filterMeta set?`,
    );
  }
  return t;
}

function mapStatus(s: string): TestOutcome['status'] {
  if (s === 'passed') return 'pass';
  if (s === 'failed') return 'fail';
  return 'skip';
}

/**
 * The vitest major an evidence run can put under the permission model: one whose execArgv shape lemmata knows and
 * tests (2 and 3: `test.poolOptions.forks.execArgv`; 4 and later: `test.execArgv`). Anything else (unreadable, 0.x,
 * 1.x) throws an AdapterError naming the version: evidence runs need vitest >= 2. Shared by file mode and ng test.
 */
export function supportedVitestMajor(major: number | null, what = 'evidence runs'): number {
  if (major === null || major < 2) {
    throw new AdapterError(
      `vitest ${major === null ? 'version unreadable' : major + '.x'} in this repo: ${what} under the permission model need vitest >= 2 (lemmata knows its execArgv shape only from 2 on)`,
    );
  }
  return major;
}

/** The vitest major version installed at `root` (null when it cannot be read). */
export function vitestMajor(root: string): number | null {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkg = JSON.parse(readFileSync(req.resolve('vitest/package.json'), 'utf8')) as { version?: unknown };
    const m = typeof pkg.version === 'string' ? /^(\d+)\./.exec(pkg.version) : null;
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export function resolveEntry(root: string): string {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkgPath = req.resolve('vitest/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin?: string | Record<string, string> };
    const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.vitest;
    if (!rel) throw new Error('vitest package.json has no bin');
    const entry = path.resolve(path.dirname(pkgPath), rel);
    if (!existsSync(entry)) throw new Error(`missing ${entry}`);
    return entry;
  } catch (e) {
    throw new AdapterError(
      `vitest not found in ${root} (${(e as Error).message}); install it in the target repo (e.g. pnpm add -D vitest)`,
    );
  }
}

type VitestRun = { code: number | null; stderr: string };

/**
 * Run vitest as `runStryker` runs Stryker: on POSIX the child is detached into its own process group so
 * a timeout kills the whole tree (workers run unreviewed code), and Ctrl+C is forwarded to that group.
 * After a timeout the run settles on exit/close, or after the grace period if neither fires, so callers
 * clean up only once the tree is gone.
 */
export function runVitest(
  root: string,
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
  deps: { killTree?: (c: ChildProcess) => void; killGraceMs?: number } = {},
): Promise<VitestRun> {
  const kill = deps.killTree ?? ((c: ChildProcess) => killTree(c));
  const grace = deps.killGraceMs ?? STRYKER_KILL_GRACE_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: root,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Removed in settle, which every outcome (close, spawn error, timeout) goes through.
    const unforward = forwardSignals(child, { killTree: kill });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.stdout.on('data', () => {});
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      unforward();
      clearTimeout(timer);
      clearTimeout(graceTimer);
      fn();
    };
    const timeoutError = () => new AdapterError(`vitest timed out after ${timeoutMs} ms`);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        kill(child);
        // Settle on exit/close, or after the grace period if neither ever fires.
        graceTimer = setTimeout(() => settle(() => reject(timeoutError())), grace);
      }, timeoutMs);
    }
    child.on('error', (e) => settle(() => reject(new AdapterError(`failed to start vitest: ${e.message}`))));
    child.on('exit', () => {
      if (timedOut) settle(() => reject(timeoutError()));
    });
    child.on('close', (code) => {
      if (timedOut) settle(() => reject(timeoutError()));
      else settle(() => resolve({ code, stderr }));
    });
  });
}

/** The vitest config file the wrapper loads from the root when none is configured, or null. */
export function detectVitestConfig(root: string): string | null {
  return CONFIG_FILES.find((f) => existsSync(path.join(root, f))) ?? null;
}

/**
 * Evidence runs never write snapshots: with CI set and no UPDATE_SNAPSHOT, Vitest's snapshot mode is
 * 'none', so an empty or missing snapshot fails instead of being recorded and passing. CI is set only
 * for Vitest itself: `testEnvCi` gives the test workers (the code under test) the caller's own value.
 */
export function snapshotSafeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, CI: 'true' };
  delete out.UPDATE_SNAPSHOT;
  return out;
}

/** The line verify prints once when evidence ran on a Node without `--disable-sigusr1`. */
export const sigusr1Line = (version: string = process.version): string =>
  `inspector signal not disabled (Node ${version}; needs >= 22.14)`;

/**
 * The evidence child's env with `--disable-sigusr1` appended to NODE_OPTIONS (any existing value kept) when this
 * Node has the flag (`process.allowedNodeEnvironmentFlags`); unchanged otherwise. Applied to the vitest and ng test
 * children, never to Stryker.
 */
export function withSigusr1Disabled(env: NodeJS.ProcessEnv, flags: NodeFlags = runningNodeFlags): NodeJS.ProcessEnv {
  if (!sigusr1Supported(flags)) return env;
  const prior = env.NODE_OPTIONS?.trim() ?? '';
  return { ...env, NODE_OPTIONS: prior === '' ? '--disable-sigusr1' : `${prior} --disable-sigusr1` };
}

/** `test.env` entry restoring the caller's CI inside test workers ('' when it was unset: falsy everywhere). */
export const testEnvCi = (): string => JSON.stringify({ CI: process.env.CI ?? '' });

/**
 * A config that loads the repo's own vitest config (setupFiles, aliases, plugins still apply) but
 * replaces its include, so evidence runs even when the repo's include does not match it (e.g. a
 * .test.tsx under `include: ['**\/*.test.ts']`). The include is exactly the evidence files (glob
 * characters escaped), relative to the root; any other file that still runs is rejected after the run.
 */
/** Lowest per-test and hook timeout for evidence runs (a real repo's story tests take up to ~56 s alone, 60 s limit). */
const EVIDENCE_TIMEOUT_FLOOR_MS = 180_000;

/** What a generated config needs to run the test processes under Node's permission model. */
export type SandboxSetting = {
  /** our flags (permissionExecArgv) */
  execArgv: string[];
  vitestMajor: number;
  /** env for the test processes: TMPDIR / TEMP / TMP pointing at the run's scratch dir (scratchEnv) */
  env?: Record<string, string>;
  /** absolute file the config writes a line to for each project config it could not sandbox (null/absent: none) */
  notesFile?: string | null;
  /** false: leave test.projects / test.workspace alone (ng test: the builder drops them and builds its own project) */
  projects?: boolean;
};

/**
 * Lines of a generated config (inside its default export, after `cfg` holds the repo's resolved config) that define
 * `sandbox` (test keys) and `sandboxEnv` (test env entries). With `permission`: `pool: 'forks'` (forced: the flags only
 * reach child processes) and the execArgv, the repo's own first (keepRepoExecArgv: nothing that touches the permission
 * model) and ours last (vitest 4+ reads `test.execArgv`, older versions `test.poolOptions.forks.execArgv`); the same
 * for every inline project config in `test.projects` / `test.workspace`; an entry that is no inline config (a glob, a
 * path, a function) cannot be rewritten: it is named in `notesFile`, and the host reports it. Both empty without
 * `permission`.
 */
export function sandboxLines(permission: SandboxSetting | null | undefined): string[] {
  if (!permission) return ['  const sandbox = {};', '  const sandboxEnv = {};', '  const baseEnv = cfg.test?.env;'];
  const ours = JSON.stringify(permission.execArgv);
  // poolMatchGlobs (vitest 2/3) routes files to other pools, threads and vm pools included, which run in the main process
  // without the flags: emptied everywhere (vitest 4+ ignores the key). Coverage runs in the main process: off.
  const common = `pool: 'forks', poolMatchGlobs: [], coverage: { ...t?.coverage, enabled: false }`;
  const of =
    permission.vitestMajor >= 4
      ? `(t) => ({ ${common}, execArgv: [...keep(t?.execArgv), ...ours] })`
      : `(t) => ({ ${common}, poolOptions: { ...t?.poolOptions, forks: { ...t?.poolOptions?.forks, execArgv: [...keep(t?.poolOptions?.forks?.execArgv), ...ours] } } })`;
  const projects = permission.projects !== false;
  return [
    `  ${keepRepoExecArgv.toString()}`,
    `  ${keepNodeOptions.toString()}`,
    '  const keep = keepRepoExecArgv;',
    `  const ours = ${ours};`,
    // NODE_OPTIONS in a test env reaches the forks too. Every key whose upper-cased name is NODE_OPTIONS is dropped from
    // the env (vitest upper-cases env keys on Windows), and NODE_OPTIONS is set last to their kept tokens.
    '  const isNodeOptions = (k) => typeof k === "string" && k.toUpperCase() === "NODE_OPTIONS";',
    '  const stripEnv = (e) => { if (e === null || typeof e !== "object") return e; const o = {}; for (const k of Object.keys(e)) if (!isNodeOptions(k)) o[k] = e[k]; return o; };',
    `  const envOf = (e) => { const keys = e !== null && typeof e === "object" ? Object.keys(e).filter(isNodeOptions) : []; const kept = keys.map((k) => keepNodeOptions(e[k])).filter((v) => v !== "").join(" "); return { ...${JSON.stringify(permission.env ?? {})}, ...(keys.length > 0 ? { NODE_OPTIONS: kept } : {}) }; };`,
    '  const baseEnv = stripEnv(cfg.test?.env);',
    '  const sandboxEnv = envOf(cfg.test?.env);',
    `  const sandboxOf = ${of};`,
    '  const notes = [];',
    '  const inline = (p) => p !== null && typeof p === "object" && !Array.isArray(p);',
    '  const fixProjects = (list, key) => {',
    '    if (!Array.isArray(list)) { notes.push("test." + key + " is not a list"); return list; }',
    '    return list.map((p, i) => {',
    '      if (inline(p)) return { ...p, test: { ...p.test, ...sandboxOf(p.test), env: { ...stripEnv(p.test?.env), ...envOf(p.test?.env) } } };',
    '      notes.push("test." + key + "[" + i + "] (" + (typeof p === "string" ? JSON.stringify(p) : typeof p) + ") is not an inline project config");',
    '      return p;',
    '    });',
    '  };',
    '  const sandbox = {',
    '    ...sandboxOf(cfg.test),',
    ...(projects
      ? [
          '    ...(cfg.test?.projects !== undefined ? { projects: fixProjects(cfg.test.projects, "projects") } : {}),',
          '    ...(cfg.test?.workspace !== undefined ? { workspace: fixProjects(cfg.test.workspace, "workspace") } : {}),',
        ]
      : []),
    '  };',
    ...(permission.notesFile ? [`  if (notes.length > 0) lemmataWriteNotes(${JSON.stringify(permission.notesFile)}, notes.join("\\n") + "\\n");`] : []),
    // Fail closed: a project config that cannot be sandboxed must not run at all (the host names it from the notes).
    `  if (notes.length > 0) throw new Error("lemmata: ${UNSANDBOXED} " + notes.join("; "));`,
  ];
}

/** The import a generated config needs for sandboxLines (none without a notes file). */
export const sandboxImports = (permission: SandboxSetting | null | undefined): string[] =>
  permission?.notesFile ? ["import { writeFileSync as lemmataWriteNotes } from 'node:fs';"] : [];

export function wrapperConfig(
  root: string,
  files: string[],
  opts: {
    userConfig?: string | null;
    setupFile?: string | null;
    guard?: GuardSettings | null;
    /** Run the test processes under Node's permission model (file mode); null/absent = untouched. */
    permission?: SandboxSetting | null;
    /**
     * false: no `test.dir` pinned to `root` (Stryker runs the config from a sandbox copy of the repo, where an absolute
     * dir would point test discovery back at the unmutated original).
     */
    pinDir?: boolean;
    /** Absolute file that gets a line for every import the run resolves (see src/runtime/importLog.ts). */
    importLog?: string;
  } = {},
): string {
  const user = opts.userConfig ?? CONFIG_FILES.find((f) => existsSync(path.join(root, f)));
  const setup = opts.setupFile;
  const dir = opts.pinDir === false ? '' : `dir: ${JSON.stringify(root.split(path.sep).join('/'))}, `;
  const include = files.map((f) =>
    path.relative(root, path.resolve(root, f)).split(path.sep).join('/').replace(/[*?|(){}[\]!+@]/g, '\\$&'),
  );
  // The guard plugin goes first, ahead of the repo's own plugins.
  const first = [...(opts.guard ? [`lemmataGuard(${JSON.stringify(opts.guard)})`] : []), ...(opts.importLog ? [`lemmataImportLog(${JSON.stringify(opts.importLog)})`] : [])];
  const plugins = first.length > 0 ? `plugins: [${first.join(', ')}, ...(cfg.plugins ?? [])], ` : '';
  return [
    ...(opts.guard ? [`import { lemmataGuard } from ${JSON.stringify(guardModuleUrl())};`] : []),
    ...(opts.importLog ? [`import { lemmataImportLog } from ${JSON.stringify(importLogModuleUrl())};`] : []),
    ...sandboxImports(opts.permission),
    user ? `import base from ${JSON.stringify('./' + user)};` : 'const base = {};',
    'export default async (env) => {',
    "  const cfg = (await (typeof base === 'function' ? base(env) : base)) ?? {};",
    // update: false (with CI=true in the env) means a missing snapshot fails instead of being written.
    // A timeout is not a rule failure: evidence runs share the machine (invert runs every spec's evidence,
    // the confirm reruns), so slow tests got past the repo's limit and read as red. Floor it at 180 s.
    `  const floor = (ms) => Math.max(typeof ms === 'number' ? ms : 5000, ${EVIDENCE_TIMEOUT_FLOOR_MS});`,
    ...sandboxLines(opts.permission),
    ...(setup
      ? [
          // Our setup file (both witness modes) runs last; hooks run as a stack so its afterEach runs after the test's own;
          // the repo's reporters are dropped so a repo filterMeta cannot strip the records from the report.
          '  const own = cfg.test?.setupFiles;',
          // Absolute POSIX: a repo `test.root` would resolve a relative setup file somewhere else.
          `  const setupFiles = [...(typeof own === 'string' ? [own] : Array.isArray(own) ? own : []), ${JSON.stringify(path.resolve(root, setup).split(path.sep).join('/'))}];`,
          '  const { reporters: _reporters, ...testCfg } = cfg.test ?? {};',
          // The Workers pool's console interception races worker teardown (EnvironmentTeardownError) when the app logs.
          `  return { ...cfg, ${plugins}test: { ...testCfg, disableConsoleIntercept: true, ${dir}include: ${JSON.stringify(include)}, update: false, testTimeout: floor(cfg.test?.testTimeout), hookTimeout: floor(cfg.test?.hookTimeout), env: { ...baseEnv, ...${testEnvCi()}, ...sandboxEnv }, snapshotOptions: { ...cfg.test?.snapshotOptions, updateSnapshot: 'none' }, setupFiles, sequence: { ...cfg.test?.sequence, hooks: 'stack' }, ...sandbox } };`,
        ]
      : [
          `  return { ...cfg, ${plugins}test: { ...cfg.test, ${dir}include: ${JSON.stringify(include)}, update: false, testTimeout: floor(cfg.test?.testTimeout), hookTimeout: floor(cfg.test?.hookTimeout), env: { ...baseEnv, ...${testEnvCi()}, ...sandboxEnv }, snapshotOptions: { ...cfg.test?.snapshotOptions, updateSnapshot: 'none' }, ...sandbox } };`,
        ]),
    '};',
    '',
  ].join(NL);
}

/** Stack depth the sink asks for on each call (enough for sink, runtime and caller frames with room to spare). */
const SINK_STACK_LIMIT = 20;

/**
 * The setup file of every evidence run (plain ESM; both witness modes and `ng test`): installs the witness sink the
 * runtime calls, judges every call by its stack, collects accepted records and refusals per test, and stores a frozen
 * `{ records: WitnessRecordWithCaller[], refusals: { why, caller }[] }` in the test's `task.meta` under `runKey` for
 * every test that reached its afterEach (refused tests too; empty lists too).
 *
 * The sink (design 5.2-5.8). At load, before any test file, the file captures `Error`, the own descriptors of
 * `Error.prepareStackTrace` and `Error.stackTraceLimit`, the string/regexp built-ins the frame check uses (uncurried
 * into the helper object `h` of `NORM_SOURCE` / `JUDGE_SOURCE`) and the V8 call-site methods (`isEval`,
 * `getFunctionName`, `getMethodName`, `getTypeName`, read once from a call site made with a temporary
 * `prepareStackTrace`). On each call the sink checks that every watched built-in still has its captured descriptor
 * (`Error.prepareStackTrace` and `globalThis.Error` by identity; `stackTraceLimit` only has to stay a data property,
 * since lowering it is harmless: the sink sets its own limit), else refuses `tampered`. It then sets
 * `stackTraceLimit` to SINK_STACK_LIMIT, creates two errors with the captured `Error` in the same function at the
 * same depth, restores the limit, reads the first one's `.stack` (the host's formatter: the source of paths) and the
 * second one's with its own `prepareStackTrace = (e, cs) => cs` (restored right after: structured call sites).
 * `judge` (Task 1) requires sink frames, then lemmata's runtime file, then the running test's own file
 * (`task.file.filepath` of the sealed task), which must be a requested evidence file. The call sites must match the
 * text frames in number, and no call site up to the caller frame may be an `eval` or carry a function, method or type
 * name with a line break or parenthesis: a function `name` can inject fake frame lines into the text, and an eval
 * with `//# sourceURL=` can print any path. With `opts.rawFrames` (hosts that do not bundle: vitest Node, file and
 * meta mode, and the Workers pool, where vite-node / the pool compile each module under its real fsPath, live on a
 * real repo 2026-11-23) the call sites' own `getFileName()` must also show sink frames, then runtime frames,
 * then the running test file: the text comes from `Error.prepareStackTrace`, which under vitest is the runner's
 * source-map formatter reading mutable state test code can reach (`__vitest_worker__.moduleCache[...].map`), so a
 * reached module could rewrite its own map and print its frames as the evidence file. Under `ng test` (rawFrames
 * false: call sites name bundle chunks) only the text is checked; the static scan refuses `__vitest_worker__` /
 * `__vitest_browser__` in reached modules there and everywhere. Known limit: code compiled with `vm.runInThisContext(code, { filename })` (or through the
 * inspector with a chosen URL) is indistinguishable; the static scan allows reached modules only an allowlist of Node
 * builtins (never `vm`, `inspector`, `module`, `worker_threads`), refuses `process._debugProcess`, and refuses source-map comments (under
 * ng test an input source map can print a reached module's frames under the evidence file's path, live 2026-11-23);
 * the evidence children run with `--disable-sigusr1` where Node has it, so SIGUSR1 cannot open the inspector. In Node
 * hosts this file also disables the process loader members at load (binding, _linkedBinding, _debugProcess, _debugEnd
 * throw; mainModule is a getter that returns undefined; getBuiltinModule hands out only the allowlist, to every caller; the fast-check identity check is the sink's
 * realCheck, on builtins captured before the guard; see the blocks around the
 * dispatcher); process.dlopen stays (native addons).
 * An accepted call stores `{ kind, ruleId[, numRuns, numSkips], caller }`; a refused one stores `{ why, caller }` and
 * throws `lemmata: witness refused (<why>)`. The afterEach fails a test that has a refusal (after storing the
 * meta value), so swallowing the throw does not help.
 *
 * Where calls land. Records and refusals are kept per test context (WeakMap), for the test the call belongs to. The
 * file reaches `AsyncLocalStorage` at load through the captured `process.getBuiltinModule('async_hooks')` (no static
 * import: the file also loads in workerd), probes `run` and `enterWith` separately (captured uncurried), and carries a
 * fresh frozen null-prototype token per test attempt in the test's async context; a closure-private WeakMap maps
 * token -> context. The channel, best first: (1) `aroundEach` when `import * as vt from 'vitest'` has it (vitest 4.1+ /
 * 5: Node pools, the Workers pool, where workerd has `run` but not `enterWith`, and `ng test`): the test's hooks and body
 * run inside `als.run(token, runTest)`; the hook declares no parameters (vitest parses an around hook's context
 * parameter for fixtures) and reads runTest and the context from `arguments`. (2) Otherwise `getFn` / `setFn` from
 * `vitest/suite` (vitest 2/3), imported at load with top-level await (before any test file runs) through a specifier
 * built by string concatenation (vitest 5 has no such export, and no bundler must try to resolve it): after sealing, each test's function is wrapped to run inside
 * `als.run(token, fn)`; only the body carries the token, the hooks do not. (3) Otherwise the beforeEach enters the
 * token with `enterWith`: when a repo setup file registers its own beforeEach (sync or async), vitest runs this file's
 * beforeEach in a continuation of the hook runner and the token no longer reaches the test body. (4) Otherwise no
 * channel. A call lands on the test whose token its async context carries (across awaits, timers, promises) while that
 * test is active (its beforeEach ran, its afterEach has not), so `it.concurrent` siblings keep their own records, also
 * with a repo setup file's beforeEach (channels 1 and 2). This file is the LAST setup file (it must be: a repo setup
 * file that runs before it, e.g. one that installs its own `Error.prepareStackTrace`, is trusted and captured, see "Not
 * guaranteed" below). Live-tested: vitest 2.1.9 in Node (channel 2: file mode and meta mode in a Node pool, with and
 * without a repo beforeEach). Not live-tested in the unit suite: vitest 3 (channel 2 expected; not confirmed live) and
 * vitest 5 / the Workers pool / `ng test` (channel 1; a real repo's verify is unchanged with it).
 * The store holds only the token, never the records: code that digs it out of async resources gets nothing to write
 * to; swapping the store moves a record at most between running tests of the same file (the caller check is
 * unchanged), never forges one. Otherwise (no channel; a call outside any running test's async context, e.g. from a
 * repo beforeEach under channel 2) it lands on the most recently started test of the file whose afterEach has not
 * run; with `it.concurrent` there, a sibling's failure loses the calling test's witness and a refusal may fail the
 * sibling. A call while no test runs (module load, `beforeAll`, between tests) is a file-level refusal:
 * copied into the meta of every later test of the file, which all fail; if it arrives after the file's last
 * afterEach, the setup file's afterAll (registered first, so it runs last under hooks: 'stack') throws, which errors
 * the run ("no test failed"). A call after that afterAll is not seen by this file (the sink still throws).
 *
 * Why test code cannot swap the handler. `globalThis[Symbol.for('lemmata.witness.sink')]` is a frozen dispatcher
 * function (own frozen `fcIdentity`), defined once per realm as non-writable, non-configurable, non-enumerable; it
 * forwards to a handler held in a closure variable of the load that defined it. That variable is reachable only
 * through a frozen registrar kept, with the same attributes, under `Symbol.for('lemmata.witness.register')`. The
 * registrar accepts a function only when the stack shows the setup file itself as its direct caller (the setup
 * file's own path, call-site checked like a sink call) and only while no setup-file code is busy: every piece of
 * setup-file code that touches test-controlled objects (the handler reading a record, the beforeAll walking the task
 * tree, the beforeEach reading the context, the afterEach spreading and locking task.meta, the afterAll) runs through
 * a guard the registrar hands back to the load that registered, which marks the realm busy for that call (a counter in
 * the registrar's closure; only the guard's own finally lowers it). A getter or Proxy trap the setup file triggers adds
 * no frame of its own, so the stack check alone cannot tell it apart from the setup file; the busy flag can, and the
 * attempt throws inside setup-file code, which refuses the call or fails the test. Code outside the setup file (test
 * code, vitest's own code reading a planted getter) fails the stack check whenever it runs. The registrar's own check
 * also runs busy, so a formatter or getter it triggers cannot register in between. Each load (one per test file;
 * `isolate: false` reuses the realm) registers its handler at its top level, where no setup-file code is busy, and
 * confirms the round trip with a private probe object; a later load reuses the dispatcher it finds only when its
 * descriptors have that shape, the registrar accepts and the probe reaches the handler it just registered. So a
 * previous load that never finished (all its tests skipped, its own afterAll threw) does not block the next file. A
 * sink or registrar found in another shape (e.g. planted by code that ran before this file), a refused registration,
 * or a failed probe refuses the file `sink-replaced`; the afterEach also fails the test when the global no longer holds
 * the dispatcher. A load whose registration was refused has no guard: its file fails anyway, and the next load's
 * registration replaces whatever was registered meanwhile, before any of its tests run.
 * The setup file reads the task's `file` / `filepath` through descriptors, never through accessors.
 *
 * What else is checked. Vitest creates each test's context at collection, and only `createTestContext` assigns
 * `context.task` (checked in 2.1.9, 3.2.7 and 5.0.5). `task.context` starts writable and configurable there (the task
 * literal already has the key). Before any test body of the file runs, this file's beforeAll walks the runner's task
 * tree and requires every test's `context` to be an own data property whose value's `task` is that test, each context
 * belonging to one test. If any test fails that, nothing in the file is sealed. Otherwise it makes both links
 * non-writable and non-configurable (task.context and ctx.task) and records ctx -> task one-to-one. The beforeEach
 * (setup files register before the test file, so under hooks: 'stack' it runs before the test file's own hooks and
 * the test body) refuses a context without that record or whose links differ from it, and captures the task. The
 * afterEach locks that captured task, never one read from its own context: the stored value is frozen and `meta`
 * is a non-configurable getter without a setter, so `onTestFinished` callbacks (which run after the afterEach) cannot
 * push into, replace or redefine it. It throws when `meta` already is an accessor this file did not install on
 * that task (a getter copied from another task). Tasks it locked are kept in a WeakSet: a retry or repeat of the same
 * task (same object, our non-configurable getter in place) only swaps the frozen value; the beforeEach starts each
 * attempt with empty lists. Vitest itself never writes `task.meta` in the worker after collection (only the host-side
 * state, a deserialized copy, is assigned). Any refusal throws, which fails the test, and failed tests count zero
 * records.
 *
 * Not guaranteed: evidence code runs in the same JavaScript realm as this file, so the checks raise the bar but are
 * not a sandbox. Code that runs before this file (a repo's own earlier setup files, config plugins) is trusted: what
 * it installs is what gets captured. The static evidence scan and the human review of locked evidence remain the
 * controls.
 *
 * The test runs in this realm before the afterEach, so it could replace the built-ins the copy is made with
 * (`Array.prototype.map`, `Object.freeze`…). The intrinsics are captured when this file loads (before any test
 * file), the copy uses only those (an index loop, explicit fields, null-prototype objects), and the afterEach
 * throws when any watched built-in was replaced. A throwing afterEach fails the test, and failed results count
 * no records; the run key is written only into our own frozen object.
 *
 * Tampering the afterEach finds (a replaced built-in, a context whose task changed, a replaced sink, a missing test
 * state, an unreadable `task.meta`) is stored first: the meta value gets an extra `{ why: 'tampered', caller: null }`
 * refusal and is locked as usual, then the afterEach throws, so the refusal reaches the host. Where locking itself
 * is impossible, it throws without storing anything (the test still fails, the refusal shows only in its failure
 * message): no task was captured before the test ran, or `task.meta` was redefined after lemmata locked it, or it
 * carries a getter lemmata did not install on that task.
 *
 * `opts.sink` is the setup file's own absolute path, `opts.evidence` the requested evidence files (absolute),
 * `opts.runtime` the trusted runtime files (`runtimeFiles`), `opts.rawFrames` whether call-site file names are compared
 * too (above). Each path is embedded as spelled and real path and
 * normalized at load with `norm` (case-folded when `platform` is win32), the same way frame paths are.
 */
export function setupFileSource(
  runKey: string,
  opts: {
    sink: string;
    evidence: string[];
    runtime: string[];
    fcIdentity: boolean;
    rawFrames: boolean;
    platform?: NodeJS.Platform;
    /** `evidence.allowBuiltins`: added to the builtins `process.getBuiltinModule` hands out at run time (Node hosts). */
    allowBuiltins?: readonly string[];
    /** fast-check pinned by the host for the identity check (evidence files, then the root; fastCheckPins). */
    fcPins?: readonly FastCheckPin[];
    /**
     * Where the file runs, as the adapter knows it: `node` (file mode, ng test), `workerd`, or `unknown` (meta mode:
     * the Workers pool, or a Node pool). Only `workerd` lets a process member that cannot be redefined be skipped.
     */
    host?: 'node' | 'workerd' | 'unknown';
  },
): string {
  const fold = (opts.platform ?? process.platform) === 'win32';
  const sinks = pathSpellings(opts.sink);
  const evidence = [...new Set(opts.evidence.flatMap(pathSpellings))];
  return String.raw`import { beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import * as vt from 'vitest';
// Captured at load, before any test file runs.
const CapturedError = Error;
const freeze = Object.freeze;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const isFrozen = Object.isFrozen;
const isArray = Array.isArray;
const uncurry = Function.prototype.call.bind(Function.prototype.bind, Function.prototype.call);
const wmGet = uncurry(WeakMap.prototype.get);
const wmSet = uncurry(WeakMap.prototype.set);
const wsHas = uncurry(WeakSet.prototype.has);
const wsAdd = uncurry(WeakSet.prototype.add);
const hasOwn = uncurry(Object.prototype.hasOwnProperty);
const reflectApply = Reflect.apply;
const h = freeze({
  __proto__: null,
  split: uncurry(String.prototype.split),
  indexOf: uncurry(String.prototype.indexOf),
  slice: uncurry(String.prototype.slice),
  exec: uncurry(RegExp.prototype.exec),
  replace: uncurry(String.prototype.replace),
  lower: uncurry(String.prototype.toLowerCase),
  decode: decodeURIComponent,
});
// Per-test channel for concurrent tests: one AsyncLocalStorage reached through process.getBuiltinModule (no static
// node: import: this file also loads in workerd), its methods captured uncurried. Its run and enterWith are probed
// here, separately (workerd has run but enterWith throws "not implemented"); anything failing leaves that part off.
// Each load creates its own instance (one per test file; under isolate: false several live in one realm): an instance
// left by an earlier load is not reused, since finding it again would need a handle test code could reach too.
let alsStore = null;
let alsEnter = null;
let alsGet = null;
let alsRun = null;
try {
  const proc = globalThis.process;
  const getBuiltin = proc !== null && typeof proc === 'object' ? proc.getBuiltinModule : undefined;
  if (typeof getBuiltin === 'function') {
    const hooks = uncurry(getBuiltin)(proc, 'async_hooks');
    const ALS = hooks !== null && typeof hooks === 'object' ? hooks.AsyncLocalStorage : undefined;
    if (typeof ALS === 'function') {
      const store = new ALS();
      const get = uncurry(store.getStore);
      const probe = freeze({ __proto__: null });
      let run = null;
      try {
        const r = uncurry(store.run);
        if (r(store, probe, () => get(store)) === probe) run = r;
      } catch (err) {
        run = null;
      }
      let enter = null;
      try {
        const e = uncurry(store.enterWith);
        e(store, probe);
        const back = get(store);
        e(store, undefined);
        if (back === probe) enter = e;
      } catch (err) {
        enter = null;
      }
      if (run !== null || enter !== null) {
        alsStore = store;
        alsGet = get;
        alsRun = run;
        alsEnter = enter;
      }
    }
  }
} catch (err) {
  alsStore = null;
  alsEnter = null;
  alsGet = null;
  alsRun = null;
}
// How a test's token reaches its body, best first: 'around' (vitest's aroundEach runs the test's hooks and body inside
// als.run: vitest 4.1+ / 5, Node and workerd), 'wrap' (each test's function, from vitest/suite's getFn/setFn, wrapped in
// beforeAll to run inside als.run: vitest 2/3; only the body carries the token, not the hooks), 'enter' (the
// beforeEach enters the token with enterWith: a repo setup file's own beforeEach breaks it, see below), or null (calls
// land on the most recently started test). vitest/suite is imported here, at load (top-level await, before any test
// file runs, so no test code can have patched anything the import goes through), and only when aroundEach is missing
// (vitest 5 has no such export). The specifier is a variable built by string concatenation (no live intrinsic such as
// Array.prototype.join): a literal in import() would make a bundler (ng test's esbuild) try to resolve it, and fail
// where vitest/suite does not exist. getFn / setFn stay in this closure.
let AROUND_EACH = null;
try {
  AROUND_EACH = typeof vt.aroundEach === 'function' ? vt.aroundEach : null;
} catch (err) {
  AROUND_EACH = null;
}
let SUITE_GET_FN = null;
let SUITE_SET_FN = null;
let CHANNEL = null;
if (alsStore !== null && alsRun !== null && AROUND_EACH !== null) CHANNEL = 'around';
else if (alsStore !== null && alsRun !== null) {
  const SUITE_SPEC = 'vitest' + '/suite';
  try {
    const m = await import(SUITE_SPEC);
    const g = m !== null && typeof m === 'object' ? m.getFn : undefined;
    const st = m !== null && typeof m === 'object' ? m.setFn : undefined;
    if (typeof g === 'function' && typeof st === 'function') {
      SUITE_GET_FN = g;
      SUITE_SET_FN = st;
      CHANNEL = 'wrap';
    }
  } catch (err) {
    SUITE_GET_FN = null;
    SUITE_SET_FN = null;
  }
}
if (CHANNEL === null && alsStore !== null && alsEnter !== null) CHANNEL = 'enter';
const FIELDS = ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'];
// A null-prototype copy of a descriptor's own fields (undefined when absent): safe to compare and to redefine with.
function snapDesc(d) {
  if (d === undefined) return undefined;
  const out = { __proto__: null };
  for (let i = 0; i < FIELDS.length; i++) if (hasOwn(d, FIELDS[i])) out[FIELDS[i]] = d[FIELDS[i]];
  return out;
}
function same(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return ('value' in a) === ('value' in b) && a.value === b.value && a.get === b.get && a.set === b.set;
}
const watched = [
  [Object, 'freeze'], [Object, 'defineProperty'], [Object, 'getOwnPropertyDescriptor'], [Object, 'getPrototypeOf'],
  [Object, 'isFrozen'], [Array, 'isArray'],
  [WeakMap.prototype, 'get'], [WeakMap.prototype, 'set'], [WeakSet.prototype, 'has'], [WeakSet.prototype, 'add'],
  [Object.prototype, 'hasOwnProperty'],
  [Function.prototype, 'call'], [Function.prototype, 'apply'], [Function.prototype, 'bind'], [Reflect, 'apply'],
  [Array.prototype, 'map'], [Array.prototype, 'push'],
  [globalThis, 'Error'], [CapturedError, 'prepareStackTrace'], [globalThis, 'decodeURIComponent'],
  [String.prototype, 'split'], [String.prototype, 'indexOf'], [String.prototype, 'slice'], [String.prototype, 'replace'],
  [String.prototype, 'toLowerCase'], [String.prototype, Symbol.split], [String.prototype, Symbol.replace],
  [Object.prototype, Symbol.split], [Object.prototype, Symbol.replace],
  [RegExp.prototype, 'exec'], [RegExp.prototype, Symbol.replace], [RegExp.prototype, Symbol.split],
  [RegExp.prototype, 'flags'], [RegExp.prototype, 'global'], [RegExp.prototype, 'ignoreCase'], [RegExp.prototype, 'multiline'],
  [RegExp.prototype, 'dotAll'], [RegExp.prototype, 'unicode'], [RegExp.prototype, 'unicodeSets'], [RegExp.prototype, 'sticky'],
  [RegExp.prototype, 'hasIndices'],
];
const original = [];
const names = [];
for (let i = 0; i < watched.length; i++) {
  original[i] = snapDesc(getOwnPropertyDescriptor(watched[i][0], watched[i][1]));
  names[i] = typeof watched[i][1] === 'symbol' ? String(watched[i][1]) : watched[i][1];
}
const pstAtLoad = snapDesc(getOwnPropertyDescriptor(CapturedError, 'prepareStackTrace'));
const stlAtLoad = snapDesc(getOwnPropertyDescriptor(CapturedError, 'stackTraceLimit'));
const isAccessor = (d) => d !== undefined && ('get' in d || 'set' in d);
// Lowering Error.stackTraceLimit is harmless (the sink sets its own); turning it into an accessor is not.
function stlOk() {
  const d = snapDesc(getOwnPropertyDescriptor(CapturedError, 'stackTraceLimit'));
  return isAccessor(stlAtLoad) ? same(stlAtLoad, d) : !isAccessor(d);
}
// Name of the first watched built-in that changed since load, or null.
function changed() {
  for (let i = 0; i < watched.length; i++) {
    if (!same(original[i], snapDesc(getOwnPropertyDescriptor(watched[i][0], watched[i][1])))) return names[i];
  }
  return stlOk() ? null : 'stackTraceLimit';
}
function setLimit(n) {
  const prev = snapDesc(getOwnPropertyDescriptor(CapturedError, 'stackTraceLimit'));
  if (isAccessor(prev)) throw new CapturedError('lemmata: Error.stackTraceLimit is an accessor');
  if (prev === undefined) defineProperty(CapturedError, 'stackTraceLimit', { __proto__: null, value: n, writable: true, enumerable: true, configurable: true });
  else defineProperty(CapturedError, 'stackTraceLimit', { __proto__: null, value: n });
  return prev;
}
function restoreLimit(prev) {
  if (prev === undefined) delete CapturedError.stackTraceLimit;
  else defineProperty(CapturedError, 'stackTraceLimit', prev);
}
function rawSites(e, sites) {
  return sites;
}
// Install rawSites as Error.prepareStackTrace; the caller restores pstAtLoad (still in place: changed() checked it).
function setRawSites() {
  if (pstAtLoad === undefined) defineProperty(CapturedError, 'prepareStackTrace', { __proto__: null, value: rawSites, writable: true, enumerable: true, configurable: true });
  else defineProperty(CapturedError, 'prepareStackTrace', { __proto__: null, value: rawSites });
}
function restorePst() {
  if (pstAtLoad === undefined) delete CapturedError.prepareStackTrace;
  else defineProperty(CapturedError, 'prepareStackTrace', pstAtLoad);
}
// V8 call-site methods, read once from a real call site.
let site = null;
try {
  const prev = setLimit(1);
  let e;
  try {
    e = new CapturedError();
  } finally {
    restoreLimit(prev);
  }
  setRawSites();
  try {
    const cs = e.stack;
    if (isArray(cs) && cs.length > 0) site = getPrototypeOf(cs[0]);
  } finally {
    restorePst();
  }
} catch (err) {
  site = null;
}
const siteFn = (k) => (site !== null && typeof site[k] === 'function' ? uncurry(site[k]) : null);
const csIsEval = siteFn('isEval');
const csFunctionName = siteFn('getFunctionName');
const csMethodName = siteFn('getMethodName');
const csTypeName = siteFn('getTypeName');
const csFileName = siteFn('getFileName');
const RAW_FRAMES = ${JSON.stringify(opts.rawFrames)};
const sitesReady = csIsEval !== null && csFunctionName !== null && csMethodName !== null && csTypeName !== null && (!RAW_FRAMES || csFileName !== null);

${NORM_SOURCE}
${JUDGE_SOURCE}

const FOLD = ${JSON.stringify(fold)};
const own = (value) => ({ __proto__: null, value, enumerable: true, writable: true, configurable: true });
const add = (list, v) => { defineProperty(list, list.length, own(v)); };
function inList(list, f) {
  for (let i = 0; i < list.length; i++) if (list[i] === f) return true;
  return false;
}
function normAll(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) add(out, norm(list[i], FOLD, h));
  return freeze(out);
}
const SINKS = normAll(${JSON.stringify(sinks)});
const EVIDENCE = normAll(${JSON.stringify(evidence)});
const RUNTIME = normAll(${JSON.stringify(opts.runtime)});
const FC_IDENTITY = ${JSON.stringify(opts.fcIdentity)};
const RUN_KEY = ${JSON.stringify(runKey)};
const STACK_LIMIT = ${SINK_STACK_LIMIT};
const FRAME = /^\s*at (?:.*? \()?((?:file:\/\/|[A-Za-z]:[\\/]|\/).*?):\d+:\d+\)?\s*$/;
const BAD_NAME = ['\n', '\r', '(', ')'];

// Text stack and call sites of the caller's caller, from two errors made here at the same depth. Throws on failure.
function snapshot() {
  const prev = setLimit(STACK_LIMIT);
  let e1;
  let e2;
  try {
    e1 = new CapturedError();
    e2 = new CapturedError();
  } finally {
    restoreLimit(prev);
  }
  const text = e1.stack;
  setRawSites();
  let sites;
  try {
    sites = e2.stack;
  } finally {
    restorePst();
  }
  if (typeof text !== 'string' || !isArray(sites)) throw new CapturedError('lemmata: no stack');
  return { __proto__: null, lines: h.split(text, '\n'), text, sites };
}
// The first n call sites are plain (no eval, no name that could print fake frames) and match the text frames in number.
function plainSites(snap, n) {
  if (!sitesReady || n < 1 || snap.sites.length !== snap.lines.length - 1 || n > snap.sites.length) return false;
  for (let j = 0; j < n; j++) {
    const s = snap.sites[j];
    if (csIsEval(s) !== false) return false;
    const ns = [csFunctionName(s), csMethodName(s), csTypeName(s)];
    for (let k = 0; k < ns.length; k++) {
      const name = ns[k];
      if (name === null || name === undefined) continue;
      if (typeof name !== 'string') return false;
      for (let b = 0; b < BAD_NAME.length; b++) if (h.indexOf(name, BAD_NAME[b]) !== -1) return false;
    }
  }
  return true;
}
// Index of the first text frame outside the sink and runtime files (the caller frame on an accepted call), or -1.
function callerLine(lines) {
  for (let i = 1; i < lines.length; i++) {
    const m = h.exec(FRAME, lines[i]);
    if (m === null) return -1;
    const f = norm(m[1], FOLD, h);
    if (!inList(SINKS, f) && !inList(RUNTIME, f)) return i;
  }
  return -1;
}
// Hosts that do not bundle (rawFrames): the call sites' own file names (the names modules were compiled under, not what
// a source-map formatter prints) must show the same layout: sink frames, then runtime frames, then the running test
// file as the caller (text line c is call site c - 1). true, or the offending frame's file (null when it has none).
function rawCaller(snap, c, test) {
  let runtimeSeen = false;
  for (let j = 0; j < c; j++) {
    const name = csFileName(snap.sites[j]);
    if (typeof name !== 'string' || name === '') return null;
    const f = norm(name, FOLD, h);
    if (j === c - 1) return runtimeSeen && f === test ? true : f;
    if (inList(RUNTIME, f)) runtimeSeen = true;
    else if (runtimeSeen || !inList(SINKS, f)) return f;
  }
  return null;
}
// The registrar's check: its direct caller is this setup file (snapshot, fromSetupFile, register, caller).
function fromSetupFile() {
  if (changed() !== null) return false;
  let snap;
  try {
    snap = snapshot();
  } catch (err) {
    return false;
  }
  if (snap.lines.length < 5 || !plainSites(snap, 4)) return false;
  for (let i = 1; i <= 4; i++) {
    const m = h.exec(FRAME, snap.lines[i]);
    if (m === null || !inList(SINKS, norm(m[1], FOLD, h))) return false;
  }
  return true;
}

const SINK = Symbol.for('lemmata.witness.sink');
const REGISTER = Symbol.for('lemmata.witness.register');
const PROBE = freeze({ __proto__: null });
const states = new WeakMap();
let active = [];
const fileRefusals = [];
let seen = 0;
const current = () => (active.length === 0 ? null : active[active.length - 1]);
// token -> context of the test it was made for (by the aroundEach, the wrapped test function or the beforeEach, per
// CHANNEL). Each attempt (each call) makes a new token, but every token of a test
// maps to the same context: a timer left over from attempt 1 still lands on that test (on its current attempt's state)
// while it runs. The store only ever holds a token (frozen, null-prototype), never the state: code that digs the store
// out of async resources gets nothing to write to.
const tokens = new WeakMap();
// The test a call belongs to: the one whose token the async context carries while that test still runs, else the most
// recently started test of the file (no channel, a call from outside any test's async context, a finished test's token).
function owner() {
  if (alsStore !== null) {
    let tok;
    try {
      tok = alsGet(alsStore);
    } catch (err) {
      tok = undefined;
    }
    const ctx = tok !== null && typeof tok === 'object' ? wmGet(tokens, tok) : undefined;
    if (ctx !== undefined && inList(active, ctx)) return ctx;
  }
  return current();
}
function drop(ctx) {
  const next = [];
  for (let i = 0; i < active.length; i++) if (active[i] !== ctx) add(next, active[i]);
  active = next;
}
// { why: null, caller } for an accepted call, else { why, caller }. The frames sit at a fixed depth below the sink:
// snapshot, verdict, handler, dispatch (all this file), then the runtime and the caller.
function verdict(test) {
  if (changed() !== null) return { __proto__: null, why: 'tampered', caller: null };
  const snap = snapshot();
  const r = judge(snap.text, { __proto__: null, sink: SINKS, runtime: RUNTIME, test, fold: FOLD }, h);
  if (r.ok !== true) return { __proto__: null, why: r.why, caller: r.caller };
  const c = callerLine(snap.lines);
  if (!plainSites(snap, c)) return { __proto__: null, why: 'caller', caller: null };
  if (RAW_FRAMES) {
    const raw = rawCaller(snap, c, test);
    if (raw !== true) return { __proto__: null, why: 'caller', caller: raw };
  }
  if (!inList(EVIDENCE, r.caller)) return { __proto__: null, why: 'caller', caller: r.caller };
  return { __proto__: null, why: null, caller: r.caller };
}
let acked = false;
// The registrar's busy capability (see the load block below): runs fn with registration refused, null when this load
// did not register (its file is refused then). Every piece of setup-file code that touches test-controlled objects
// (records, contexts, tasks, task.meta) runs through it, so a getter or Proxy trap fired from it cannot register.
let GUARD = null;
const guarded = (fn) => (GUARD === null ? fn() : GUARD(fn));
// The dispatcher's realCheck asks the registered handler (the current load) for the running test's file with this tag.
const BASE_TAG = Symbol.for('lemmata.witness.base');
function handler(record) {
  if (record === BASE_TAG) return guarded(currentBase);
  return guarded(() => judgeRecord(record));
}
// The running test's file as vitest names it (raw, for createRequire), or null outside a test.
function currentBase() {
  const ctx = owner();
  const st = ctx === null ? undefined : wmGet(states, ctx);
  return st !== undefined && typeof st.rawFile === 'string' ? st.rawFile : null;
}
function judgeRecord(record) {
  if (record === PROBE) {
    acked = true;
    return;
  }
  const ctx = owner();
  const st = ctx === null ? undefined : wmGet(states, ctx);
  let kind;
  let ruleId;
  let prop = false;
  let numRuns;
  let numSkips;
  let v;
  try {
    // Fields are read once, before the check (a getter runs test code; nothing it changes afterwards counts), and
    // inside the try: a record that cannot be read (null, a throwing getter or trap) is refused, not just thrown.
    kind = record.kind;
    ruleId = record.ruleId;
    prop = kind === 'prop';
    numRuns = prop ? record.numRuns : undefined;
    numSkips = prop ? record.numSkips : undefined;
    v = verdict(st === undefined ? null : st.file);
  } catch (err) {
    v = { __proto__: null, why: 'tampered', caller: null };
  }
  if (v.why === null) {
    add(st.records, freeze(prop
      ? { __proto__: null, kind: 'prop', ruleId, numRuns, numSkips, caller: v.caller }
      : { __proto__: null, kind, ruleId, caller: v.caller }));
    return;
  }
  const why = v.why;
  const refusal = freeze({ __proto__: null, why, caller: v.caller });
  if (st !== undefined) add(st.refusals, refusal);
  else add(fileRefusals, refusal);
  throw new CapturedError('lemmata: witness refused (' + why + ')');
}
const refuseFile = (why) => add(fileRefusals, freeze({ __proto__: null, why, caller: null }));

// fast-check identity (file mode's checkProperty). The runtime may not load non-allowlisted builtins (the process guard
// below hands them to nobody), so the check lives here. The host resolved fast-check before the run, from each
// requested evidence file and the repo root, and pinned it (FC_PINS below: real paths and sha256 of package.json and of
// the CommonJS and ESM entry files). At the first load in a realm the original builtins (module, path, fs, crypto, via
// the original getBuiltinModule's own data property) are captured; the process guard is installed; then, still before
// any test file, each base is re-resolved and compared with its pin, every pinned file is hashed and compared, and only
// the pinned paths are required. A mismatch is a problem for that base, never a load: a fake fast-check package written
// near an evidence file (by an earlier file of the same worker, for example) is never run. The own check functions of
// both builds (default exports included; members read as own properties only) are kept in a closure, and
// fcIdentityOf(check, base) only compares by identity. Nothing is resolved or loaded during the run.
const FC_PINS = ${JSON.stringify(opts.fcPins ?? [])};
let FCX = null;
try {
  const P0 = globalThis.process;
  const gd0 = P0 !== null && typeof P0 === 'object' ? getOwnPropertyDescriptor(P0, 'getBuiltinModule') : undefined;
  const g0 = gd0 !== undefined && hasOwn(gd0, 'value') ? gd0.value : undefined;
  if (FC_IDENTITY && FC_PINS.length > 0 && typeof g0 === 'function' && getOwnPropertyDescriptor(globalThis, Symbol.for('lemmata.process.guard')) === undefined) {
    const gb = uncurry(g0);
    const m0 = gb(P0, 'module');
    const fs0 = gb(P0, 'fs');
    const pa0 = gb(P0, 'path');
    const c0 = gb(P0, 'crypto');
    const hashProto = getPrototypeOf(c0.createHash('sha256'));
    FCX = freeze({
      __proto__: null,
      createRequire: m0.createRequire,
      readFileSync: fs0.readFileSync,
      readdirSync: fs0.readdirSync,
      realpathSync: fs0.realpathSync,
      statSync: fs0.statSync,
      lstatSync: fs0.lstatSync,
      dirname: pa0.dirname,
      isAbsolute: pa0.isAbsolute,
      join: pa0.join,
      relative: pa0.relative,
      createHash: c0.createHash,
      update: uncurry(hashProto.update),
      digest: uncurry(hashProto.digest),
    });
  }
} catch (err) {
  FCX = null;
}
function ownValue(o, k) {
  if (o === null || (typeof o !== 'object' && typeof o !== 'function')) return undefined;
  const d = getOwnPropertyDescriptor(o, k);
  if (d === undefined) return undefined;
  if (hasOwn(d, 'value')) return d.value;
  return typeof d.get === 'function' ? uncurry(d.get)(o) : undefined;
}
const errText = (err) => (err !== null && typeof err === 'object' ? '' + ownValue(err, 'message') : '' + err);
// Load-time only (the precompute after the process guard).
function sha256Of(file) {
  const hash = FCX.createHash('sha256');
  FCX.update(hash, FCX.readFileSync(file));
  return FCX.digest(hash, 'hex');
}
const fcCache = [];
// Every regular file under root (any extension, nested node_modules included), as a null-prototype map relative path ->
// sha256, walked as the host's packageFiles does: names in order, lstat, a symlink followed through its real path only
// when that stays inside root, each real directory once; anything else throws.
function insideDir(dir, file) {
  const rel = FCX.relative(dir, file);
  return rel !== '' && h.slice(rel, 0, 2) !== '..' && !FCX.isAbsolute(rel);
}
function packageHashes(root) {
  const out = { __proto__: null };
  let count = 0;
  const seen = [];
  const walk = (real, rel) => {
    if (inList(seen, real)) return;
    add(seen, real);
    const names = FCX.readdirSync(real);
    // insertion sort by name (the host sorts the same way)
    for (let i = 1; i < names.length; i++) {
      const v = names[i];
      let j = i - 1;
      while (j >= 0 && names[j] > v) {
        names[j + 1] = names[j];
        j--;
      }
      names[j + 1] = v;
    }
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const pth = FCX.join(real, name);
      const r = rel === '' ? name : FCX.join(rel, name);
      const l = FCX.lstatSync(pth);
      let target = pth;
      let st = l;
      if (l.isSymbolicLink()) {
        target = FCX.realpathSync(pth);
        if (!insideDir(root, target)) throw new CapturedError(FCX.join(root, r) + ' links outside the package');
        st = FCX.statSync(target);
      }
      if (st.isDirectory()) walk(target, r);
      else if (st.isFile()) {
        out[r] = sha256Of(target);
        count++;
      } else throw new CapturedError(FCX.join(root, r) + ' is not a regular file or directory');
    }
  };
  walk(root, '');
  return { __proto__: null, hashes: out, count };
}
// Throws unless the files under pk.dir are exactly the pinned ones with the pinned hashes.
function checkPinnedFiles(pk, changed) {
  const found = packageHashes(pk.dir);
  if (found.count !== pk.files.length) throw new CapturedError('the ' + pk.name + ' package' + changed + ' (' + found.count + ' files, ' + pk.files.length + ' pinned)');
  for (let j = 0; j < pk.files.length; j++) {
    const f = pk.files[j];
    if (found.hashes[f[0]] !== f[1]) throw new CapturedError(FCX.join(pk.dir, f[0]) + changed);
  }
}
// Re-resolves the base and every package of the pinned closure (fast-check, then its dependencies, each from its
// dependent's package.json), re-hashes all their files (refusing a changed, missing or extra file), and only then
// requires fast-check's pinned entries. Load-time only, at the first load in a realm: the identity table lives in this
// closure (the dispatcher's realCheck uses it) and later loads never require fast-check again, so exports an earlier
// file mutated in the module cache are never read. Between hashing and require no test code runs (this is one
// synchronous step of the load), so the hashed bytes are the ones Node loads, except for what the pinned files' own code
// writes while it is required: every pinned file is hashed again afterwards (see below).
function fastCheckPinned(row) {
  const pin = row.pin;
  if (pin === null) return null;
  const top = pin.packages.length > 0 ? pin.packages[0] : null;
  const pkgFile = top !== null ? top.pkgFile : '';
  for (let i = 0; i < fcCache.length; i++) if (fcCache[i].pkgFile === pkgFile && fcCache[i].base === row.base) return fcCache[i];
  const entry = { __proto__: null, base: row.base, pkgFile, checks: [], problems: [] };
  for (let i = 0; i < pin.problems.length; i++) add(entry.problems, pin.problems[i]);
  const addChecks = (mod) => {
    const mods = [mod, ownValue(mod, 'default')];
    for (let i = 0; i < mods.length; i++) {
      const c = ownValue(mods[i], 'check');
      if (typeof c === 'function') add(entry.checks, c);
    }
  };
  let req = null;
  try {
    if (pin.refused !== null) throw new CapturedError(pin.refused);
    if (top === null) throw new CapturedError('no package pinned');
    req = FCX.createRequire(row.base);
    const resolve = uncurry(ownValue(req, 'resolve'));
    for (let i = 0; i < pin.packages.length; i++) {
      const pk = pin.packages[i];
      const from = pk.from < 0 ? req : FCX.createRequire(pin.packages[pk.from].pkgFile);
      const now = FCX.realpathSync(uncurry(ownValue(from, 'resolve'))(from, pk.name + '/package.json'));
      if (now !== pk.pkgFile) throw new CapturedError(pk.name + ' now resolves to ' + now + ', not ' + pk.pkgFile + ' as before the run');
      checkPinnedFiles(pk, ' changed since the run started');
    }
    if (pin.cjs !== null) {
      const main = FCX.realpathSync(resolve(req, 'fast-check'));
      if (main !== pin.cjs) throw new CapturedError('fast-check now resolves to ' + main + ', not ' + pin.cjs);
    }
  } catch (err) {
    add(entry.problems, 'fast-check: ' + errText(err));
    req = null;
  }
  const files = [['CommonJS build', pin.cjs], ['ESM build', pin.esm]];
  for (let i = 0; req !== null && i < files.length; i++) {
    const f = files[i][1];
    if (f === null) continue;
    try {
      addChecks(req(f));
    } catch (err) {
      add(entry.problems, files[i][0] + ': ' + errText(err));
    }
  }
  // Every pinned file is hashed again after the require: a pinned file whose load rewrote another pinned file (or one
  // of its own) discards every check collected for this pin. A write that races between the two hashes and is restored
  // before the second one is not seen here; it is covered only by the documented limit on files written during the run
  // (design spec section 6).
  if (req !== null) {
    try {
      for (let i = 0; i < pin.packages.length; i++) checkPinnedFiles(pin.packages[i], ' changed while fast-check was loading');
    } catch (err) {
      entry.checks = [];
      add(entry.problems, 'fast-check: ' + errText(err) + '; its checks are discarded');
    }
  }
  freeze(entry.checks);
  freeze(entry.problems);
  freeze(entry);
  add(fcCache, entry);
  return entry;
}
// One row per pin (evidence files, then the root), filled after the process guard is installed.
const FC_TABLE = [];
// Identity only: nothing is resolved or loaded here.
function fcIdentityOf(check, base) {
  const rows = [];
  if (typeof base === 'string' && base !== '') {
    const k = norm(base, FOLD, h);
    for (let i = 0; i < FC_TABLE.length - 1; i++) if (FC_TABLE[i].key === k) { add(rows, FC_TABLE[i]); break; }
  }
  if (FC_TABLE.length > 0) add(rows, FC_TABLE[FC_TABLE.length - 1]);
  let resolved = false;
  let ok = false;
  let problems = '';
  let shown = '';
  for (let i = 0; i < rows.length; i++) {
    shown = shown === '' ? rows[i].base : shown + ' or ' + rows[i].base;
    const e = rows[i].entry;
    if (e === null) continue;
    resolved = true;
    for (let j = 0; j < e.checks.length; j++) if (e.checks[j] === check) ok = true;
    for (let j = 0; j < e.problems.length; j++) problems = problems === '' ? e.problems[j] : problems + '; ' + e.problems[j];
  }
  if (shown === '') shown = typeof base === 'string' && base !== '' ? base : '(fast-check was not pinned for this run)';
  return freeze({ __proto__: null, resolved, ok, bases: shown, problems });
}
const hidden = (value) => ({ __proto__: null, value, enumerable: false, writable: false, configurable: false });
const fixedShape = (d) =>
  d !== undefined && hasOwn(d, 'value') && typeof d.value === 'function' && d.writable === false && d.configurable === false &&
  d.enumerable === false && isFrozen(d.value);
let DISPATCH = null;
{
  const sd = getOwnPropertyDescriptor(globalThis, SINK);
  const rd = getOwnPropertyDescriptor(globalThis, REGISTER);
  let disp = null;
  let reg = null;
  if (sd === undefined && rd === undefined) {
    // First load in this realm: the dispatcher and its registrar share the handler slot, a closure variable.
    let target = null;
    const dispatch = function (record) {
      const f = target;
      if (f === null) throw new CapturedError('lemmata: witness refused (sink-replaced)');
      return f(record);
    };
    defineProperty(dispatch, 'fcIdentity', hidden(FC_IDENTITY));
    defineProperty(dispatch, 'realCheck', hidden(freeze(function realCheck(check) {
      // The running test's file from the current load's handler; resolution runs busy, like every setup-file step
      // that touches test-controlled objects.
      const f = target;
      let base = null;
      if (f !== null) {
        try {
          const b = f(BASE_TAG);
          base = typeof b === 'string' ? b : null;
        } catch (err) {
          base = null;
        }
      }
      return guard(() => fcIdentityOf(check, base));
    })));
    freeze(dispatch);
    // A registration is accepted only from the setup file itself and only while no setup-file code is busy with
    // test-controlled objects: a getter or Proxy trap that setup-file code triggers adds no frame of its own, so the
    // stack check alone cannot tell it from the setup file. guard(fn) runs fn as busy (a counter, so nesting and a
    // throw restore it; only guard's own finally lowers it). It is handed to the registering caller; holding it only
    // lets code refuse registrations, never allow one. Each load registers at its top level (between files no setup
    // code is busy), so a load that never reached its afterAll does not block the next one.
    let busy = 0;
    const guard = freeze(function (fn) {
      busy++;
      try {
        return fn();
      } finally {
        busy--;
      }
    });
    const register = function (fn) {
      let ok = false;
      if (busy === 0) {
        // Busy during its own check too: a formatter or getter the check runs cannot register in between.
        busy++;
        try {
          ok = typeof fn === 'function' && fromSetupFile();
        } finally {
          busy--;
        }
      }
      if (!ok) throw new CapturedError('lemmata: only the lemmata setup file registers a witness handler, outside its own hooks');
      target = fn;
      return guard;
    };
    freeze(register);
    defineProperty(globalThis, SINK, hidden(dispatch));
    defineProperty(globalThis, REGISTER, hidden(register));
    disp = dispatch;
    reg = register;
  } else if (fixedShape(sd) && fixedShape(rd) && fixedShape(getOwnPropertyDescriptor(sd.value, 'realCheck'))) {
    const fc = getOwnPropertyDescriptor(sd.value, 'fcIdentity');
    if (fc !== undefined && hasOwn(fc, 'value') && fc.value === FC_IDENTITY && fc.writable === false && fc.configurable === false) {
      disp = sd.value;
      reg = rd.value;
    }
  }
  if (disp !== null) {
    try {
      const back = reg(handler);
      if (typeof back !== 'function') throw new CapturedError('lemmata: the witness registrar returned no guard');
      GUARD = back;
      disp(PROBE);
    } catch (err) {
      acked = false;
    }
  }
  if (acked && sitesReady) DISPATCH = disp;
  else refuseFile(acked ? 'tampered' : 'sink-replaced');
}

// Process loader members are disabled for the whole run (a static scan cannot follow every way to the process object:
// EventEmitter methods return it, a function listener gets it as this, Reflect.get(globalThis, ...)). Whenever process
// is an object, binding, _linkedBinding, _debugProcess, _debugEnd, getBuiltinModule and mainModule are all replaced (in
// workerd, per the adapter's host option, only those that exist and can be redefined): the first four throw;
// getBuiltinModule hands out only allowlisted builtins, to every caller (lemmata's own runtime included: its
// fast-check identity check runs here, on the dispatcher's realCheck); mainModule (its require loads anything) becomes
// an accessor whose getter returns undefined. Each is defined non-configurable (the data members non-writable, the accessor
// without a setter). No host sniffing (navigator.userAgent can be changed by a DOM environment or earlier code): a
// member that cannot be redefined fails the file at load, unless the adapter said the host is workerd (no vm,
// inspector or Node loaders there), where that member is skipped. The first load in a realm records what it installed
// under a fixed global; a later load (isolate: false) requires exactly that. dlopen stays (native addons need it).
const BUILTINS_ALLOWED = { __proto__: null };
{
  const list = ${JSON.stringify(effectiveAllowedBuiltins(opts.allowBuiltins ?? []))};
  for (let i = 0; i < list.length; i++) BUILTINS_ALLOWED[list[i]] = true;
}
const HOST = ${JSON.stringify(opts.host ?? 'unknown')};
const PROC = globalThis.process;
const PROCESS_GUARDED = ['binding', '_linkedBinding', '_debugProcess', '_debugEnd', 'getBuiltinModule', 'mainModule'];
// Members replaced by an accessor (a module object, not a function): present in workerd when it reads as anything.
const PROCESS_ACCESSOR = { __proto__: null, mainModule: true };
const PROCESS_GUARD = Symbol.for('lemmata.process.guard');
if (PROC !== null && typeof PROC === 'object') {
  const found = getOwnPropertyDescriptor(globalThis, PROCESS_GUARD);
  if (found === undefined) {
    // Outside workerd every member is replaced, whatever it reads as now (code before this file could have deleted or
    // hidden one to keep it reachable later); getBuiltinModule must be a plain own function to wrap, else the file fails.
    const WORKERD = HOST === 'workerd';
    const present = { __proto__: null };
    for (let i = 0; i < PROCESS_GUARDED.length; i++) {
      let t = 'function';
      if (WORKERD) {
        try {
          t = typeof PROC[PROCESS_GUARDED[i]];
        } catch (err) {
          t = 'function';
        }
      }
      present[PROCESS_GUARDED[i]] = PROCESS_ACCESSOR[PROCESS_GUARDED[i]] === true ? t !== 'undefined' : t === 'function';
    }
    const record = { __proto__: null };
    for (let i = 0; i < 4; i++) {
      const name = PROCESS_GUARDED[i];
      record[name] = !present[name] ? null : freeze(function () {
        throw new CapturedError('lemmata: process.' + name + ' is disabled during evidence runs');
      });
    }
    // The getter reads as undefined rather than throwing: Node's own createRequire (makeRequireFunction) reads
    // process.mainModule for require.main on every call, so a throwing getter broke vite-node's module loading.
    record.mainModule = !present.mainModule ? null : freeze(function mainModule() {
      return undefined;
    });
    record.getBuiltinModule = null;
    if (present.getBuiltinModule) {
      const gd = getOwnPropertyDescriptor(PROC, 'getBuiltinModule');
      const orig = gd !== undefined && hasOwn(gd, 'value') && typeof gd.value === 'function' ? gd.value : null;
      if (orig === null && !WORKERD) {
        throw new CapturedError('lemmata: process.getBuiltinModule is not a plain function of the process object at load; refusing to run without the guard');
      }
      if (orig !== null) {
        const gbm = uncurry(orig);
        record.getBuiltinModule = freeze(function getBuiltinModule(id) {
          if (typeof id === 'string') {
            const name = h.lower(h.slice(id, 0, 4)) === 'node' && h.slice(id, 4, 5) === ':' ? h.slice(id, 5) : id;
            if (BUILTINS_ALLOWED[name] === true) return gbm(PROC, id);
          }
          throw new CapturedError('lemmata: process.getBuiltinModule(' + (typeof id === 'string' ? "'" + id + "'" : typeof id) + ') is disabled during evidence runs');
        });
      }
    }
    for (let i = 0; i < PROCESS_GUARDED.length; i++) {
      const name = PROCESS_GUARDED[i];
      if (record[name] === null) continue;
      try {
        defineProperty(
          PROC,
          name,
          PROCESS_ACCESSOR[name] === true
            ? { __proto__: null, get: record[name], set: undefined, enumerable: false, configurable: false }
            : { __proto__: null, value: record[name], writable: false, enumerable: false, configurable: false },
        );
      } catch (err) {
        if (WORKERD) {
          record[name] = null;
          continue;
        }
        throw new CapturedError('lemmata: cannot disable process.' + name + ' for the evidence run (the member cannot be redefined); refusing to run without the guard');
      }
    }
    freeze(record);
    defineProperty(globalThis, PROCESS_GUARD, hidden(record));
  } else {
    const rec = hasOwn(found, 'value') && found.writable === false && found.configurable === false && found.enumerable === false ? found.value : null;
    let ok = rec !== null && typeof rec === 'object' && isFrozen(rec);
    for (let i = 0; ok && i < PROCESS_GUARDED.length; i++) {
      const rd = getOwnPropertyDescriptor(rec, PROCESS_GUARDED[i]);
      if (rd === undefined || !hasOwn(rd, 'value')) ok = false;
      else if (rd.value === null) ok = HOST === 'workerd';
      else {
        const d = getOwnPropertyDescriptor(PROC, PROCESS_GUARDED[i]);
        ok =
          d !== undefined &&
          d.configurable === false &&
          (PROCESS_ACCESSOR[PROCESS_GUARDED[i]] === true
            ? hasOwn(d, 'get') && d.get === rd.value && d.set === undefined
            : hasOwn(d, 'value') && d.value === rd.value && d.writable === false);
      }
    }
    if (!ok) throw new CapturedError('lemmata: the process guard of this realm is not the one lemmata installed');
  }
}

// The fast-check precompute (see FC_PINS), after the process guard, through the originals captured before it.
if (FCX !== null) {
  for (let i = 0; i < FC_PINS.length; i++) {
    const row = FC_PINS[i];
    add(FC_TABLE, freeze({ __proto__: null, key: norm(row.base, FOLD, h), base: row.base, entry: fastCheckPinned(row) }));
  }
}

const copyList = (from, to) => { for (let i = 0; i < from.length; i++) add(to, from[i]); };
const locked = new WeakMap();
const mine = new WeakSet();
function lockedMeta() { return wmGet(locked, this); }
const refuse = (why) => { throw new CapturedError('lemmata: ' + why + '; its witness records are not counted'); };
// Hooks declare no parameters: Vitest 3 and 5 parse a hook's first parameter for fixtures and throw on a plain name
// when the repo registers fixtures. The file-level hook gets the file as its last argument (Vitest 2/3: (suite); 5:
// (fileContext, suite)). The runner hands each hook test.context, an own data property it creates at collection
// (writable and configurable: the task literal already has a context key) whose value's task is that test.
// Before any test body of the file runs, every test must still have that shape; if any does not (code at collection
// wrapped Object.defineProperty, e.g. a getter redirecting hooks to a sibling's context), nothing in the file is
// sealed and every test's beforeEach refuses. Otherwise both links are sealed (non-writable, non-configurable):
// task.context -> ctx and ctx.task -> task, with a one-to-one ctx -> task entry, so no test can redirect another's
// hooks or point a context at a decoy.
const sealed = new WeakMap();
const collect = (t, out) => {
  if (hasOwn(t, 'tasks')) { const tasks = t.tasks; for (let i = 0; i < tasks.length; i++) if (!collect(tasks[i], out)) return false; return true; }
  const d = getOwnPropertyDescriptor(t, 'context');
  if (d === undefined || !hasOwn(d, 'value')) return false;
  const ctx = d.value;
  if (ctx == null || ctx.task !== t || wmGet(sealed, ctx) !== undefined) return false;
  out[out.length] = t;
  return true;
};
const fixed = (value) => ({ __proto__: null, value, writable: false, configurable: false });
// A fresh frozen token mapped to ctx (one per attempt or call; see tokens).
function tokenFor(ctx) {
  const token = freeze({ __proto__: null });
  wmSet(tokens, token, ctx);
  return token;
}
// CHANNEL 'wrap': the test's own function, run inside als.run with a token of its sealed context. Only the body carries
// it (the hooks run outside the function); the beforeEach still decides which test is active.
function wrapTestFn(task, ctx) {
  const fn = SUITE_GET_FN(task);
  // No function to wrap (or a getter-shaped surprise): this test keeps the fallback (the most recently started test).
  if (typeof fn !== 'function') return;
  SUITE_SET_FN(task, function () {
    const self = this;
    const args = arguments;
    return alsRun(alsStore, tokenFor(ctx), () => reflectApply(fn, self, args));
  });
}
beforeAll(function () {
  const file = arguments[arguments.length - 1];
  guarded(() => {
    const tasks = [];
    if (!collect(file, tasks)) return;
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const ctx = getOwnPropertyDescriptor(task, 'context').value;
      defineProperty(task, 'context', fixed(ctx));
      defineProperty(ctx, 'task', fixed(task));
      wmSet(sealed, ctx, task);
    }
    if (CHANNEL !== 'wrap') return;
    for (let i = 0; i < tasks.length; i++) {
      try {
        wrapTestFn(tasks[i], getOwnPropertyDescriptor(tasks[i], 'context').value);
      } catch (err) {
        // this test's calls fall back to the most recently started test
      }
    }
  });
});
// CHANNEL 'around': the test's hooks and body (each attempt) run inside als.run with a token of the context vitest
// passes. Declares no parameters (vitest parses an around hook's context parameter for fixtures): runTest is
// arguments[0], the context arguments[1]. The context is only a WeakMap key here; owner() accepts its token only while
// the beforeEach (which checks the sealed links) has it active.
if (CHANNEL === 'around') {
  AROUND_EACH(function () {
    const runTest = arguments[0];
    const ctx = arguments[1];
    const token = guarded(() => (ctx !== null && typeof ctx === 'object' ? tokenFor(ctx) : null));
    return token === null ? runTest() : alsRun(alsStore, token, runTest);
  });
}
// The task is captured before the test file's hooks and body run (setup-file hooks come first under 'stack'), keyed by
// the context object both hooks receive (concurrent tests each keep their own); the afterEach locks that task.
const captured = new WeakMap();
beforeEach(function () {
  const ctx = arguments[0];
  guarded(() => {
    const owner = wmGet(sealed, ctx);
    if (owner === undefined) refuse('the test context was not sealed before the tests ran (or the file tampered with test contexts)');
    const d = getOwnPropertyDescriptor(ctx, 'task');
    const c = getOwnPropertyDescriptor(owner, 'context');
    if (d === undefined || !hasOwn(d, 'value') || d.writable !== false || d.configurable !== false || d.value !== owner) refuse('the test context task was replaced');
    if (c === undefined || !hasOwn(c, 'value') || c.writable !== false || c.configurable !== false || c.value !== ctx) refuse('the test task context was replaced');
    wmSet(captured, ctx, d.value);
    // Each attempt (retries reuse the context) starts with empty lists.
    const st = { __proto__: null, records: [], refusals: [], file: null, rawFile: null };
    // Read through descriptors: an accessor would run test code from this file's frames (the registrar refuses it
    // anyway while busy; this keeps setup-file code from calling test code at all here).
    const fd = getOwnPropertyDescriptor(d.value, 'file');
    const file = fd !== undefined && hasOwn(fd, 'value') ? fd.value : undefined;
    const pd = file !== null && typeof file === 'object' ? getOwnPropertyDescriptor(file, 'filepath') : undefined;
    const fp = pd !== undefined && hasOwn(pd, 'value') ? pd.value : undefined;
    if (typeof fp === 'string') {
      st.file = norm(fp, FOLD, h);
      st.rawFile = fp;
    }
    wmSet(states, ctx, st);
    drop(ctx);
    add(active, ctx);
    // CHANNEL 'enter': enter this test's token into its async context: its body (awaits, timers, promises) carries it,
    // unless a repo setup file's beforeEach made this hook run in a continuation of the hook runner.
    if (CHANNEL === 'enter') {
      try {
        alsEnter(alsStore, tokenFor(ctx));
      } catch (err) {
        // the channel failed for this test: its calls fall back to the most recently started test
      }
    }
  });
});
afterEach(function () {
  const ctx = arguments[0];
  guarded(() => {
    const task = wmGet(captured, ctx);
    const st = wmGet(states, ctx);
    drop(ctx);
    seen = fileRefusals.length;
    // Without the task captured before the test ran there is nothing to lock: refuse as is.
    if (task === undefined) refuse('the test context task was replaced during the test');
    // Tampering found here is refused only after the meta value is stored and locked, with a tampered refusal added, so
    // it reaches the host's witnessRefusals (caller null: it taints every rule). Storing and locking use only intrinsics
    // captured at load, so a replaced built-in does not stop them.
    let tamper = null;
    const bad = changed();
    if (bad !== null) tamper = 'a built-in was replaced during the test (' + bad + ')';
    else if (ctx.task !== task) tamper = 'the test context task was replaced during the test';
    if (tamper === null) {
      const sd = getOwnPropertyDescriptor(globalThis, SINK);
      if (DISPATCH !== null && (sd === undefined || !hasOwn(sd, 'value') || sd.value !== DISPATCH)) tamper = 'the witness sink was replaced';
      else if (st === undefined) tamper = 'the test has no witness state';
    }
    // A meta the test made unreadable (a throwing getter) is replaced by ours alone, still locked, and the test fails.
    let base = null;
    try {
      base = { ...task.meta };
    } catch (err) {
      base = null;
      if (tamper === null) tamper = 'task.meta could not be read';
    }
    const records = [];
    const refusals = [];
    copyList(fileRefusals, refusals);
    if (st !== undefined) {
      copyList(st.records, records);
      copyList(st.refusals, refusals);
    }
    if (tamper !== null) add(refusals, freeze({ __proto__: null, why: 'tampered', caller: null }));
    const value = freeze({ __proto__: null, records: freeze(records), refusals: freeze(refusals) });
    const m = freeze(base === null ? { [RUN_KEY]: value } : { ...base, [RUN_KEY]: value });
    wmSet(locked, task, m);
    const md = getOwnPropertyDescriptor(task, 'meta');
    if (wsHas(mine, task)) {
      if (md === undefined || md.get !== lockedMeta || md.configurable !== false) refuse('task.meta was redefined after lemmata locked it');
    } else {
      if (md !== undefined && md.get === lockedMeta) refuse('task.meta carries a getter lemmata did not install on this task');
      defineProperty(task, 'meta', { __proto__: null, get: lockedMeta, enumerable: true, configurable: false });
      wsAdd(mine, task);
    }
    if (tamper !== null) refuse(tamper);
    if (refusals.length > 0) {
      const first = refusals[0];
      throw new CapturedError('lemmata: witness refused (' + first.why + ')' + (first.caller !== null ? ' at ' + first.caller : '') + '; its witness records are not counted');
    }
  });
});
// Setup-file hooks register before the test file's, so under hooks: 'stack' this runs after the file's own: a
// refusal that arrived after the file's last afterEach (a timer, an unawaited promise, the file's own after-all
// hooks) errors the run.
afterAll(function () {
  guarded(() => {
    if (fileRefusals.length > seen) {
      throw new CapturedError('lemmata: witness refused (' + fileRefusals[fileRefusals.length - 1].why + ') outside the tests of this file');
    }
  });
});
`;
}

/** Comparable identity for a file path: absolute, symlinks resolved, case-folded on Windows. */
export function fileKey(p: string): string {
  let abs = path.resolve(p);
  try {
    abs = realpathSync.native(abs);
  } catch {
    // keep the resolved path when the file cannot be resolved
  }
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

const GUARD_HINTS: Partial<Record<GuardRefusal['why'], string>> = {
  outside:
    'outside: a module resolved outside the repo root, e.g. a dependency found in a node_modules of a parent folder (a worktree nested inside another checkout); run from a checkout that is not inside another repo, or install the dependency in this one',
};

/**
 * The error for a run that wrote no JSON report. Guard refusals come first: a refused import (e.g. a test-runner
 * dependency resolved outside the root) can stop a pool from starting, and the stderr then only shows the runner's
 * own fallback error. Refused ids are never printed (the stderr is already redacted the same way).
 */
export function noReportMessage(stderr: string, refusals: GuardRefusal[]): string {
  const head = 'vitest produced no JSON report';
  const tail = stderr ? `: ${clip(stderr, 500)}` : '';
  if (refusals.length === 0) return head + tail;
  const lines = refusals.map((g) => `  ${g.importer ?? '(unknown importer)'} -> ${g.why}`);
  const hints = [...new Set(refusals.map((g) => GUARD_HINTS[g.why]).filter((h): h is string => h !== undefined))];
  const n = refusals.length;
  return [
    `${head}; the import guard refused ${n} import${n === 1 ? '' : 's'} in this run, which can make vitest fail to start:`,
    ...lines,
    ...hints.map((h) => `  ${h}`),
    `vitest output${tail || ': (none)'}`,
  ].join(NL);
}

export const clip = (s: string, n = 2000): string => {
  const t = s.replace(ANSI, '').trim();
  return t.length > n ? t.slice(0, n) + '...' : t;
};

// Chai's and node:assert's AssertionError (the latter as "AssertionError [ERR_ASSERTION]").
const ASSERTION = /^\s*AssertionError\b/;

// Vitest labels these "Unhandled Error/Rejection" or, for timer-thrown errors, "Uncaught Exception".
const UNHANDLED = /Unhandled (Error|Rejection)|unhandled error|Uncaught Exception/i;

/** Maps a vitest JSON report to outcomes, and to load failures for failed files with zero assertions. */
export function reportOutcomes(
  json: VitestJson,
  rel: (n: string) => string,
  scrub: (text: string) => string = (t) => t,
): { broken: NonNullable<VitestJson['testResults']>; loadFailures: RunResult['loadFailures']; outcomes: TestOutcome[] } {
  const results = json.testResults ?? [];
  const broken = results.filter((tr) => tr.status === 'failed' && (tr.assertionResults ?? []).length === 0);
  const loadFailures = broken.map((tr) => ({
    file: rel(tr.name),
    message: clip(scrub(tr.message || 'failed to load')),
  }));
  const outcomes: TestOutcome[] = [];
  for (const tr of results) {
    const file = rel(tr.name);
    for (const a of tr.assertionResults ?? []) {
      const name = a.fullName ?? a.title ?? '';
      const o: TestOutcome = { file, name, status: mapStatus(a.status), ruleIds: extractRuleIds(name) };
      if (o.status === 'fail') {
        const m = a.failureMessages?.[0];
        if (m) o.message = clip(scrub(m), 1500);
        // The JSON report has no error type field; the message starts with the error's name.
        o.assertion = m !== undefined && ASSERTION.test(m.replace(ANSI, ''));
      }
      outcomes.push(o);
    }
  }
  return { broken, loadFailures, outcomes };
}

export const vitestAdapter: LanguageAdapter = {
  name: 'vitest',
  typecheck,
  runMutation: runStryker,
  runTests: (root, files, opts) => runTestsWith(runVitest, root, files, opts),
  // Loaded when needed: links.ts builds on this module.
  runLinks: async (root, jobs, opts) => (await import('./links.js')).runLinks(root, jobs, opts),
};

/** An unhandled error in a failed run's stderr, starting at the error block so a long failing-test report before it cannot clip it away. */
export function unhandledErrors(stderr: string, runFailed: boolean): string[] {
  const hit = runFailed ? UNHANDLED.exec(stderr) : null;
  return hit ? [clip(stderr.slice(hit.index))] : [];
}

/** The pool could not start a worker (miniflare port flake); nothing about the evidence is wrong. */
const POOL_START_FAILURE = /Failed to start cloudflare-pool worker/;

class NoTestFailedError extends AdapterError {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/** The report has no entry for a requested file: in the Workers pool a worker can drop a file without an error. */
class MissingResultsError extends AdapterError {}

/** Meta mode: a run that failed this way says nothing about the evidence, so it is retried once. */
const retryable = (e: unknown): boolean =>
  (e instanceof NoTestFailedError && POOL_START_FAILURE.test(e.stderr)) || e instanceof MissingResultsError;

type RunVitestFn =(root: string, entry: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<VitestRun>;

const escapeRe = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces every refused id (and its separator and query-less variants) in a text with `<refused import>`. */
function redactor(ids: string[]): (text: string) => string {
  const variants = new Set<string>();
  for (const id of ids) {
    for (const v of [id, id.replace(/[?#].*$/, '')]) {
      variants.add(v);
      variants.add(v.replace(/\\/g, '/'));
      variants.add(v.replace(/\//g, '\\'));
      variants.add(v.replace(/\\/g, '\\\\'));
    }
  }
  const list = [...variants].filter((v) => v.length > 1).sort((a, b) => b.length - a.length);
  if (list.length === 0) return (t) => t;
  const re = new RegExp(list.map(escapeRe).join('|'), 'gi');
  return (t) => t.replace(re, '<refused import>');
}

/**
 * The guard's JSON-lines log: whether it holds the start line the plugin writes with this run's key when it first
 * handles an import, and the refusals (importers under the root made repo-relative; with `guardRoot`, importers under it
 * keep their `..` path). A missing or unreadable log has no start line.
 */
function readGuardLog(file: string, root: string, runKey: string, guardRoot?: string): { alive: boolean; refusals: GuardRefusal[] } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { alive: false, refusals: [] };
  }
  let alive = false;
  const out: GuardRefusal[] = [];
  for (const line of text.split(NL)) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      if (raw !== null && typeof raw === 'object' && 'alive' in raw) {
        if (raw.alive === runKey) alive = true;
        continue;
      }
      const g = raw as GuardRefusal;
      let importer: string | null = null;
      if (typeof g.importer === 'string') {
        importer = relativeWithin(path.resolve(root), path.resolve(g.importer.replace(/[?#].*$/, '')), guardRoot === undefined ? undefined : path.resolve(guardRoot));
      }
      out.push({ importer, id: String(g.id), why: g.why });
    } catch {
      // a torn line is skipped
    }
  }
  return { alive, refusals: out };
}

const WORKSPACE_FILES = ['vitest.workspace', 'vitest.projects'].flatMap((n) => ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'].map((e) => n + e));

/** The words the generated config throws with (and the host's error repeats) when a project cannot be sandboxed. */
const UNSANDBOXED = 'the permission model cannot be applied to';

/** How to fix a project config the permission model cannot reach. */
const UNSANDBOXED_FIX =
  'inline each project config in the vitest config (test.projects / test.workspace entries as objects, no globs, paths, functions or vitest.workspace file), so lemmata can run its test processes under the permission model';

/** A vitest workspace file in the root: its projects load their own configs, which the wrapper cannot rewrite. */
function workspaceFiles(root: string): string[] {
  return WORKSPACE_FILES.filter((f) => existsSync(path.join(root, f)));
}

/** What the generated config wrote to its notes file (project configs it could not sandbox); empty when none. */
function sandboxNotes(notesFile: string): string[] {
  try {
    return readFileSync(notesFile, 'utf8')
      .split(NL)
      .map((l) => l.trim())
      .filter((l) => l !== '');
  } catch {
    return [];
  }
}

/**
 * Meta mode retries once when the Workers pool failed to start a worker and no test failed, or when the report is
 * missing a requested file.
 */
export async function runTestsWith(
  run: RunVitestFn,
  root: string,
  files: string[],
  opts?: Parameters<LanguageAdapter['runTests']>[2],
): Promise<RunResult> {
  try {
    return await runTestsOnce(run, root, files, opts);
  } catch (e) {
    if (opts?.witness !== 'meta' || !retryable(e)) throw e;
  }
  try {
    return await runTestsOnce(run, root, files, opts);
  } catch (e) {
    if (retryable(e)) {
      throw new AdapterError(`${(e as Error).message}${NL}(retried once after a Workers pool failure)`);
    }
    throw e;
  }
}

async function runTestsOnce(
  run: RunVitestFn,
  root: string,
  files: string[],
  opts?: Parameters<LanguageAdapter['runTests']>[2],
): Promise<RunResult> {
  {
    if (files.length === 0) return { outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() };
    if (opts?.vitestConfig && !existsSync(path.resolve(root, opts.vitestConfig))) {
      throw new AdapterError(`verify.vitestConfig not found: ${opts.vitestConfig}`);
    }
    const entry = resolveEntry(root);
    const tmp = mkdtempSync(path.join(tmpdir(), 'lemmata-'));
    // The only directory the test processes may write (besides evidence.permissions.allowWrite), and their os.tmpdir():
    // a sibling of the run dir, never containing it, so tests cannot touch the report, the guard log or the notes.
    const scratch = opts?.witness === 'meta' ? null : mkdtempSync(path.join(tmpdir(), 'lemmata-scratch-'));
    const notesFile = path.join(tmp, 'sandbox-notes.txt');
    const reportFile = path.join(tmp, 'report.json');
    const guardLog = path.join(tmp, 'guard.jsonl');
    const meta = opts?.witness === 'meta';
    const runKey = 'lemmata_' + randomBytes(12).toString('hex');
    // A separate key for the guard's start line, fresh per run: a log left by another run cannot pass for this one.
    const guardKey = 'lemmata_guard_' + randomBytes(12).toString('hex');
    const abs = files.map((f) => path.resolve(root, f));
    const requested = new Set(abs.map(fileKey));
    // In the root so the repo config's relative imports and node_modules resolve as they do for vitest.
    const configFile = path.join(root, `.lemmata-vitest-${path.basename(tmp)}.config.mjs`);
    const setupName = `.lemmata-setup-${path.basename(tmp)}.mjs`;
    const setupPath = path.join(root, setupName);
    const removeTemp = (): void => {
      rmSync(configFile, { force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(setupPath, { force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(tmp, { recursive: true, force: true });
      if (scratch !== null) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    };
    // Ctrl+C or a kill mid-run must not leave the wrapper config (it includes the evidence files) in the root.
    const release = cleanupOnInterrupt(removeTemp);
    try {
      // Both modes record through the setup-file sink. Only file mode (a Node pool) has the builtins the runtime needs
      // to check that checkProperty got the real fast-check; workerd has none.
      writeFileSync(setupPath, setupFileSource(runKey, { sink: setupPath, evidence: abs, runtime: runtimeFiles(), fcIdentity: !meta, rawFrames: true, allowBuiltins: opts?.allowBuiltins ?? [], host: meta ? 'unknown' : 'node', fcPins: meta ? [] : fastCheckPins([...abs, path.join(root, 'package.json')]) }));
      const guard = await guardSettings(root, {
        evidenceDir: opts?.evidenceDir,
        buildOutputs: opts?.buildOutputs,
        logFile: guardLog,
        runKey: guardKey,
        guardRoot: opts?.guardRoot,
      });
      // File mode runs in a Node pool: its test processes get Node's permission model (meta mode is the Workers pool,
      // where tests run in workerd and the host process stays unrestricted).
      const execArgv = scratch === null ? null : permissionExecArgv({ root, scratch, permissions: opts?.permissions });
      // Only a vitest whose execArgv shape is known gets the flags; anything else is refused (no fail-open shape guess).
      const permission =
        execArgv === null || scratch === null ? null : { execArgv, vitestMajor: supportedVitestMajor(vitestMajor(root)), env: scratchEnv(scratch), notesFile };
      // A workspace file's projects load their own configs: refuse before anything runs.
      const ws = permission === null ? [] : workspaceFiles(root);
      if (ws.length > 0) throw new AdapterError(`${UNSANDBOXED}: ${ws.join(', ')} (its projects load their own configs); ${UNSANDBOXED_FIX}`);
      writeFileSync(configFile, wrapperConfig(root, files, { userConfig: opts?.vitestConfig, guard, setupFile: setupName, permission }));
      // The forks inherit vitest's env: NODE_OPTIONS loses anything touching the permission model (our own
      // --disable-sigusr1 is added after).
      const env = withSigusr1Disabled(withNodeOptionsKept(snapshotSafeEnv({ ...(opts?.env ?? process.env), NO_COLOR: '1', FORCE_COLOR: '0' })));
      const vr = await run(
        root,
        entry,
        // No `--`: vitest ignores filters placed after it. Absolute paths never start with '-'.
        // The dot reporter is there only so unhandled errors get printed to stderr.
        [
          'run',
          `--config=${configFile}`,
          '--reporter=json',
          '--reporter=dot',
          `--outputFile.json=${reportFile}`,
          ...abs,
        ],
        env,
        opts?.timeoutMs,
      );
      // Fail closed: the generated config threw before any test ran when it could not sandbox a project config.
      const unsandboxed = permission === null ? [] : sandboxNotes(notesFile);
      if (unsandboxed.length > 0) throw new AdapterError(`${UNSANDBOXED}: ${unsandboxed.join('; ')}; ${UNSANDBOXED_FIX}`);
      const { alive, refusals } = readGuardLog(guardLog, root, guardKey, opts?.guardRoot);
      const scrub = redactor(refusals.map((g) => g.id));
      const stderr = scrub(vr.stderr);
      if (!existsSync(reportFile)) {
        throw new AdapterError(noReportMessage(stderr, refusals));
      }
      let json: VitestJson;
      try {
        json = JSON.parse(readFileSync(reportFile, 'utf8')) as VitestJson;
      } catch (e) {
        throw new AdapterError(`vitest JSON report unreadable: ${(e as Error).message}`);
      }
      if (!Array.isArray(json.testResults)) throw new AdapterError('vitest JSON report has no testResults');
      // "No refusals" must not be read from a run the guard never saw (a repo config whose projects drop the root
      // plugins, a log the guard could not write): every evidence file is loaded through it, so it must have started.
      if (!alive) {
        const msg = 'the import guard did not load in this run';
        // A Workers pool worker that failed to start never loaded a module, so no start line is expected: keep the
        // error retryable (runTestsWith retries a pool start failure once in meta mode).
        if (POOL_START_FAILURE.test(vr.stderr)) throw new NoTestFailedError(`${msg}${NL}${clip(stderr)}`, vr.stderr);
        throw new AdapterError(msg);
      }
      const rel = (n: string) => path.relative(root, n).split(path.sep).join('/');
      // Positional args are filters, not an allow-list: any extra file that ran could have
      // produced outcomes or (run-global) witnesses, so fail closed.
      const extra = json.testResults.filter((tr) => !requested.has(fileKey(tr.name)));
      if (extra.length > 0) {
        throw new AdapterError(
          `vitest ran files outside the evidence set: ${extra.map((tr) => rel(tr.name)).join(', ')}`,
        );
      }
      const seen = new Set(json.testResults.map((tr) => fileKey(tr.name)));
      const missing = files.filter((f) => !seen.has(fileKey(path.resolve(root, f))));
      if (missing.length > 0) {
        throw new MissingResultsError(`vitest did not report results for: ${missing.join(', ')}`);
      }
      const { broken, loadFailures, outcomes } = reportOutcomes(json, rel, scrub);
      // A failed run with no failing test means something else broke (unhandled errors,
      // suite-level failures); the outcomes cannot be trusted.
      const runFailed = vr.code !== 0 || json.success === false || (json.numFailedTestSuites ?? 0) > 0;
      // Load failures explain the failed run only when no other suite failed (e.g. a throwing afterAll).
      const unexplainedSuiteFailure = json.testResults.some((tr) => tr.status === 'failed' && !broken.includes(tr));
      if (runFailed && (loadFailures.length === 0 || unexplainedSuiteFailure) && !outcomes.some((o) => o.status === 'fail')) {
        const suiteMsgs = json.testResults
          .filter((tr) => tr.status === 'failed' && tr.message)
          .map((tr) => `${rel(tr.name)}: ${scrub(tr.message ?? '')}`);
        const detail = [...suiteMsgs, clip(stderr)].filter(Boolean).join(NL);
        throw new NoTestFailedError(`vitest run failed (exit ${vr.code}) but no test failed${detail ? ':' + NL + detail : ''}`, vr.stderr);
      }
      // A test also failed, so the run is not rejected above; an unhandled error elsewhere
      // must still not be masked by that failure.
      const runErrors = unhandledErrors(stderr, runFailed);
      // Count a witness only when it was called from one of the requested evidence files, and keep
      // the caller so grading can require it to be one of the rule's own test files.
      const relByKey = new Map(files.map((f) => [fileKey(path.resolve(root, f)), rel(path.resolve(root, f))]));
      const callerRel = (caller: string): string | undefined => (caller ? relByKey.get(fileKey(caller)) : undefined);
      const tally = readMetaRecords(json, runKey, callerRel, root, opts?.guardRoot);
      const { witnessed, properties } = tally;
      return {
        outcomes,
        witnessed,
        runErrors,
        loadFailures,
        properties,
        ...(refusals.length > 0 ? { guardRefusals: refusals } : {}),
        ...(tally.refusals.length > 0 ? { witnessRefusals: tally.refusals } : {}),
      };
    } finally {
      try {
        removeTemp();
      } finally {
        release();
      }
    }
  }
}
