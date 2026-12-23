import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globSync } from 'tinyglobby';
import ts from 'typescript';
import { detectVitestConfig } from '../adapters/vitest.js';
import { strykerPoolOption, strykerStaticOptions } from '../adapters/stryker.js';
import type { Config } from '../config.js';
import { reachableImports } from './imports.js';
import type { FunctionCounts } from './scope.js';
import type { SurvivorRecord, UnreachedPlace } from './survivors.js';
import { MAX_RECHECK_TIMEOUTS, RECHECK_CONCURRENCY, RECHECK_TIMEOUT_FACTOR } from './mutation.js';

/**
 * unavailable: only `timeout` and `too-many-timeouts` are cached (the key carries the limit, so a longer limit is a miss
 * and the rule runs again). strikes: such results in a row; one is served only from the second on (one may be a busy
 * machine).
 */
export type CachedUnavailable = 'timeout' | 'too-many-timeouts';
export type CachedScore = { covered: number; killed: number; unavailable?: CachedUnavailable; strikes?: number; survivors?: SurvivorRecord[]; counts?: FunctionCounts; unreached?: UnreachedPlace[] };
const CACHED_UNAVAILABLE = new Set<string>(['timeout', 'too-many-timeouts']);
export type MutationCache = {
  get(ruleId: string, key: string): CachedScore | null;
  set(ruleId: string, key: string, v: CachedScore): void;
  save(): Promise<void>;
};

// Version 4: adds per-function counts to a scored entry (a scored entry without them is a miss). Version 3 files keep their
// unavailable entries (timeout, too-many-timeouts: no counts needed) and drop the scored ones; the next save writes
// version 4. Version 2 files (one Stryker run per rule, every Timeout credited) and version 1 files (one union run, whose
// scores credited other rules' tests) are read as empty.
type CacheEntry = { key: string; covered: number; killed: number; unavailable?: string; strikes?: number; survivors?: SurvivorRecord[]; counts?: FunctionCounts; unreached?: UnreachedPlace[] };
type CacheFile = { version: 4; entries: Record<string, CacheEntry> };

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `<base>/lemmata/mutation/<sha256 of the real root>.json`; base is LOCALAPPDATA on win32, else XDG_CACHE_HOME or ~/.cache. */
export function mutationCacheFile(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // a root that does not exist yet still gets a stable name
  }
  if (platform === 'win32') real = real.toLowerCase();
  const base =
    platform === 'win32'
      ? (env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'))
      : (env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'));
  return path.join(base, 'lemmata', 'mutation', `${sha(real)}.json`);
}

function installedVersion(root: string, pkg: string): string {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    return String((JSON.parse(readFileSync(req.resolve(`${pkg}/package.json`), 'utf8')) as { version?: string }).version ?? '');
  } catch {
    return '';
  }
}

function ownVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../../package.json', '../package.json']) {
      const p = path.join(here, rel);
      if (!existsSync(p)) continue;
      const pkg = JSON.parse(readFileSync(p, 'utf8')) as { name?: string; version?: string };
      if (pkg.name === 'lemmata') return String(pkg.version ?? '');
    }
  } catch {
    // unknown version: the key just carries an empty one
  }
  return '';
}

/**
 * Hash of everything a rule's mutation score depends on: its test files and what they reach, the vitest config,
 * protected (setup) files, package.json and the lockfile, the Stryker options, the installed Stryker versions
 * and lemmata's own version.
 */
/** Cache key of a run narrowed to `mutate` (a scoped rule's line ranges): the whole-target key plus what it mutates. */
export const scopedCacheKey = (wholeKey: string, mutate: string[]): string => `${wholeKey}|mutate:${JSON.stringify(mutate)}`;

export function ruleCacheKey(root: string, testFiles: string[], config: Config, targets: Iterable<string> = []): string | null {
  const files = new Set<string>(testFiles);
  const r = reachableImports(root, testFiles, config.verify.tsconfig);
  for (const m of [r.reached, r.unscannable, r.data]) {
    for (const set of m.values()) {
      for (const f of set) {
        // A module outside the repo cannot be hashed from here: the rule is never cached.
        if (f.startsWith('../') || path.isAbsolute(f)) return null;
        files.add(f);
      }
    }
  }
  const tsconfig = path.join(root, config.verify.tsconfig ?? 'tsconfig.json');
  if (existsSync(tsconfig)) {
    files.add(config.verify.tsconfig ?? 'tsconfig.json');
    try {
      const parsed = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
      for (const e of (parsed?.options.configFile as { extendedSourceFiles?: string[] } | undefined)?.extendedSourceFiles ?? []) files.add(path.relative(root, e));
    } catch {
      // unreadable config: its own text is hashed above
    }
  }
  if (existsSync(path.join(root, '.lemmata', 'config.yaml'))) files.add('.lemmata/config.yaml');
  const vitestConfig = config.verify.vitestConfig ?? detectVitestConfig(root);
  if (vitestConfig) {
    files.add(vitestConfig);
    // What the vitest config imports (plugins, shared setup, aliases) shapes the run too.
    const cr = reachableImports(root, [vitestConfig], config.verify.tsconfig);
    for (const m of [cr.reached, cr.unscannable, cr.data]) {
      for (const set of m.values()) {
        for (const f of set) {
          if (f.startsWith('../') || path.isAbsolute(f)) return null;
          files.add(f);
        }
      }
    }
  }
  if (config.protected.length > 0) {
    for (const f of globSync(config.protected, { cwd: root, dot: true, onlyFiles: true, ignore: ['**/node_modules/**'] })) files.add(f);
  }
  for (const f of ['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
    if (existsSync(path.join(root, f))) files.add(f);
  }
  const norm = (f: string): string => path.relative(root, path.resolve(root, f)).split(path.sep).join('/');
  const h = createHash('sha256');
  for (const f of [...new Set([...files].map(norm))].sort()) {
    let content = '';
    try {
      content = readFileSync(path.join(root, f), 'utf8');
    } catch {
      content = '\0missing';
    }
    h.update(`file ${f}\0${sha(content)}\n`);
  }
  h.update(`evidenceDir ${config.evidenceDir}
`);
  h.update(`targets ${JSON.stringify([...targets].map((t) => t.split(path.sep).join('/')).sort())}
`);
  h.update(`stryker ${JSON.stringify({ ...strykerStaticOptions(), ...strykerPoolOption(root), timeout: config.verify.mutationTimeoutMinutes, concurrency: config.verify.mutationConcurrency ?? null })}\n`);
  // How Timeouts are re-checked decides which count as kills.
  h.update(`recheck ${JSON.stringify({ concurrency: RECHECK_CONCURRENCY, timeoutFactor: RECHECK_TIMEOUT_FACTOR, max: MAX_RECHECK_TIMEOUTS })}\n`);
  h.update(`core ${installedVersion(root, '@stryker-mutator/core')}\n`);
  h.update(`vitest-runner ${installedVersion(root, '@stryker-mutator/vitest-runner')}\n`);
  h.update(`lemmata ${ownVersion()}\n`);
  h.update(`node ${process.version}\n`);
  return h.digest('hex');
}

/** Open the per-rule score cache; a missing or corrupt file is an empty cache. */
export function openMutationCache(root: string, file: string = mutationCacheFile(root)): MutationCache {
  let dirty = false;
  let data: CacheFile = { version: 4, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; entries?: Record<string, CacheEntry> };
    if (typeof parsed?.entries === 'object' && parsed.entries !== null) {
      if (parsed.version === 4) data = { version: 4, entries: parsed.entries };
      else if (parsed.version === 3) {
        for (const [id, e] of Object.entries(parsed.entries)) if (e && typeof e === 'object' && e.unavailable !== undefined) data.entries[id] = e;
      }
    }
  } catch {
    // missing or corrupt: start empty
  }
  return {
    get(ruleId, key) {
      const e = Object.hasOwn(data.entries, ruleId) ? data.entries[ruleId] : undefined;
      if (!e || e.key !== key || !Number.isInteger(e.covered) || !Number.isInteger(e.killed)) return null;
      if (e.unavailable === undefined) {
        if (typeof e.counts !== 'object' || e.counts === null || !Array.isArray(e.survivors)) return null;
        return { covered: e.covered, killed: e.killed, survivors: e.survivors, counts: e.counts, ...(Array.isArray(e.unreached) ? { unreached: e.unreached } : {}) };
      }
      if (!CACHED_UNAVAILABLE.has(e.unavailable)) return null;
      const strikes = Number.isInteger(e.strikes) && e.strikes! >= 1 ? e.strikes! : 1;
      return { covered: e.covered, killed: e.killed, unavailable: e.unavailable as CachedUnavailable, strikes };
    },
    set(ruleId, key, v) {
      data.entries[ruleId] = {
        key,
        covered: v.covered,
        killed: v.killed,
        ...(v.unavailable ? { unavailable: v.unavailable, strikes: v.strikes ?? 1 } : {}),
        ...(v.survivors ? { survivors: v.survivors } : {}),
        ...(v.counts ? { counts: v.counts } : {}),
        ...(v.unreached ? { unreached: v.unreached } : {}),
      };
      dirty = true;
    },
    async save() {
      if (!dirty) return;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(data));
    },
  };
}
