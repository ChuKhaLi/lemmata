import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { glob } from 'tinyglobby';
import { BUILD_SETTING_KEYS, readTestTarget } from '../adapters/angularWorkspace.js';
import { permissionsNonDefault, type EvidencePermissions } from '../adapters/permissions.js';
import type { Config } from '../config.js';
import { APPROVABLE, type ApprovedFinding } from '../evidence/findings.js';
import { hashFile } from './hash.js';

/**
 * What `ng test` runs an angular suite with: the test target's options and the build settings that can swap or
 * inject source (fileReplacements, define, polyfills, tsConfig), keys sorted. Locks written before this record
 * had `{ setupFiles, tsConfig }`; those read back as LegacyTestTargetRecord and must be re-accepted.
 */
export type TestTargetRecord = { options: Record<string, unknown>; build: Record<string, unknown> };
type LegacyTestTargetRecord = { setupFiles: string[]; tsConfig: string | null };
/**
 * `packageName`: the root package.json `name` (null when there is none), recorded only when suites are configured.
 * Reached modules may keep an app store on globalThis under `Symbol.for('<name>.…')`, so the name is locked.
 */
export type Lock = {
  version: 1;
  files: Record<string, string>;
  /**
   * Per suite: an angular suite's `testTarget`; a vitest suite's `packageName` (the name in `<root>/package.json`,
   * null when there is none), which scopes the Symbol.for keys its reached modules may keep an app store under.
   */
  suites?: Record<string, { testTarget?: TestTargetRecord | LegacyTestTargetRecord; packageName?: string | null }>;
  packageName?: string | null;
  /**
   * `evidence.allowBuiltins` (normalized, sorted), recorded only when non-empty: it widens which Node builtins reached
   * modules may load, so changing it needs approval like any other test-shaping input. Absent reads as [].
   */
  allowBuiltins?: string[];
  /**
   * `evidence.permissions` (normalized), recorded only when it differs from the defaults: it widens what the processes
   * running evidence may do (write outside temp dirs, spawn, load addons, start workers, WASI), so changing it needs
   * approval like allowBuiltins. Absent reads as the defaults.
   */
  permissions?: EvidencePermissions;
  /**
   * Reached-module findings a human approved (`lock --accept`, `--allow-changes` after the first lock), sorted;
   * recorded only when non-empty. Absent reads as []. Not compared by checkLock: verify matches findings against it.
   */
  approvedFindings?: ApprovedFinding[];
};
/** `change` is modified/added/removed for a file; for an angular suite's test target it says what changed. */
export type LockViolation = { path: string; change: 'modified' | 'added' | 'removed' | (string & {}) };

const LOCK_REL = '.lemmata/lock.json';
/** Files the OS drops into folders on its own; never code, never part of what is locked. */
export const OS_JUNK = ['.DS_Store', 'Thumbs.db', 'desktop.ini'];
const ALWAYS_IGNORE = ['**/node_modules/**', '.git/**', LOCK_REL, '.lemmata/reports/**'];

export async function listCovered(root: string, config: Config): Promise<string[]> {
  const found = new Set<string>();
  const add = (paths: string[]) => paths.forEach((p) => found.add(p.split(String.fromCharCode(92)).join('/')));
  const base = { cwd: root, onlyFiles: true, ignore: ALWAYS_IGNORE };
  const suiteDirs = Object.values(config.suites ?? {}).map((s) => `${s.evidenceDir}/**`);
  add(await glob(['.lemmata/rules/**', '.lemmata/contracts/**', '.lemmata/conformance/**', '.lemmata/config.yaml', `${config.evidenceDir}/**`, ...suiteDirs], { ...base, dot: true }));
  if (config.protected.length > 0) {
    // dot:true for everything except .lemmata internals (config.yaml etc.)
    add(await glob(config.protected, { ...base, dot: true, ignore: [...ALWAYS_IGNORE, '.lemmata/**'] }));
    // dot:false so only globs that name .lemmata explicitly can reach inside it
    add(await glob(config.protected, { ...base, dot: false }));
  }
  // OS junk is dropped by file name only: an ignore glob would also skip a directory with that name.
  return [...found].filter((p) => !OS_JUNK.includes(p.slice(p.lastIndexOf('/') + 1))).sort();
}

export async function computeLock(root: string, config: Config): Promise<Lock> {
  const files: Record<string, string> = {};
  for (const rel of await listCovered(root, config)) {
    files[rel] = await hashFile(join(root, rel));
  }
  const suites: NonNullable<Lock['suites']> = {};
  for (const [name, s] of Object.entries(config.suites ?? {})) {
    if (s.runner === 'vitest') {
      suites[name] = { packageName: await packageNameAt(join(root, s.root)) };
      continue;
    }
    if (s.runner !== 'angular') continue;
    const t = readTestTarget(root, s.angular.project, s.angular.target);
    suites[name] = { testTarget: sortKeys({ options: t.options, build: t.build }) as TestTargetRecord };
  }
  const base: Lock = Object.keys(suites).length > 0 ? { version: 1, files, suites } : { version: 1, files };
  if (Object.keys(config.suites ?? {}).length > 0) base.packageName = await rootPackageName(root);
  const allow = config.evidence?.allowBuiltins ?? [];
  if (allow.length > 0) base.allowBuiltins = [...allow].sort();
  const perms = config.evidence?.permissions;
  if (perms !== undefined && permissionsNonDefault(perms)) base.permissions = canonicalPermissions(perms);
  return base;
}

/** The `name` of the root package.json, or null when there is none (no file, unreadable, no non-empty string name). */
export async function rootPackageName(root: string): Promise<string | null> {
  return packageNameAt(root);
}

/** The `name` of `<dir>/package.json`, or null when there is none. */
async function packageNameAt(dir: string): Promise<string | null> {
  try {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name?: unknown } | null;
    const name = pkg?.name;
    return typeof name === 'string' && name.trim() !== '' ? name : null;
  } catch {
    return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A deep copy with every object's keys sorted, so the record and its comparison are canonical. */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isRecord(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sortKeys(v[k])]),
  );
}
const canonical = (v: unknown): string => JSON.stringify(sortKeys(v) ?? null);

/** Top-level keys whose values differ: test option keys as they are, build settings as `build.<key>`. */
function changedKeys(was: TestTargetRecord, now: TestTargetRecord): string[] {
  const diff = (a: Record<string, unknown>, b: Record<string, unknown>, keys: Iterable<string>, prefix: string) =>
    [...new Set(keys)].filter((k) => canonical(a[k]) !== canonical(b[k])).map((k) => prefix + k);
  return [
    ...diff(was.options, now.options, [...Object.keys(was.options), ...Object.keys(now.options)], ''),
    ...diff(was.build, now.build, [...BUILD_SETTING_KEYS, ...Object.keys(was.build), ...Object.keys(now.build)], 'build.'),
  ].sort();
}

export async function writeLock(root: string, lock: Lock): Promise<void> {
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(lock.files).sort()) sorted[k] = lock.files[k]!;
  const suites = lock.suites && Object.keys(lock.suites).length > 0 ? { suites: lock.suites } : {};
  const pkg = lock.packageName !== undefined ? { packageName: lock.packageName } : {};
  const allow = lock.allowBuiltins !== undefined && lock.allowBuiltins.length > 0 ? { allowBuiltins: lock.allowBuiltins } : {};
  const perms = permissionsNonDefault(lock.permissions) ? { permissions: canonicalPermissions(lock.permissions!) } : {};
  const findings = lock.approvedFindings !== undefined && lock.approvedFindings.length > 0 ? { approvedFindings: lock.approvedFindings } : {};
  await mkdir(join(root, '.lemmata'), { recursive: true });
  await writeFile(
    join(root, LOCK_REL),
    JSON.stringify({ version: 1, files: sorted, ...suites, ...pkg, ...allow, ...perms, ...findings }, null, 2) + '\n',
  );
}

export async function readLock(root: string): Promise<Lock | null> {
  let text: string;
  try {
    text = await readFile(join(root, LOCK_REL), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const bad = (why: string) => new Error(`.lemmata/lock.json is invalid: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad((e as Error).message);
  }
  const r = raw as { version?: unknown; files?: unknown; suites?: unknown; packageName?: unknown; allowBuiltins?: unknown; permissions?: unknown; approvedFindings?: unknown } | null;
  if (typeof r !== 'object' || r === null || r.version !== 1) throw bad('version must be 1');
  const f = r.files;
  if (
    typeof f !== 'object' ||
    f === null ||
    Array.isArray(f) ||
    !Object.values(f).every((v) => typeof v === 'string')
  ) {
    throw bad('files must map paths to hash strings');
  }
  if (r.packageName !== undefined && r.packageName !== null && typeof r.packageName !== 'string') throw bad('packageName must be a string or null');
  const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (r.allowBuiltins !== undefined && !isStrings(r.allowBuiltins)) throw bad('allowBuiltins must be an array of strings');
  if (r.permissions !== undefined && !isPermissions(r.permissions)) {
    throw bad('permissions must be { allowWrite: string[], allowChildProcess, allowAddons, allowWorker, allowWasi: boolean }');
  }
  if (r.approvedFindings !== undefined && !(Array.isArray(r.approvedFindings) && r.approvedFindings.every(isApprovedFinding))) {
    throw bad('approvedFindings must be an array of { file, code, hash, text: string, count: positive integer } with an approvable code');
  }
  const pkg = {
    ...(r.packageName !== undefined ? { packageName: r.packageName as string | null } : {}),
    ...(r.allowBuiltins !== undefined ? { allowBuiltins: r.allowBuiltins as string[] } : {}),
    ...(r.permissions !== undefined ? { permissions: r.permissions as EvidencePermissions } : {}),
    ...(r.approvedFindings !== undefined ? { approvedFindings: r.approvedFindings as ApprovedFinding[] } : {}),
  };
  if (r.suites === undefined) return { version: 1, files: f as Record<string, string>, ...pkg };
  const sv = r.suites;
  if (
    !isRecord(sv) ||
    !Object.values(sv).every((x) => {
      if (!isRecord(x)) return false;
      const n = x.packageName;
      if (n !== undefined && n !== null && typeof n !== 'string') return false;
      const t = x.testTarget;
      if (t === undefined) return n !== undefined;
      if (!isRecord(t)) return false;
      // the current record, or one written before it (fails closed in checkLock)
      if (Object.hasOwn(t, 'options')) return isRecord(t.options) && isRecord(t.build);
      return isStrings(t.setupFiles) && (t.tsConfig === null || typeof t.tsConfig === 'string');
    })
  ) {
    throw bad('suites must map suite names to { testTarget: { options, build } } or { packageName }');
  }
  return { version: 1, files: f as Record<string, string>, suites: sv as NonNullable<Lock['suites']>, ...pkg };
}

export async function checkLock(root: string, config: Config): Promise<LockViolation[] | 'missing'> {
  const locked = await readLock(root);
  if (!locked) return 'missing';
  const current = await computeLock(root, config);
  const out: LockViolation[] = [];
  for (const [path, hash] of Object.entries(locked.files)) {
    if (!Object.hasOwn(current.files, path)) out.push({ path, change: 'removed' });
    else if (current.files[path] !== hash) out.push({ path, change: 'modified' });
  }
  for (const path of Object.keys(current.files)) {
    if (!Object.hasOwn(locked.files, path)) out.push({ path, change: 'added' });
  }
  out.push(...testTargetViolations(locked, current).map((t) => t.violation));
  out.push(...packageNameViolations(locked, current, config));
  const builtins = allowBuiltinsViolation(locked, current);
  if (builtins) out.push(builtins);
  const perms = permissionsViolation(locked, current);
  if (perms) out.push(perms);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * What ng test runs each angular suite with (setup files, runner config, providers, file replacements...): any
 * change in `current` against `locked` is a change to what that suite's evidence runs with.
 */
export function testTargetViolations(locked: Lock, current: Lock): { suite: string; violation: LockViolation }[] {
  const out: { suite: string; violation: LockViolation }[] = [];
  for (const [name, { testTarget }] of Object.entries(current.suites ?? {})) {
    if (testTarget === undefined) continue; // a vitest suite: its package name is checked by packageNameViolations
    const now = testTarget as TestTargetRecord;
    const was = locked.suites !== undefined && Object.hasOwn(locked.suites, name) ? locked.suites[name]!.testTarget : undefined;
    if (was === undefined || !('options' in was)) {
      // A lock written before this record (or its current form) existed: fail closed until it is re-accepted.
      out.push({ suite: name, violation: { path: 'angular.json', change: `${name} test target: not recorded in lock.json` } });
      continue;
    }
    const keys = changedKeys(was, now);
    if (keys.length > 0) out.push({ suite: name, violation: { path: 'angular.json', change: `${name} test target changed: ${keys.join(', ')}` } });
  }
  return out;
}

/**
 * The root package.json name against the one recorded (only when `current` records one, i.e. suites are
 * configured). A lock written before the record existed fails closed until it is re-accepted.
 */
export function packageNameViolation(locked: Lock, current: Lock): LockViolation | null {
  if (current.packageName === undefined) return null;
  if (locked.packageName === undefined) return { path: 'package.json', change: 'name: not recorded in lock.json' };
  if (locked.packageName === current.packageName) return null;
  const show = (n: string | null): string => n ?? '(none)';
  return { path: 'package.json', change: `name changed: ${show(locked.packageName)} → ${show(current.packageName)}` };
}

/**
 * The root package name (`packageNameViolation`) and each vitest suite's `<root>/package.json` name against the
 * ones recorded. A lock written before a suite's record existed fails closed until it is re-accepted.
 */
export function packageNameViolations(locked: Lock, current: Lock, config: Config): LockViolation[] {
  const out: LockViolation[] = [];
  const root = packageNameViolation(locked, current);
  if (root) out.push(root);
  const show = (n: string | null): string => n ?? '(none)';
  for (const [name, { packageName }] of Object.entries(current.suites ?? {})) {
    if (packageName === undefined) continue;
    const s = config.suites?.[name];
    if (s?.runner !== 'vitest') continue;
    const path = `${s.root}/package.json`;
    const was = locked.suites !== undefined && Object.hasOwn(locked.suites, name) ? locked.suites[name]!.packageName : undefined;
    if (was === undefined) out.push({ path, change: 'name: not recorded in lock.json' });
    else if (was !== packageName) out.push({ path, change: `name changed: ${show(was)} → ${show(packageName)}` });
  }
  return out;
}

/**
 * The package name that scopes the Symbol.for keys a reached module may use: the name of the vitest suite whose
 * `root` contains the path (the deepest, compared case-folded on win32), else the root package's.
 */
export function packageNameFor(config: Config, repoRelPath: string, rootName: string | null, suiteNames: Map<string, string | null>): string | null {
  const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const target = fold(repoRelPath);
  let best: { len: number; name: string | null } | null = null;
  for (const [suite, s] of Object.entries(config.suites ?? {})) {
    if (s.runner !== 'vitest' || !suiteNames.has(suite)) continue;
    const prefix = fold(s.root) + '/';
    if (target.startsWith(prefix) && (best === null || prefix.length > best.len)) best = { len: prefix.length, name: suiteNames.get(suite)! };
  }
  return best ? best.name : rootName;
}

/**
 * `evidence.allowBuiltins` against the list recorded in lock.json (absent = []). Any difference, wider or narrower,
 * is a change to what the reached-module scan accepts.
 */
export function allowBuiltinsViolation(locked: Lock, current: Lock): LockViolation | null {
  const was = [...(locked.allowBuiltins ?? [])].sort();
  const now = [...(current.allowBuiltins ?? [])].sort();
  if (canonical(was) === canonical(now)) return null;
  const show = (l: string[]): string => (l.length === 0 ? '(none)' : l.join(', '));
  return { path: '.lemmata/config.yaml', change: `evidence.allowBuiltins changed: ${show(was)} → ${show(now)}` };
}

const FINDING_KEYS = ['code', 'count', 'file', 'hash', 'text'];

function isApprovedFinding(v: unknown): v is ApprovedFinding {
  if (!isRecord(v)) return false;
  if (Object.keys(v).sort().join() !== FINDING_KEYS.join()) return false;
  return (
    typeof v.file === 'string' &&
    typeof v.hash === 'string' &&
    typeof v.text === 'string' &&
    typeof v.code === 'string' &&
    APPROVABLE.has(v.code as ApprovedFinding['code']) &&
    Number.isInteger(v.count) &&
    (v.count as number) > 0
  );
}

const PERMISSION_FLAGS = ['allowChildProcess', 'allowAddons', 'allowWorker', 'allowWasi', 'allowNet'] as const;

function isPermissions(v: unknown): v is EvidencePermissions {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (!keys.every((k) => k === 'allowWrite' || (PERMISSION_FLAGS as readonly string[]).includes(k))) return false;
  if (!Array.isArray(v.allowWrite) || !v.allowWrite.every((x) => typeof x === 'string')) return false;
  // allowNet came later: a record without it reads as false
  return PERMISSION_FLAGS.every((k) => typeof v[k] === 'boolean' || (k === 'allowNet' && v[k] === undefined));
}

/** Fixed key order, allowWrite sorted: the form lock.json records and compares. */
function canonicalPermissions(p: EvidencePermissions): EvidencePermissions {
  return {
    allowWrite: [...new Set(p.allowWrite)].sort(),
    allowChildProcess: p.allowChildProcess,
    allowAddons: p.allowAddons,
    allowWorker: p.allowWorker,
    allowWasi: p.allowWasi,
    allowNet: p.allowNet === true,
  };
}

/**
 * `evidence.permissions` against the record in lock.json (absent = the defaults). Any difference, wider or narrower,
 * changes what the processes running evidence may do.
 */
export function permissionsViolation(locked: Lock, current: Lock): LockViolation | null {
  const show = (p: EvidencePermissions | undefined): string => {
    if (!permissionsNonDefault(p)) return '(defaults)';
    const c = canonicalPermissions(p!);
    const parts = [...(c.allowWrite.length > 0 ? [`allowWrite: ${c.allowWrite.join(', ')}`] : []), ...PERMISSION_FLAGS.filter((k) => c[k])];
    return parts.join('; ');
  };
  const was = show(locked.permissions);
  const now = show(current.permissions);
  if (was === now) return null;
  return { path: '.lemmata/config.yaml', change: `evidence.permissions changed: ${was} → ${now}` };
}
