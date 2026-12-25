import { createRequire } from 'node:module';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { AdapterError, MutationUnavailableError, StrykerRunError, type FirstRun, type Mutant } from './types.js';

export type { FirstRun } from './types.js';
import { snapshotSafeEnv, vitestMajor, wrapperConfig } from './vitest.js';

const HINT = 'pnpm add -D @stryker-mutator/core @stryker-mutator/vitest-runner';

function resolveStryker(root: string): string {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkgPath = req.resolve('@stryker-mutator/core/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin?: string | Record<string, string> };
    const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.stryker;
    if (!rel) throw new Error('package.json has no bin');
    const entry = path.resolve(path.dirname(pkgPath), rel);
    if (!existsSync(entry)) throw new Error(`missing ${entry}`);
    // The vitest runner is a plugin Stryker loads by name; check it is installed too.
    req.resolve('@stryker-mutator/vitest-runner/package.json');
    return entry;
  } catch (e) {
    throw new AdapterError(
      `@stryker-mutator/core or @stryker-mutator/vitest-runner not found in ${root} (${(e as Error).message}); install them in the target repo (${HINT})`,
    );
  }
}

/**
 * vitest 5 joins the names of a test's describes in another way. A runner before 10.1 (10.1.0 was never published) then
 * finds no test inside a describe, runs none, and reports every mutant as survived: good tests would score 0.
 */
function refuseBlindRunner(root: string): void {
  const vitest = vitestMajor(root);
  if (vitest === null || vitest < 5) return;
  let version: string;
  try {
    const req = createRequire(path.join(root, 'package.json'));
    version = String((JSON.parse(readFileSync(req.resolve('@stryker-mutator/vitest-runner/package.json'), 'utf8')) as { version?: unknown }).version);
  } catch {
    return;
  }
  const [, major, minor] = /^(\d+)\.(\d+)\./.exec(version) ?? [];
  if (major === undefined || Number(major) > 10 || (Number(major) === 10 && Number(minor) >= 1)) return;
  throw new AdapterError(
    `@stryker-mutator/vitest-runner ${version} cannot find tests by name in vitest ${vitest}, so every mutant would count as survived; install 10.1.1 or later in the target repo (pnpm add -D @stryker-mutator/core@^10.1.1 @stryker-mutator/vitest-runner@^10.1.1)`,
  );
}

type Report = {
  files?: Record<
    string,
    {
      mutants?: {
        status: string;
        location?: { start?: { line?: number; column?: number }; end?: { line?: number; column?: number } };
        mutatorName?: string;
        replacement?: string;
        coveredBy?: string[];
        killedBy?: string[];
      }[];
    }
  >;
  testFiles?: Record<string, { tests?: { id: string; name: string }[] }>;
};

const STATUSES = new Set(['Killed', 'Survived', 'Timeout', 'NoCoverage', 'CompileError', 'RuntimeError', 'Ignored']);
const clip = (s: string, n = 1500): string => (s.trim().length > n ? s.trim().slice(-n) : s.trim());
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

/**
 * The part of a failed Stryker run's output worth showing: from the first ERROR line (where Stryker logs the initial
 * test run's failing tests and their errors) plus the tail (the final `Error: ...`), so a long log in between cannot
 * clip the cause away. Without an ERROR line: the tail only.
 */
export function strykerFailureDetail(out: string, n = 1500): string {
  const text = out.replace(ANSI, '').trim();
  const at = text.search(/^.*\bERROR\b/m);
  if (at < 0) return clip(text, n);
  if (text.length - at <= 2 * n) return text.slice(at);
  return `${text.slice(at, at + n).trimEnd()}\n[...]\n${clip(text, n)}`;
}

export const STRYKER_TIMEOUT_MS = 15 * 60_000;
/** Stryker `ignorePatterns` (gitignore style, `/` = repo root): never copied into its sandbox. */
export const STRYKER_IGNORE = ['/.claude/worktrees', '/.worktrees'];
export const STRYKER_KILL_GRACE_MS = 3000;
export const TASKKILL_TIMEOUT_MS = 10_000;

/**
 * Major version of the `typescript` the repo resolves, or undefined when it has none. From 7 on, runStryker skips
 * Stryker's tsconfig rewrite (it calls `ts.parseConfigFileTextToJson`, which TypeScript 7 removed).
 */
export function typescriptMajor(root: string): number | undefined {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkg = JSON.parse(readFileSync(req.resolve('typescript/package.json'), 'utf8')) as { version?: string };
    const major = Number.parseInt(String(pkg.version ?? ''), 10);
    return Number.isNaN(major) ? undefined : major;
  } catch {
    return undefined;
  }
}

/**
 * `{ pool: 'forks' }` when the repo's @stryker-mutator/vitest-runner has a `vitest.pool` option (10.x; its default is
 * `threads`, which overrides the repo's own pool), else `{}` (9.x has no such option and always runs threads). Forks is vitest's own default since 2.0; in worker threads native addons (a real
 * repo's better-sqlite3) crashed the Stryker test runner (0xC0000005, live 2026-11-24).
 */
export function strykerPoolOption(root: string): { pool?: 'forks' } {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkgDir = path.dirname(req.resolve('@stryker-mutator/vitest-runner/package.json'));
    const schema = JSON.parse(readFileSync(path.join(pkgDir, 'dist/schema/vitest-runner-options.json'), 'utf8')) as {
      properties?: { vitest?: { properties?: { pool?: { enum?: string[] } } } };
    };
    return schema.properties?.vitest?.properties?.pool?.enum?.includes('forks') ? { pool: 'forks' } : {};
  } catch {
    return {};
  }
}

/** A tsconfig name no repo has: Stryker finds no such file and leaves the repo's tsconfig alone (TypeScript 7). */
const NO_TSCONFIG = '.lemmata-no-tsconfig.json';

// Anchored on Stryker's logger names, so a test printing the same words does not count.
const DRY_RUN = /\bDryRunExecutor\b.*?Initial test run succeeded\. Ran (\d+) tests? in [^(]*\(net ([\d.]+) ms, overhead ([\d.]+) ms\)/;
const INSTRUMENTED = /\bInstrumenter\b.*?Instrumented \d+ source file\(s\) with (\d+) mutant\(s\)/;
/** A partial line longer than this is not a Stryker log line: dropped, so the buffer stays bounded. */
const MAX_PENDING = 64 * 1024;

/** Reads Stryker's log line by line; `line` returns the first run once its dry-run line is seen. */
function firstRunReader(): { line: (l: string) => FirstRun | null } {
  let mutants: number | null = null;
  return {
    line: (l) => {
      const inst = INSTRUMENTED.exec(l);
      if (inst) mutants = (mutants ?? 0) + Number(inst[1]);
      const m = DRY_RUN.exec(l);
      return m ? { mutants, tests: Number(m[1]), netMs: Number(m[2]), overheadMs: Number(m[3]) } : null;
    },
  };
}

/** The first run from Stryker's log so far; null until its dry-run line is complete. */
export function parseFirstRun(text: string): FirstRun | null {
  const reader = firstRunReader();
  for (const l of text.split('\n')) {
    const r = reader.line(l);
    if (r) return r;
  }
  return null;
}

/**
 * Watches Stryker's output and calls `onFirstRun` once, as soon as the dry-run line is complete. Each output stream
 * gets its own `stream()` sink (its own partial line), so stderr written between two halves of a stdout line does not
 * hide it. Only the current partial line is kept, and nothing once the line was seen. A line is read once its newline
 * arrives; Stryker always logs more after the dry run, so a last line without one is not flushed.
 */
export function watchFirstRun(onFirstRun: (r: FirstRun) => void): { stream: () => (chunk: string) => void } {
  const reader = firstRunReader();
  let done = false;
  return {
    stream: () => {
      let pending = '';
      return (chunk) => {
        if (done) return;
        const lines = (pending + chunk).split('\n');
        pending = lines.pop()!;
        if (pending.length > MAX_PENDING) pending = '';
        for (const l of lines) {
          const r = reader.line(l);
          if (r === null) continue;
          done = true;
          try {
            onFirstRun(r);
          } catch {
            // Report only: a failing progress sink must never break (or orphan) the Stryker run it reports on.
          }
          return;
        }
      };
    },
  };
}

/** The Stryker options that do not depend on the run (no paths, no temp names): they decide what a score means. */
export function strykerStaticOptions(): Record<string, unknown> {
  return {
    testRunner: 'vitest',
    coverageAnalysis: 'perTest',
    // Without this Stryker stops at the first failing test and killedBy names only that test, so a rule whose
    // tests run after another rule's (or whose kills share a mutant) gets no credit for them.
    disableBail: true,
    // Static mutants (module-level constants) are re-run against every test; they swamp per-rule scoring.
    ignoreStatic: true,
    reporters: ['json'],
    plugins: ['@stryker-mutator/vitest-runner'],
  };
}

type KillDeps = {
  platform: NodeJS.Platform;
  spawnSync: typeof spawnSync;
  kill: (pid: number, signal: NodeJS.Signals) => void;
};
const realKillDeps = (): KillDeps => ({
  platform: process.platform,
  spawnSync,
  kill: (pid, signal) => process.kill(pid, signal),
});

/** Kill the child and everything it spawned (Stryker workers inherit its pipes). */
export function killTree(child: ChildProcess, deps: KillDeps = realKillDeps()): void {
  if (child.pid !== undefined) {
    try {
      if (deps.platform === 'win32') {
        // A hung or missing taskkill must not stop the direct kill below.
        deps.spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          timeout: TASKKILL_TIMEOUT_MS,
        });
      } else {
        // The child is detached into its own process group: the negative pid kills the whole group.
        deps.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      // fall through to the direct kill
    }
  }
  child.kill('SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
}

type SignalProc = Pick<NodeJS.Process, 'on' | 'off' | 'kill' | 'pid' | 'platform'>;
const FORWARDED = ['SIGINT', 'SIGTERM'] as const;

/**
 * On POSIX the Stryker child is detached into its own process group, so a Ctrl+C on lemmata never
 * reaches it. While it runs, kill its tree on SIGINT/SIGTERM, then re-raise the signal with our
 * handlers removed so the process ends the conventional way (128 + signal number). Returns a dispose
 * function. On Windows nothing is installed: the child is not detached and shares the console.
 */
export function forwardSignals(
  child: ChildProcess,
  deps: { proc?: SignalProc; killTree?: (c: ChildProcess) => void; cleanup?: () => void } = {},
): () => void {
  const proc = deps.proc ?? process;
  const kill = deps.killTree ?? ((c: ChildProcess) => killTree(c));
  if (proc.platform === 'win32') return () => {};
  const dispose = (): void => {
    for (const sig of FORWARDED) proc.off(sig, handler);
  };
  const handler = (sig: NodeJS.Signals): void => {
    dispose();
    try {
      kill(child);
    } finally {
      // The run's sandbox and configs: re-raising ends this process before runStryker's own cleanup would run.
      try {
        deps.cleanup?.();
      } finally {
        proc.kill(proc.pid, sig);
      }
    }
  };
  for (const sig of FORWARDED) proc.on(sig, handler);
  return dispose;
}

/**
 * A run's temp names are `lemmata-stryker-<host>-<pid>-<random>`: <host> tells this machine and OS from another one
 * sharing the checkout (Windows and WSL, a container and its host), whose pids are not in our process table.
 */
const RUN_STAMP = /lemmata-stryker-([0-9a-f]{8})-(\d+)-[^.]+/;
const LEFTOVER = new RegExp(
  `^(\\.stryker-tmp-lemmata-${RUN_STAMP.source}|\\.lemmata-vitest-${RUN_STAMP.source}\\.config\\.mjs|\\.lemmata-stryker-${RUN_STAMP.source}\\.conf\\.json)$`,
);
/** Younger leftovers are kept even when their pid looks dead: a pid namespace the host token cannot tell apart. */
const STALE_AFTER_MS = 3 * 60_000;

/** This machine and OS, as 8 hex digits. */
export function hostToken(): string {
  return createHash('sha1').update(`${hostname()}\u0000${process.platform}`).digest('hex').slice(0, 8);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes the sandbox and config files that a Stryker run killed too hard to clean up (Ctrl+C on Windows, SIGKILL,
 * power loss) left in the repo root. Only this host's runs are judged; a live run's files, and any younger than a few
 * minutes, are kept. Returns the names it removed.
 */
export function removeStaleStrykerFiles(
  root: string,
  deps: { alive?: (pid: number) => boolean; host?: string; now?: () => number } = {},
): string[] {
  const alive = deps.alive ?? isAlive;
  const host = deps.host ?? hostToken();
  const now = (deps.now ?? Date.now)();
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!LEFTOVER.test(name)) continue;
    const [, token, pidText] = RUN_STAMP.exec(name)!;
    const pid = Number(pidText);
    if (token !== host || pid === process.pid || alive(pid)) continue;
    const p = path.join(root, name);
    let mtime: number;
    try {
      mtime = statSync(p).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtime < STALE_AFTER_MS) continue;
    if (removeAll([p]).length === 0) removed.push(name);
  }
  return removed;
}

type Remove = (p: string, opts: { recursive: true; force: true; maxRetries: number; retryDelay: number }) => void;

/** Remove each path in order, each in its own try (Windows may hold files briefly); returns the ones left. */
export function removeAll(paths: string[], rm: Remove = rmSync): string[] {
  const left: string[] = [];
  for (const p of paths) {
    try {
      rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      left.push(p);
    }
  }
  return left;
}

export const CLEANUP_PATIENCE_MS = 30_000;

/**
 * removeAll, then again for what is left every `pauseMs` until nothing is left or `patienceMs` has passed. Right
 * after a timeout kill on Windows the sandbox stays locked for more than removeAll's own second of retries (live
 * 2026-11-24, a real repo: removable a moment later). Returns what is still left.
 */
export async function removeAllPatiently(
  paths: string[],
  opts: { rm?: Remove; patienceMs?: number; pauseMs?: number; now?: () => number } = {},
): Promise<string[]> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.patienceMs ?? CLEANUP_PATIENCE_MS);
  let left = removeAll(paths, opts.rm);
  while (left.length > 0 && now() < deadline) {
    await new Promise((r) => setTimeout(r, opts.pauseMs ?? 500));
    left = removeAll(left, opts.rm);
  }
  return left;
}

/** Map a Stryker JSON report to mutants (test ids -> names); fails closed without per-test coverage. */
export function parseStrykerReport(report: Report, rel: (f: string) => string): Mutant[] {
  if (!report.files) throw new AdapterError('stryker JSON report has no files');
  const names = new Map<string, string>();
  for (const tf of Object.values(report.testFiles ?? {})) for (const t of tf.tests ?? []) names.set(t.id, t.name);
  const nameOf = (id: string) => names.get(id) ?? id;
  const mutants: Mutant[] = [];
  let scored = 0;
  let withCoverage = 0;
  for (const [file, data] of Object.entries(report.files)) {
    for (const m of data.mutants ?? []) {
      if (!STATUSES.has(m.status)) throw new AdapterError(`stryker reported unknown mutant status: ${m.status}`);
      if (m.status !== 'NoCoverage' && m.status !== 'Ignored') {
        scored++;
        if ((m.coveredBy ?? []).length > 0) withCoverage++;
      }
      mutants.push({
        file: rel(file),
        line: m.location?.start?.line ?? 0,
        status: m.status as Mutant['status'],
        coveredBy: (m.coveredBy ?? []).map(nameOf),
        killedBy: (m.killedBy ?? []).map(nameOf),
        ...(m.location?.start?.column === undefined ? {} : { column: m.location.start.column }),
        ...(m.location?.end?.line === undefined ? {} : { endLine: m.location.end.line }),
        ...(m.location?.end?.column === undefined ? {} : { endColumn: m.location.end.column }),
        ...(m.mutatorName === undefined ? {} : { mutator: m.mutatorName }),
        ...(m.replacement === undefined ? {} : { replacement: m.replacement }),
      });
    }
  }
  if (!report.testFiles || (scored > 0 && withCoverage === 0)) {
    throw new AdapterError('Stryker report lacks per-test coverage (testFiles/coveredBy missing); cannot score rules');
  }
  return mutants;
}

/**
 * Runs Stryker with a generated vitest config that loads the repo's own config (`opts.vitestConfig`, else the detected
 * vitest/vite config) the way evidence runs do (`wrapperConfig`: setupFiles, globalSetup, aliases, plugins, pool, env),
 * with include narrowed to the evidence files (non-evidence tests never run) and `update: false`. Mutation runs get no
 * evidence sandbox, guard or witness setup file: they never count witnesses, they only decide which mutants die.
 */
export async function runStryker(
  root: string,
  opts: {
    mutate: string[];
    testFiles: string[];
    vitestConfig?: string | null;
    timeoutMs?: number;
    killGraceMs?: number;
    concurrency?: number;
    timeoutFactor?: number;
    ignore?: string[];
    /** Called once, as soon as Stryker's first (dry) run has finished. */
    onFirstRun?: (r: FirstRun) => void;
  },
): Promise<Mutant[]> {
  if (opts.mutate.length === 0 || opts.testFiles.length === 0) return [];
  const entry = resolveStryker(root);
  refuseBlindRunner(root);
  // Stryker (9.6, 10.1) rewrites the repo's tsconfig into its sandbox with ts.parseConfigFileTextToJson, which TS 7
  // removed. A tsconfigFile that does not exist makes it skip that rewrite; vitest does not need the rewritten file.
  const tsMajor = typescriptMajor(root);
  const skipTsconfigRewrite = tsMajor !== undefined && tsMajor >= 7 ? { tsconfigFile: NO_TSCONFIG } : {};
  // Leftovers of earlier runs that were killed too hard to clean up; a live run's are kept.
  removeStaleStrykerFiles(root);
  const tmp = mkdtempSync(path.join(tmpdir(), `lemmata-stryker-${hostToken()}-${process.pid}-`));
  const stamp = path.basename(tmp);
  const tempDirName = `.stryker-tmp-lemmata-${stamp}`;
  const reportFile = path.join(tmp, 'report.json');
  // Config files live in the root so relative paths and node_modules resolution match the target repo.
  const vitestCfg = path.join(root, `.lemmata-vitest-${stamp}.config.mjs`);
  const strykerCfg = path.join(root, `.lemmata-stryker-${stamp}.conf.json`);
  const rel = (f: string) => path.relative(root, path.resolve(root, f)).split(path.sep).join('/');
  const limit = opts.timeoutMs ?? STRYKER_TIMEOUT_MS;
  let mutants: Mutant[] | undefined;
  let failure: unknown;
  try {
    if (opts.vitestConfig && !existsSync(path.resolve(root, opts.vitestConfig))) {
      throw new AdapterError(`verify.vitestConfig not found: ${opts.vitestConfig}`);
    }
    writeFileSync(vitestCfg, wrapperConfig(root, opts.testFiles, { userConfig: opts.vitestConfig, pinDir: false }));
    writeFileSync(
      strykerCfg,
      JSON.stringify({
        ...strykerStaticOptions(),
        // A `file:start-end` line range keeps its range; only the file part is made repo-relative.
        mutate: opts.mutate.map((m) => {
          const range = /:\d+-\d+$/.exec(m)?.[0] ?? '';
          return rel(m.slice(0, m.length - range.length)) + range;
        }),
        // Not copied into Stryker's sandbox: agent worktrees are whole copies of the repo that no test needs (one real repo:
        // 23,216 files, read and copied for every rule's run). Outside strykerStaticOptions: it changes how long a run
        // takes, not what a score means, so it is not part of the cache key. verify.mutationIgnore adds to it (a large data
        // dir, one real repo: 1.7 GB, about 10 s per rule).
        ignorePatterns: [...STRYKER_IGNORE, ...(opts.ignore ?? [])],
        ...(opts.concurrency === undefined ? {} : { concurrency: opts.concurrency }),
        ...(opts.timeoutFactor === undefined ? {} : { timeoutFactor: opts.timeoutFactor }),
        vitest: { configFile: path.basename(vitestCfg), ...strykerPoolOption(root) },
        tempDirName,
        // Stryker's own initial-run limit (default 5 min) is shorter than slow evidence needs (one real repo: 11 min, serial);
        // our overall limit below is the one that applies.
        dryRunTimeoutMinutes: Math.max(1, Math.ceil(limit / 60_000)),
        jsonReporter: { fileName: reportFile },
        ...skipTsconfigRewrite,
      }),
    );
    const env: NodeJS.ProcessEnv = snapshotSafeEnv({ ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' });
    const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [entry, 'run', path.basename(strykerCfg)], {
        cwd: root,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Removed in settle, which every outcome (close, spawn error, timeout) goes through.
      const unforward = forwardSignals(child, { cleanup: () => void removeAll([path.join(root, tempDirName), vitestCfg, strykerCfg, tmp]) });
      let buf = '';
      const grace = opts.killGraceMs ?? STRYKER_KILL_GRACE_MS;
      let timedOut = false;
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        unforward();
        clearTimeout(timer);
        clearTimeout(graceTimer);
        fn();
      };
      // Unavailable, not a broken run: the candidates stay below L3 (mutation-unavailable:timeout) and verify goes on.
      const timeoutError = () =>
        new MutationUnavailableError('timeout', `stryker timed out after ${limit} ms and was killed`);
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        // Settle on exit/close, or after the grace period if neither ever fires.
        graceTimer = setTimeout(() => settle(() => reject(timeoutError())), grace);
      }, limit);
      const firstRun = opts.onFirstRun ? watchFirstRun(opts.onFirstRun) : null;
      const take = (watch: ((chunk: string) => void) | undefined) => (d: unknown): void => {
        const s = String(d);
        buf += s;
        watch?.(s);
      };
      child.stdout.on('data', take(firstRun?.stream()));
      child.stderr.on('data', take(firstRun?.stream()));
      child.on('error', (e) => settle(() => reject(new AdapterError(`failed to start stryker: ${e.message}`))));
      child.on('exit', () => {
        if (timedOut) settle(() => reject(timeoutError()));
      });
      child.on('close', (c) => {
        if (timedOut) settle(() => reject(timeoutError()));
        else settle(() => resolve({ code: c, out: buf }));
      });
    });
    if (code !== 0) throw new StrykerRunError(`stryker failed (exit ${code}): ${strykerFailureDetail(out)}`);
    let report: Report;
    try {
      report = JSON.parse(readFileSync(reportFile, 'utf8')) as Report;
    } catch (e) {
      throw new AdapterError(`stryker JSON report unreadable: ${(e as Error).message}`);
    }
    mutants = parseStrykerReport(report, rel);
  } catch (e) {
    failure = e;
  }
  // The sandbox first: it is the largest and the one most likely to hold files a moment longer.
  const left = await removeAllPatiently([path.join(root, tempDirName), vitestCfg, strykerCfg, tmp]);
  if (left.length > 0) {
    const cause = failure ? `${(failure as Error).message}; ` : '';
    throw new AdapterError(`${cause}could not remove Stryker leftovers: ${left.join(', ')}`);
  }
  if (failure !== undefined) throw failure;
  return mutants!;
}
