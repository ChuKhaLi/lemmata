import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { glob } from 'tinyglobby';
import { nodeModulesDirs } from '../invert/link.js';
import type { GuardSettings } from '../runtime/guard.js';

function real(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** A symlink target is only trusted as a node_modules dir when it is named so and does not cover the repo itself. */
function trustedNodeModules(target: string | null, rootReal: string | null): string | null {
  if (!target || fold(path.basename(target)) !== 'node_modules' || path.parse(target).root === target) return null;
  if (rootReal) {
    const rel = path.relative(fold(target), fold(rootReal));
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return null;
  }
  return target;
}

/** A lemmata dir is only trusted when it is a dist dir holding the guard module. */
function trustedDist(target: string | null): string | null {
  if (!target || fold(path.basename(target)) !== 'dist') return null;
  return existsSync(path.join(target, 'runtime', 'guard.js')) || existsSync(path.join(target, 'runtime', 'guard.ts')) ? target : null;
}

/** Absolute path of the runtime module `name` next to the running one: `.js` when running from dist, `.ts` from src. */
function runtimeModulePath(name: string): string {
  const here = fileURLToPath(import.meta.url);
  const ext = path.extname(here) === '.ts' ? '.ts' : '.js';
  return path.resolve(path.dirname(here), '..', 'runtime', `${name}${ext}`);
}

/** File URL of the guard module next to the running one: `.js` when running from dist, `.ts` from src. */
export function guardModuleUrl(): string {
  return pathToFileURL(runtimeModulePath('guard')).href;
}

/** File URL of the plugin that writes down imports, next to the running one. */
export const importLogModuleUrl = (): string => pathToFileURL(runtimeModulePath('importLog')).href;

/**
 * Absolute path of the running CLI's witness runtime (`.js` from dist, `.ts` from src): evidence always loads this
 * copy for `lemmata/witness`, never the one the checked repo resolves.
 */
export function witnessModulePath(): string {
  return runtimeModulePath('witness');
}

/**
 * Whether the judge (`judgePath`, the running witness runtime) lies inside the repo `root` it checks, other than in
 * an installed package under a node_modules dir: then the judge is the code under test.
 */
export function judgeInsideRepo(root: string, judgePath: string): boolean {
  const rel = path.relative(fold(path.resolve(root)), fold(path.resolve(judgePath)));
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).includes('node_modules');
}

/**
 * The settings the import guard runs with for one evidence run of `root`. guardRoot: the absolute repo root when `root`
 * is a package inside it (a package-root suite).
 */
export async function guardSettings(
  root: string,
  opts: { evidenceDir?: string; buildOutputs?: string[]; logFile: string | null; runKey?: string | null; guardRoot?: string },
): Promise<GuardSettings> {
  const allow = new Set<string>();
  const add = (p: string | null): void => {
    if (p) allow.add(p);
  };
  const rootReal = real(root);
  // The root, its realpath and its trusted node_modules dirs; for a package-root suite the repo root (guardRoot) too,
  // by the same rules, so the package's tests may import the repo's shared code and hoisted packages.
  for (const dir of opts.guardRoot === undefined ? [root] : [root, opts.guardRoot]) {
    const dirReal = real(dir);
    add(path.resolve(dir));
    add(dirReal);
    for (const rel of await nodeModulesDirs(dir)) add(trustedNodeModules(real(path.join(dir, rel, 'node_modules')), dirReal));
  }
  // The lemmata the repo resolves (the generated config imports the guard from it) and the running one.
  try {
    // package.json is not in the exports map, so resolve a subpath that is and walk up from dist/runtime/.
    const g = createRequire(path.join(root, 'package.json')).resolve('lemmata/guard');
    add(trustedDist(real(path.resolve(path.dirname(g), '..'))));
  } catch {
    // not installed in the repo
  }
  add(trustedDist(real(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist'))));
  const globbed =
    opts.buildOutputs && opts.buildOutputs.length > 0
      ? await glob(opts.buildOutputs, { cwd: root, dot: true, onlyFiles: true, absolute: true })
      : [];
  // Vite reports resolved ids by realpath: when the root is reached through a junction or symlink, the spelled
  // paths would never match, so the evidence dir and the build files are listed in both spellings.
  const withReal = (list: string[], realOf: (p: string) => string | null): string[] => {
    const out = new Map<string, string>();
    for (const p of list) {
      for (const v of [p, realOf(p)]) if (v && !out.has(fold(path.resolve(v)))) out.set(fold(path.resolve(v)), v);
    }
    return [...out.values()];
  };
  const evidence = opts.evidenceDir ? path.resolve(root, opts.evidenceDir) : null;
  // The evidence dir may not exist yet (the trial creates a sibling): spell it under the root's realpath.
  const evidenceReal = (p: string): string | null => real(p) ?? (rootReal ? path.join(rootReal, path.relative(path.resolve(root), p)) : null);
  return {
    allowDirs: [...allow],
    evidenceDirs: evidence ? withReal([evidence], evidenceReal) : [],
    buildFiles: withReal(globbed, real),
    logFile: opts.logFile,
    runKey: opts.runKey ?? null,
    witness: witnessModulePath(),
  };
}
