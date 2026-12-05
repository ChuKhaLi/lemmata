/**
 * The Node builtin allowlist, shared by the static scan (src/evidence/cheats.ts) and the run-time
 * `process.getBuiltinModule` guard of the setup file (src/adapters/vitest.ts).
 */

/**
 * `module`/`node:module` hand out createRequire: a way to load the test runtime without naming it in an import.
 * `vm`/`node:vm` compile code under any filename, and `inspector` (Runtime.evaluate / Debugger.compileScript with a
 * sourceURL) under any URL, so forged witness calls could carry the evidence file's path. `worker_threads` starts a
 * fresh realm without the setup file's guard, where `inspector.Session.connectToMainThread()` evaluates code in the
 * main thread under any URL.
 */
export const LOADER_MODULES: ReadonlySet<string> = new Set(['module', 'vm', 'inspector', 'inspector/promises', 'worker_threads']);

/**
 * Node builtins a reached module or evidence helper may load. Everything else that is a builtin (v8, repl, wasi,
 * trace_events, sqlite, test, cluster, ... and any builtin Node adds later) is refused unless the repo lists it in
 * `evidence.allowBuiltins`; the loader set above is refused even then. child_process runs code in another process,
 * which cannot reach the witness sink.
 */
export const DEFAULT_ALLOWED_BUILTINS: readonly string[] = [
  'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'console', 'crypto', 'dgram',
  'diagnostics_channel', 'dns', 'dns/promises', 'events', 'fs', 'fs/promises', 'http', 'http2', 'https', 'net', 'os',
  'path', 'path/posix', 'path/win32', 'perf_hooks', 'process', 'querystring', 'readline', 'readline/promises', 'stream',
  'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'timers', 'timers/promises', 'tls', 'tty',
  'url', 'util', 'util/types', 'zlib',
];

/** `node:fs/promises` -> `fs/promises`; subpaths are kept; the scheme is matched case-insensitively. */
export const normalizeBuiltin = (spec: string): string => spec.replace(/^node:/i, '');

/** The loader set by its head (before any `/`, `?` or `#`): `vm`, `vm/x`, `vm?x` and `inspector/promises` all count. */
export const isHardLoader = (name: string): boolean => LOADER_MODULES.has(name.split(/[/?#]/)[0]!);

/** DEFAULT_ALLOWED_BUILTINS plus `evidence.allowBuiltins` (normalized), never the loader set; sorted, unique. */
export function effectiveAllowedBuiltins(extra: readonly string[] = []): string[] {
  return [...new Set([...DEFAULT_ALLOWED_BUILTINS, ...extra.map(normalizeBuiltin)])].filter((n) => n !== '' && !isHardLoader(n)).sort();
}
