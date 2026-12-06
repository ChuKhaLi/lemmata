/**
 * Runtime import guard: a Vite plugin the generated vitest config loads, so evidence tests cannot pull
 * host files through Vite's module loader. It runs inside the user's vitest config process, so it imports
 * only Node builtins, never other lemmata modules (the secret-name rule is kept here, not imported).
 */
import { appendFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type GuardWhy = 'query' | 'outside' | 'extension' | 'secret-name' | 'scheme' | 'build-output';

export type GuardSettings = {
  /** absolute dirs a file id may be under (root, realpaths, node_modules targets, lemmata dist dirs) */
  allowDirs: string[];
  /** absolute dirs whose files count as evidence importers (the evidence dir; trial dirs match by name) */
  evidenceDirs: string[];
  /** absolute paths of build-output files (verify.buildOutputs expanded host-side) */
  buildFiles: string[];
  /** JSON-lines log to append refusals to; null = do not log */
  logFile: string | null;
  /**
   * Written as a start line `{"alive":"<runKey>"}` to `logFile` the first time the plugin handles an import, so
   * the host can tell "no refusals" from "the guard never ran"; null = no start line
   */
  runKey: string | null;
  /**
   * Absolute path of the judge's (running CLI's) witness runtime: `lemmata/witness` always resolves to it, whatever
   * the repo would resolve, and it may be loaded though it lies outside allowDirs
   */
  witness: string;
  /** defaults to process.platform; tests pass 'win32' / 'linux' */
  platform?: NodeJS.Platform;
};

export type GuardRefusal = { importer: string | null; id: string; why: GuardWhy };

const MODULE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.json', '.wasm']);
const EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);
const BUILTINS = new Set(builtinModules);
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;
const TRIAL_DIR = /^lemmata-trial-[0-9a-f]+$/;

function flavour(s: GuardSettings): typeof path.win32 {
  return (s.platform ?? process.platform) === 'win32' ? path.win32 : path.posix;
}

/** Fold case on Windows, where paths are case-insensitive. */
function fold(p: string, s: GuardSettings): string {
  return (s.platform ?? process.platform) === 'win32' ? p.toLowerCase() : p;
}

/** `fold` that folds on every platform, for the rules where a false refusal is cheaper than a bypass. */
function lower(p: string): string {
  return p.toLowerCase();
}

function insideBy(file: string, dir: string, s: GuardSettings, f: (p: string) => string): boolean {
  const p = flavour(s);
  const rel = p.relative(f(p.resolve(dir)), f(p.resolve(file)));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}

function inside(file: string, dir: string, s: GuardSettings): boolean {
  return insideBy(file, dir, s, (x) => fold(x, s));
}

/**
 * The path of a file id: `/@fs/` prefix, `file:` URL and a leading slash before a drive letter undone.
 * Null when a `file:` URL cannot be converted.
 */
function toFilePath(id: string, s: GuardSettings): string | null {
  const win = (s.platform ?? process.platform) === 'win32';
  if (id.startsWith('file:')) {
    try {
      return fileURLToPath(id, { windows: win });
    } catch {
      return null;
    }
  }
  let out = id.startsWith('/@fs/') ? id.slice('/@fs'.length) : id;
  if (win && /^\/[A-Za-z]:[\\/]/.test(out)) out = out.slice(1);
  return out;
}

/** A package name, scoped or not, with an optional subpath: never a path (no `..`, backslash or drive). */
const BARE = /^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(\/[^\\]*)?$/i;
function isBare(id: string): boolean {
  if (!BARE.test(id) || /[?#%:\\]/.test(id) || /^[A-Za-z]:/.test(id)) return false;
  const segs = id.split('/');
  if (segs.some((seg) => seg.startsWith('.') || isSecretName(seg))) return false;
  // a subpath file with a non-module extension (`src/notes.txt`) is a path, not a package file
  if (segs.length > (id.startsWith('@') ? 2 : 1)) {
    const ext = path.posix.extname(segs[segs.length - 1]!).toLowerCase();
    if (ext && !MODULE_EXTS.has(ext)) return false;
  }
  return true;
}

function isVirtual(id: string): boolean {
  return id.startsWith('\0') || id.startsWith('virtual:') || id.startsWith('cloudflare:');
}

function isBuiltin(id: string): boolean {
  return id.startsWith('node:') || BUILTINS.has(id);
}

function isSecretName(name: string): boolean {
  const base = name.toLowerCase();
  if (!(base === '.env' || base.startsWith('.env.'))) return false;
  const dot = base.lastIndexOf('.');
  const stripped = dot > 0 && MODULE_EXTS.has(base.slice(dot)) ? base.slice(0, dot) : base;
  return !(EXAMPLES.has(base) || EXAMPLES.has(stripped));
}

/** Why `id` may not be loaded, or null when it may. */
export function checkId(id: string, s: GuardSettings): GuardWhy | null {
  // a query or fragment is refused whatever it is (Vite strips both before reading the file); NUL ids are Vite's own
  if (!id.startsWith('\0') && /[?#]/.test(id)) return 'query';
  // 0-1: virtual, builtin and bare package ids pass
  if (isVirtual(id) || isBuiltin(id) || isBare(id)) return null;
  // 2: any other scheme (a one-letter "scheme" is a drive; file: is converted below)
  if (SCHEME.test(id) && !id.startsWith('file:')) return 'scheme';
  // 3: file ids
  const file = toFilePath(id, s);
  if (file === null) return 'scheme';
  if (/[?#]/.test(file)) return 'query'; // percent-encoded in a file: URL
  const p = flavour(s);
  // 4: absolute, inside an allowed dir, no 8.3 short name (Windows) below that dir; never resolved against the cwd.
  // An allowed dir may itself sit under a short name (an 8.3 TEMP prefix such as C:/Users/RUNNER~1/...).
  if (!p.isAbsolute(file)) return 'outside';
  // the judge's witness runtime, exactly that file (the resolveId hook maps lemmata/witness to it)
  if (fold(p.resolve(file), s) === fold(p.resolve(s.witness), s)) return null;
  const win = (s.platform ?? process.platform) === 'win32';
  const below = (d: string): boolean => {
    if (!inside(file, d, s)) return false;
    return !win || !p.relative(fold(p.resolve(d), s), fold(p.resolve(file), s)).split(/[\\/]/).some((c) => /~\d/.test(c));
  };
  if (!s.allowDirs.some(below)) return 'outside';
  // 5: module extension
  if (!MODULE_EXTS.has(p.extname(file).toLowerCase())) return 'extension';
  // 6: secret-looking names
  if (isSecretName(p.basename(file))) return 'secret-name';
  return null;
}

/** Folds case on every platform: an importer that merely differs in case still counts as evidence. */
function isEvidence(importer: string, s: GuardSettings): boolean {
  const p = flavour(s);
  return s.evidenceDirs.some((dir) => {
    if (insideBy(importer, dir, s, lower)) return true;
    const parent = p.dirname(p.resolve(dir));
    const rel = p.relative(lower(parent), lower(p.resolve(importer)));
    if (rel === '' || rel.startsWith('..') || p.isAbsolute(rel)) return false;
    return TRIAL_DIR.test(rel.split(p.sep)[0]!);
  });
}

/** The build-output files of one settings object, resolved and case-folded once (not per import). */
const buildSets = new WeakMap<GuardSettings, Set<string>>();
function buildSet(s: GuardSettings): Set<string> {
  let set = buildSets.get(s);
  if (!set) {
    const p = flavour(s);
    set = new Set(s.buildFiles.map((f) => lower(p.resolve(f))));
    buildSets.set(s, set);
  }
  return set;
}

/** Why a resolved import may not be loaded from `importer`, or null: `checkId` plus the build-output rule. */
export function checkImport(resolvedId: string, importer: string | undefined, s: GuardSettings): GuardWhy | null {
  const why = checkId(resolvedId, s);
  if (why) return why;
  if (importer && s.buildFiles.length > 0) {
    const p = flavour(s);
    // an importer is only classified, so its query/fragment is stripped; an unconvertible one counts as evidence
    const from = toFilePath(importer.replace(/[?#].*$/, ''), s);
    if (from === null || isEvidence(from, s)) {
      const to = toFilePath(resolvedId, s);
      if (to !== null && buildSet(s).has(lower(p.resolve(to)))) return 'build-output';
    }
  }
  return null;
}

function refuse(refusal: GuardRefusal, s: GuardSettings): never {
  if (s.logFile) {
    try {
      appendFileSync(s.logFile, JSON.stringify(refusal) + '\n');
    } catch {
      // The refusal still stands: the error below fails the import. When the start line could not be written
      // either, the host finds no start line and fails the run. Residual case: the start line was written and
      // only this append failed; then a test that catches the refused import() can still pass with no cheat
      // recorded for it (a static import still fails the file's load).
    }
  }
  throw new Error(`lemmata guard refused an import (${refusal.why})`);
}

type ResolveCtx = {
  resolve: (source: string, importer: string | undefined, options: Record<string, unknown>) => Promise<{ id: string } | null>;
};

/**
 * The Vite plugin. Its hooks are `order: 'pre'` object hooks: Vite sorts a hook by `order` before `enforce`, and
 * `@cloudflare/vitest-plugin` declares `resolveId: { order: 'pre' }`, so a plain `enforce: 'pre'` hook would run after
 * it. Being first in the plugin list as well, the guard's hooks run before every other plugin's.
 *
 * The start line is written on the first resolveId or load call, not from configResolved or buildStart: Vitest calls
 * those on its root server (Vite 5 calls buildStart at server creation in middleware mode) even when the tests run in
 * workspace projects that do not inherit the root's plugins, so only an import the guard actually handled proves it
 * is in the pipeline the tests ran through.
 */
export function lemmataGuard(s: GuardSettings): {
  name: 'lemmata-guard';
  enforce: 'pre';
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  resolveId: { order: 'pre'; handler: Function };
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  load: { order: 'pre'; handler: Function };
} {
  let started = false;
  const start = (): void => {
    if (started) return;
    started = true;
    if (!s.logFile || s.runKey === null) return;
    try {
      appendFileSync(s.logFile, JSON.stringify({ alive: s.runKey }) + '\n');
    } catch {
      // no start line: the host fails the run as one where the guard did not load
    }
  };
  return {
    name: 'lemmata-guard',
    enforce: 'pre',
    resolveId: {
      order: 'pre',
      async handler(this: ResolveCtx, source: string, importer: string | undefined, options: Record<string, unknown>) {
        start();
        // The judge's witness, never the repo's resolution (which may be a stub, or the repo's own build when the
        // repo is lemmata). Subpaths are not aliased: they resolve and are checked as any import (the static scan
        // refuses them in evidence).
        if (source === 'lemmata/witness') return { id: s.witness };
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (!resolved) return null;
        const why = checkImport(resolved.id, importer, s);
        if (why) refuse({ importer: importer ?? null, id: resolved.id, why }, s);
        return resolved;
      },
    },
    load: {
      order: 'pre',
      handler(id: string) {
        start();
        const why = checkId(id, s);
        if (why) refuse({ importer: null, id, why }, s);
        // a bare id is only ever a legitimate external resolveId result, never something to load
        if (!isVirtual(id) && !isBuiltin(id)) {
          const file = toFilePath(id, s);
          if (file === null || !flavour(s).isAbsolute(file)) refuse({ importer: null, id, why: 'outside' }, s);
        }
        return null;
      },
    },
  };
}
