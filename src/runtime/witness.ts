/**
 * Node builtins are loaded lazily, never as top-level imports: in the Cloudflare Workers vitest pool
 * (meta mode) this module must load in workerd, where `node:fs` and friends are unavailable or unwanted.
 * `process.getBuiltinModule` needs Node >= 20.16. The process object, its `getBuiltinModule` and `cwd` are read
 * once, when this module loads, never again per call: code that later replaces `globalThis.process` (a configurable
 * accessor) cannot hand this module another loader. In an evidence run the setup file's guard lets that loader give
 * out only allowlisted builtins (url, path and fs are; module is not), so with a sink the fast-check identity check is
 * the sink's own `realCheck`; without a sink (outside lemmata) it runs here as before.
 */
type Proc = { getBuiltinModule?: (id: string) => unknown; cwd?: () => string };
const PROC = (globalThis as { process?: Proc }).process;
const GBM = typeof PROC?.getBuiltinModule === 'function' ? PROC.getBuiltinModule : undefined;
const CWD = typeof PROC?.cwd === 'function' ? PROC.cwd : undefined;
type Builtins = {
  fs: typeof import('node:fs');
  module: typeof import('node:module');
  path: typeof import('node:path');
  url: typeof import('node:url');
};
function node<K extends keyof Builtins>(name: K): Builtins[K] {
  if (GBM === undefined) {
    throw new Error(`lemmata/witness: file mode needs process.getBuiltinModule (Node >= 20.16) to load node:${name}`);
  }
  return GBM.call(PROC, `node:${name}`) as Builtins[K];
}
const cwd = (): string => {
  if (CWD === undefined) throw new Error('lemmata/witness: no process.cwd');
  return CWD.call(PROC);
};

let self: string | undefined;
/** This module's own file, for stack attribution; file mode only. */
function SELF(): string {
  return (self ??= node('url').fileURLToPath(import.meta.url));
}

/** Witness record handed to the in-isolate sink (meta mode). */
export type WitnessRecord =
  | { kind: 'witness'; ruleId: string }
  | { kind: 'prop'; ruleId: string; numRuns: number; numSkips: number };

/**
 * When `globalThis[SINK]` is a function (installed by lemmata's setup file in every evidence run),
 * records go to it; the sink judges the caller from the stack. The sink
 * carries its own fixed `fcIdentity` flag: `false` in meta mode (the Workers pool: workerd has no
 * node builtins to resolve and compare the installed fast-check; `ng test` is set up the same way),
 * so `checkProperty` skips that check; anything else (file mode: `true`) keeps it.
 */
export const SINK = Symbol.for('lemmata.witness.sink');
function sink(): ((r: WitnessRecord) => void) | null {
  const f = (globalThis as Record<symbol, unknown>)[SINK];
  return typeof f === 'function' ? (f as (r: WitnessRecord) => void) : null;
}

function toPath(loc: string): string {
  if (loc.startsWith('file://')) {
    try {
      return node('url').fileURLToPath(loc);
    } catch {
      return loc;
    }
  }
  return loc;
}

/**
 * `at fn (<loc>:l:c)` or `at <loc>:l:c`, where <loc> is a file URL, a drive path or a posix path and
 * may itself contain parentheses (`C:\Program Files (x86)\...`): the line:col is anchored at the end.
 */
const FRAME = /^\s*at (?:.*? \()?((?:file:\/\/|[A-Za-z]:[\\/]|\/).*?):\d+:\d+\)?\s*$/;

/** Absolute file of the first frame in `stack` outside `self`, or '' if unknown. */
export function callerFromStack(stack: string, self: string): string {
  for (const line of stack.split('\n').slice(1)) {
    const m = FRAME.exec(line);
    if (!m) continue;
    const file = toPath(m[1]!.trim());
    if (file === self) continue;
    return file;
  }
  return '';
}

/** Absolute file of the first stack frame outside this module, or '' if unknown. */
function callerFile(): string {
  return callerFromStack(new Error().stack ?? '', SELF());
}

/**
 * Record that a rule's precondition really happened. No-op outside a lemmata run (no sink).
 * The sink judges the caller from the stack; lemmata only counts witnesses from locked evidence files.
 */
export function witness(ruleId: string): void {
  sink()?.({ kind: 'witness', ruleId });
}

export type FcCheckResult = {
  failed: boolean;
  numRuns: number;
  numSkips: number;
  counterexample: unknown;
  error?: unknown;
};

type Json = Record<string, unknown>;

/** Target of an `exports` entry under the conditions an ESM import on Node uses. */
function esmTarget(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const e of entry) {
      const t = esmTarget(e);
      if (t) return t;
    }
    return null;
  }
  if (!entry || typeof entry !== 'object') return null;
  for (const cond of ['node', 'import', 'default']) {
    if (cond in entry) {
      const t = esmTarget((entry as Json)[cond]);
      if (t) return t;
    }
  }
  return null;
}

/** The ESM entry file of a package, or null when it has none apart from its CommonJS main. */
function esmEntry(pkgDir: string, pkg: Json): string | null {
  const exp = pkg.exports;
  const dot = exp && typeof exp === 'object' && !Array.isArray(exp) && '.' in exp ? (exp as Json)['.'] : exp;
  const rel = (dot !== undefined ? esmTarget(dot) : null) ?? (typeof pkg.module === 'string' ? pkg.module : null);
  return rel ? node('path').resolve(pkgDir, rel) : null;
}

type RealFastCheck = { checks: Set<unknown>; problems: string[] };
const realByPackage = new Map<string, RealFastCheck>();

/**
 * fast-check's own `check` functions for the copy resolved from `base`: those of the CommonJS build
 * and of the ESM build (the same instance `import` gets, through require(esm)), including their
 * default exports. Null when fast-check cannot be resolved from `base`.
 */
function realFastCheck(base: string): RealFastCheck | null {
  let req: NodeJS.Require;
  let pkgFile: string;
  try {
    req = node('module').createRequire(base);
    pkgFile = req.resolve('fast-check/package.json');
  } catch {
    return null;
  }
  const cached = realByPackage.get(pkgFile);
  if (cached) return cached;
  const real: RealFastCheck = { checks: new Set(), problems: [] };
  const add = (m: unknown) => {
    for (const mod of [m, (m as { default?: unknown } | null)?.default]) {
      const check = (mod as { check?: unknown } | null | undefined)?.check;
      if (typeof check === 'function') real.checks.add(check);
    }
  };
  try {
    add(req('fast-check'));
  } catch (e) {
    real.problems.push(`CommonJS build: ${(e as Error).message}`);
  }
  try {
    const pkgDir = node('path').dirname(pkgFile);
    const entry = esmEntry(pkgDir, JSON.parse(node('fs').readFileSync(pkgFile, 'utf8')) as Json);
    // require(esm) returns the same namespace object `import` gets (Node >= 20.19 / 22.12).
    if (entry) add(req(entry));
  } catch (e) {
    real.problems.push(`ESM build: ${(e as Error).message}`);
  }
  realByPackage.set(pkgFile, real);
  return real;
}

type CheckFn = (p: unknown, params?: unknown) => unknown;

/** Whether the sink's own, fixed (non-writable, non-configurable) `fcIdentity` flag is exactly `false`. */
function skipsIdentity(out: object): boolean {
  const d = Object.getOwnPropertyDescriptor(out, 'fcIdentity');
  return d !== undefined && 'value' in d && d.value === false && d.writable === false && d.configurable === false;
}

/**
 * `fc.check`, read once, if it is fast-check's own `check` as installed for the calling test file
 * (or the working directory); throws otherwise. A stand-in, copy or wrapper could report any run
 * counts it likes. The module object itself is not compared: test runners may hand tests a proxy of
 * the ESM namespace (vitest does for `import * as fc`), and only the returned function is called.
 */
function realCheckOf(fc: unknown, caller: string): CheckFn {
  const bases = [...(caller ? [caller] : []), node('path').join(cwd(), 'package.json')];
  const found = bases.map(realFastCheck).filter((r): r is RealFastCheck => r !== null);
  if (found.length === 0) {
    throw new Error(`checkProperty: cannot resolve fast-check from ${bases.join(' or ')}; install fast-check in the project`);
  }
  const check = (fc as { check?: unknown } | null | undefined)?.check;
  if (found.some((r) => r.checks.has(check))) return check as CheckFn;
  const problems = [...new Set(found.flatMap((r) => r.problems))];
  throw new Error(
    `checkProperty: the fc argument is not the fast-check module installed in this project; pass the module ` +
      `imported from 'fast-check' itself, not a copy, wrapper or stand-in` +
      (problems.length ? ` (could not load: ${problems.join('; ')})` : ''),
  );
}

/** What the sink's `realCheck` answers (a frozen null-prototype object from lemmata's setup file). */
type SinkIdentity = { resolved: boolean; ok: boolean; bases: string; problems: string };

/**
 * `fc.check`, read once, if the sink's own `realCheck` (a fixed, non-writable, non-configurable function the setup file
 * defines on the sink) says it is fast-check's own `check` for the running test file or the working directory; throws
 * otherwise. The setup file resolves fast-check with builtins it captured before any test code ran.
 */
function sinkRealCheck(out: object, fc: unknown): CheckFn {
  const d = Object.getOwnPropertyDescriptor(out, 'realCheck');
  if (d === undefined || !('value' in d) || typeof d.value !== 'function' || d.writable !== false || d.configurable !== false) {
    throw new Error('checkProperty: the lemmata sink cannot check that fc is the real fast-check (no realCheck)');
  }
  const check = (fc as { check?: unknown } | null | undefined)?.check;
  const r = (d.value as (c: unknown) => SinkIdentity)(check);
  if (!r.resolved) {
    throw new Error(`checkProperty: cannot resolve fast-check from ${r.bases}; install fast-check in the project`);
  }
  if (r.ok) return check as CheckFn;
  throw new Error(
    `checkProperty: the fc argument is not the fast-check module installed in this project; pass the module ` +
      `imported from 'fast-check' itself, not a copy, wrapper or stand-in` +
      (r.problems ? ` (could not load: ${r.problems})` : ''),
  );
}

/**
 * Run a fast-check property via `fc.check`, record its run/skip counts for lemmata,
 * and throw if it failed. Use instead of `fc.assert` so skipped runs are measurable.
 * `fc` must be the fast-check module itself (as imported from 'fast-check').
 * Without a sink nothing is recorded, but the check still runs (identity check included) and throws on failure.
 */
export function checkProperty(
  ruleId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fc: { check: (p: any, params?: any) => any },
  property: unknown,
  params?: unknown,
): void {
  const out = sink();
  const identity = !out || !skipsIdentity(out);
  // With a sink the setup file checks the identity (realCheck); without one (outside lemmata) it is checked here.
  const check = !identity ? (fc.check as CheckFn) : out ? sinkRealCheck(out, fc) : realCheckOf(fc, callerFile());
  const result: unknown = check(property, params);
  // fc.check on an fc.asyncProperty returns a Promise: its counts are undefined and its body has not run yet, so
  // recording or returning here would let a test pass without checking anything. Refuse it; swallow the Promise's
  // own outcome so it cannot surface later as an unhandled rejection.
  if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
    (result as Promise<unknown>).then(undefined, () => undefined);
    throw new Error(
      `checkProperty for ${ruleId}: async properties are not supported (fc.asyncProperty); ` +
        'gather the async results first, then check a synchronous fc.property over them',
    );
  }
  const r = result as FcCheckResult;
  if (out) out({ kind: 'prop', ruleId, numRuns: r.numRuns, numSkips: r.numSkips });
  if (r.failed) {
    throw new Error(`Property for ${ruleId} failed: counterexample ${JSON.stringify(r.counterexample)}`, {
      cause: r.error,
    });
  }
}
