import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * One package of the pinned closure: its real directory and package.json, how it was found (`from`: index of the
 * package whose package.json declares it, -1 for fast-check itself, resolved from the base; `name`: the dependency
 * name), and every module or JSON file under it as `[path relative to dir, sha256]` (see packageFiles).
 */
export type PinnedPackage = { name: string; from: number; dir: string; pkgFile: string; files: [string, string][] };
/**
 * fast-check as the host resolves it from `base` before the run: the closure of packages it loads (fast-check, then
 * its `dependencies`, recursively, each resolved from its dependent's package.json, deduped by real path) and the
 * CommonJS and ESM entry files the setup file will require (real paths inside fast-check's directory; null when that
 * build has no entry or could not be resolved, with `problems` saying why). `pin` is null when fast-check does not
 * resolve from `base`, or when the closure cannot be pinned (`problems` then holds the reason and nothing is loaded).
 */
export type FastCheckPin = {
  base: string;
  pin: { packages: PinnedPackage[]; cjs: string | null; esm: string | null; problems: string[]; refused: string | null } | null;
};


const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

type Json = Record<string, unknown>;

/** Target of an `exports` entry under the conditions an ESM import on Node uses (as the runtime reads it). */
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
    if (Object.hasOwn(entry, cond)) {
      const t = esmTarget((entry as Json)[cond]);
      if (t) return t;
    }
  }
  return null;
}

const inside = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * Every regular file under `root`, whatever its extension (nested node_modules, `.node` addons and extension-less files
 * included, so a file added later is an extra file), as `[relative path, sha256]`, sorted. Entries are visited in name
 * order with lstat: a symlink is followed through its real path only when that stays inside `root`, a real directory
 * is walked once, and anything else (a link leaving the package, a socket, a device) throws. The setup file walks the
 * same way.
 */
export function packageFiles(root: string): [string, string][] {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  const walk = (real: string, rel: string): void => {
    if (seen.has(real)) return;
    seen.add(real);
    const names = readdirSync(real).sort();
    for (const name of names) {
      const p = path.join(real, name);
      const r = rel === '' ? name : path.join(rel, name);
      const l = lstatSync(p);
      let target = p;
      let st = l;
      if (l.isSymbolicLink()) {
        target = realpathSync(p);
        if (!inside(root, target)) throw new Error(`${path.join(root, r)} links outside the package`);
        st = statSync(target);
      }
      if (st.isDirectory()) walk(target, r);
      else if (st.isFile()) out.push([r, sha256(target)]);
      else throw new Error(`${path.join(root, r)} is not a regular file or directory`);
    }
  };
  walk(root, '');
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * Pins fast-check for each base (evidence files, then the repo root's package.json), in the trusted host before the
 * run. The setup file re-resolves every package of the closure the same way, re-hashes all their files (refusing any
 * changed, missing or extra file) with builtins it captured at load, and only then requires fast-check's pinned
 * entries; anything else is a problem, never a load.
 */
export function fastCheckPins(bases: string[]): FastCheckPin[] {
  const filesByDir = new Map<string, [string, string][]>();
  const filesOf = (dir: string): [string, string][] => {
    let f = filesByDir.get(dir);
    if (f === undefined) {
      f = packageFiles(dir);
      filesByDir.set(dir, f);
    }
    return f;
  };
  return bases.map((base): FastCheckPin => {
    let req: NodeJS.Require;
    let pkgFile: string;
    try {
      req = createRequire(base);
      pkgFile = realpathSync(req.resolve('fast-check/package.json'));
    } catch {
      return { base, pin: null };
    }
    const dir = path.dirname(pkgFile);
    const problems: string[] = [];
    let cjs: string | null = null;
    let esm: string | null = null;
    try {
      const main = realpathSync(req.resolve('fast-check'));
      if (!inside(dir, main)) throw new Error('its entry resolves outside the package');
      cjs = main;
    } catch (e) {
      problems.push(`CommonJS build: ${(e as Error).message}`);
    }
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as Json;
      const exp = pkg.exports;
      const dot = exp && typeof exp === 'object' && !Array.isArray(exp) && Object.hasOwn(exp, '.') ? (exp as Json)['.'] : exp;
      const rel = (dot !== undefined ? esmTarget(dot) : null) ?? (typeof pkg.module === 'string' ? pkg.module : null);
      if (rel !== null) {
        const target = realpathSync(path.resolve(dir, rel));
        if (!inside(dir, target)) throw new Error('its ESM entry resolves outside the package');
        esm = target;
      }
    } catch (e) {
      problems.push(`ESM build: ${(e as Error).message}`);
    }
    // The dependency closure, breadth first, deduped by real package.json path.
    const packages: PinnedPackage[] = [];
    let refused: string | null = null;
    try {
      packages.push({ name: 'fast-check', from: -1, dir, pkgFile, files: filesOf(dir) });
      for (let i = 0; i < packages.length; i++) {
        const deps = (JSON.parse(readFileSync(packages[i]!.pkgFile, 'utf8')) as Json).dependencies;
        if (deps === undefined || deps === null) continue;
        if (typeof deps !== 'object' || Array.isArray(deps)) throw new Error(`${packages[i]!.pkgFile}: dependencies is not an object`);
        for (const name of Object.keys(deps).sort()) {
          const depFile = realpathSync(createRequire(packages[i]!.pkgFile).resolve(`${name}/package.json`));
          if (packages.some((p) => p.pkgFile === depFile)) continue;
          const depDir = path.dirname(depFile);
          packages.push({ name, from: i, dir: depDir, pkgFile: depFile, files: filesOf(depDir) });
        }
      }
    } catch (e) {
      refused = `the fast-check package closure cannot be pinned: ${(e as Error).message}`;
    }
    return { base, pin: { packages, cjs, esm, problems, refused } };
  });
}
