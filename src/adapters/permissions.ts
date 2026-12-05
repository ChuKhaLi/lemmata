import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * `evidence.permissions`: what the processes that run evidence tests may do on top of the default (Node's permission
 * model: read anywhere, write only to the run's scratch dir, no child processes, addons, workers, WASI or, on a Node
 * that restricts it, network).
 * allowWrite: repo-relative directories (normalized POSIX), each granted with `--allow-fs-write=<abs>/*`.
 * allowNet: emitted as `--allow-net` only on a Node that knows that flag (25+); older Nodes do not restrict network.
 */
export type EvidencePermissions = {
  allowWrite: string[];
  allowChildProcess: boolean;
  allowAddons: boolean;
  allowWorker: boolean;
  allowWasi: boolean;
  allowNet: boolean;
};

export const DEFAULT_PERMISSIONS: EvidencePermissions = {
  allowWrite: [],
  allowChildProcess: false,
  allowAddons: false,
  allowWorker: false,
  allowWasi: false,
  allowNet: false,
};

/** Whether `p` differs from the defaults (the lock records it only then). */
export const permissionsNonDefault = (p: EvidencePermissions | undefined): boolean =>
  p !== undefined && (p.allowWrite.length > 0 || p.allowChildProcess || p.allowAddons || p.allowWorker || p.allowWasi || p.allowNet === true);

/** The flags this Node accepts (process.allowedNodeEnvironmentFlags: the NODE_OPTIONS-allowed flags, which include every flag lemmata passes). */
export type NodeFlags = { has(flag: string): boolean };
export const runningNodeFlags: NodeFlags = process.allowedNodeEnvironmentFlags;

/**
 * The flag that turns Node's permission model on in this Node, read from the flags it accepts (no version table):
 * `--permission`, else `--experimental-permission`, provided `--allow-fs-read` and `--allow-fs-write` exist too; null
 * otherwise. Every flag lemmata passes here is NODE_OPTIONS-allowed, so `allowedNodeEnvironmentFlags` knows it.
 */
export function permissionFlag(flags: NodeFlags = runningNodeFlags): '--permission' | '--experimental-permission' | null {
  if (!flags.has('--allow-fs-read') || !flags.has('--allow-fs-write')) return null;
  if (flags.has('--permission')) return '--permission';
  if (flags.has('--experimental-permission')) return '--experimental-permission';
  return null;
}

/** Whether this Node has `--disable-sigusr1` (SIGUSR1 then cannot open the inspector). */
export const sigusr1Supported = (flags: NodeFlags = runningNodeFlags): boolean => flags.has('--disable-sigusr1');

/** The line verify prints once when evidence ran on a Node without the permission model. */
export const permissionLine = (version: string = process.version): string => `permission model not available (Node ${version})`;

function realOrNull(p: string, realpath: (p: string) => string): string | null {
  try {
    return realpath(p);
  } catch {
    return null;
  }
}

/** `--allow-fs-write` value granting everything under `dir`: absolute, forward slashes, `/*` appended. */
const writeGrant = (dir: string): string => `--allow-fs-write=${dir.split(path.sep).join('/').replace(/\/+$/, '')}/*`;

/**
 * The execArgv that runs a test process under Node's permission model, or null when this Node has none.
 * Reads anywhere; writes only under `scratch` (a temp dir of the run's own that holds no host output: never the run
 * dir with the report and guard log, never `os.tmpdir()` itself; the test processes get it as TMPDIR / TEMP / TMP,
 * see `scratchEnv`) and each `permissions.allowWrite` dir (repo-relative). Each dir is granted as resolved and as its
 * real path (macOS /var -> /private/var, a Windows 8.3 TEMP), deduplicated. Child processes, addons, workers, WASI and
 * network only when `permissions` allows them (each flag only when this Node has it). `--disable-sigusr1` is added
 * when this Node has it, whatever NODE_OPTIONS says.
 */
export function permissionExecArgv(opts: {
  root: string;
  scratch: string;
  permissions?: EvidencePermissions;
  flags?: NodeFlags;
  realpath?: (p: string) => string;
}): string[] | null {
  const flags = opts.flags ?? runningNodeFlags;
  const flag = permissionFlag(flags);
  if (flag === null) return null;
  const realpath = opts.realpath ?? realpathSync.native;
  const p = opts.permissions ?? DEFAULT_PERMISSIONS;
  const dirs: string[] = [];
  for (const d of [opts.scratch, ...p.allowWrite.map((w) => path.resolve(opts.root, w))]) {
    const abs = path.resolve(d);
    dirs.push(abs);
    const real = realOrNull(abs, realpath);
    if (real !== null) dirs.push(real);
  }
  const optional = (on: boolean, f: string): string[] => (on && flags.has(f) ? [f] : []);
  return [
    flag,
    '--allow-fs-read=*',
    ...[...new Set(dirs.map(writeGrant))],
    ...optional(p.allowChildProcess, '--allow-child-process'),
    ...optional(p.allowAddons, '--allow-addons'),
    ...optional(p.allowWorker, '--allow-worker'),
    ...optional(p.allowWasi, '--allow-wasi'),
    ...optional(p.allowNet === true, '--allow-net'),
    ...optional(true, '--disable-sigusr1'),
  ];
}

/** The env that makes `os.tmpdir()` in the test processes return `scratch` (TMPDIR on POSIX, TEMP / TMP on Windows). */
export const scratchEnv = (scratch: string): Record<string, string> => ({ TMPDIR: scratch, TEMP: scratch, TMP: scratch });

/**
 * A repo's own execArgv reduced to a small allowlist of flags that cannot widen what tests may do (security review:
 * a denylist always misses a spelling or an alias, such as `--experimental-default-config-file`): `--no-warnings`,
 * `--no-deprecation`, `--trace-warnings`, `--trace-uncaught`, `--enable-source-maps`, `--expose-gc`,
 * `--disable-sigusr1`, `--max-old-space-size=<n>`, `--max-semi-space-size=<n>`, `--stack-size=<n>`,
 * `--unhandled-rejections=<mode>`, `--conditions=<name>`, `--conditions <name>` and `-C <name>`. Everything else is
 * dropped (non-strings too). Only `evidence.permissions` widens what tests may do.
 * Self-contained (no imports, no closures): its source is embedded in generated configs.
 */
export function keepRepoExecArgv(list: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(list)) return out;
  const exact = ['--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-uncaught', '--enable-source-maps', '--expose-gc', '--disable-sigusr1'];
  const valued = /^(--max-old-space-size=\d+|--max-semi-space-size=\d+|--stack-size=\d+|--unhandled-rejections=(strict|warn|none|throw|warn-with-error-code)|--conditions=[A-Za-z0-9._:/][A-Za-z0-9._:/-]*)$/;
  // a condition name never starts with '-' (so `-C --allow-child-process` keeps nothing)
  const condition = /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]*$/;
  for (let i = 0; i < list.length; i++) {
    const x: unknown = list[i];
    if (typeof x !== 'string') continue;
    if (exact.indexOf(x) !== -1 || valued.test(x)) {
      out.push(x);
      continue;
    }
    if (x === '-C' || x === '--conditions') {
      const next: unknown = list[i + 1];
      if (typeof next === 'string' && condition.test(next)) {
        out.push(x, next);
        i++;
      }
    }
  }
  return out;
}

/**
 * A NODE_OPTIONS value reduced like keepRepoExecArgv. A value with a double quote or a backslash is dropped whole
 * (Node's own quoting and escaping is not re-implemented here); otherwise it is split on whitespace. Self-contained like
 * keepRepoExecArgv (embedded in generated configs; calls it by name).
 */
export function keepNodeOptions(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.indexOf('"') !== -1 || value.indexOf('\\') !== -1) return '';
  const tokens = value.split(/\s+/).filter((t) => t !== '');
  return keepRepoExecArgv(tokens).join(' ');
}

/**
 * `env` with every key whose upper-cased name is NODE_OPTIONS removed (Windows env names are case-insensitive:
 * `Node_Options` is NODE_OPTIONS there), then `NODE_OPTIONS` set last to the kept tokens of all of them (keepNodeOptions),
 * or left out when nothing is kept. Other keys untouched; `env` itself when it has no such key.
 */
export function withNodeOptionsKept(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'NODE_OPTIONS');
  if (keys.length === 0) return env;
  const out = { ...env };
  const kept: string[] = [];
  for (const k of keys) {
    const v = keepNodeOptions(env[k]);
    if (v !== '') kept.push(v);
    delete out[k];
  }
  if (kept.length > 0) out.NODE_OPTIONS = kept.join(' ');
  return out;
}

/** Whether a repo execArgv entry is dropped on its own: not on keepRepoExecArgv's allowlist. */
export const isPermissionArg = (a: unknown): boolean => typeof a === 'string' && keepRepoExecArgv([a]).length === 0;
