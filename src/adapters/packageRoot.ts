import path from 'node:path';
import { AdapterError, MutationUnavailableError, type LanguageAdapter, type RunOpts, type RunResult, type TypeErrorEntry } from './types.js';

const toPosix = (p: string): string => p.split(path.win32.sep).join('/');
const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const isAbsolute = (p: string): boolean => path.posix.isAbsolute(p) || path.win32.isAbsolute(p);

/**
 * A repo-relative posix path as a path relative to the package root `suiteRoot` (itself repo-relative posix). Throws
 * when the path is not inside the package root.
 */
export function toPackagePath(suiteRoot: string, repoRel: string): string {
  const base = path.posix.normalize(toPosix(suiteRoot)).replace(/\/+$/, '');
  const p = path.posix.normalize(toPosix(repoRel));
  if (isAbsolute(repoRel) || !fold(p).startsWith(fold(base) + '/') || p.length === base.length + 1) {
    throw new AdapterError(`${repoRel} is not inside the suite root ${suiteRoot}`);
  }
  return p.slice(base.length + 1);
}

/**
 * A path relative to the package root `suiteRoot` as a repo-relative posix path (`..` segments resolved, so
 * `../shared/x.ts` under `shop/worker` is `shop/shared/x.ts`). Absolute paths are returned unchanged.
 */
export function toRepoPath(suiteRoot: string, pkgRel: string): string {
  if (isAbsolute(pkgRel)) return pkgRel;
  return path.posix.normalize(path.posix.join(toPosix(suiteRoot), toPosix(pkgRel)));
}

/**
 * Maps package-relative result paths back to repo-relative ones in the caller's own spelling: a path that names one of
 * `inputs` (repo-relative paths the caller passed in) comes back exactly as the caller spelled it, and anything else is
 * joined to the package root as the inputs spell it (on win32 the config's `root` may differ in case from globbed
 * evidence paths, and verify matches results against those exactly). Without inputs the config's spelling is used.
 */
function repoMapper(suiteRoot: string, inputs: string[]): (p: string) => string {
  const own = new Map<string, string>();
  let rootSpelling: string | undefined;
  const baseLen = path.posix.normalize(toPosix(suiteRoot)).replace(/\/+$/, '').length;
  for (const f of inputs) {
    const p = path.posix.normalize(toPosix(f));
    own.set(fold(toPackagePath(suiteRoot, f)), p);
    rootSpelling ??= p.slice(0, baseLen);
  }
  const base = rootSpelling ?? suiteRoot;
  return (p) => own.get(fold(path.posix.normalize(toPosix(p)))) ?? toRepoPath(base, p);
}

/**
 * `inner` run inside the package root `suiteRoot` (repo-relative posix) of a repo: paths go in package-relative and
 * come back repo-relative (in the spelling of the paths passed in), the import guard also allows the repo root (shared
 * code, hoisted packages), and build outputs are not passed on (they are repo-relative globs). Mutation testing is not
 * available.
 */
export function packageAdapter(inner: LanguageAdapter, suiteRoot: string): LanguageAdapter {
  const pkg = (p: string): string => toPackagePath(suiteRoot, p);
  return {
    name: `${inner.name}@${suiteRoot}`,
    async runTests(root: string, files: string[], opts?: RunOpts): Promise<RunResult> {
      const inOpts: RunOpts = { ...opts, buildOutputs: [], guardRoot: root };
      if (opts?.evidenceDir !== undefined) inOpts.evidenceDir = pkg(opts.evidenceDir);
      if (typeof opts?.vitestConfig === 'string') inOpts.vitestConfig = pkg(opts.vitestConfig);
      const inputs = [...files, ...(opts?.evidenceDir !== undefined ? [opts.evidenceDir] : []), ...(typeof opts?.vitestConfig === 'string' ? [opts.vitestConfig] : [])];
      const repo = repoMapper(suiteRoot, inputs);
      const repoOrNull = (p: string | null): string | null => (p === null ? null : repo(p));
      const r = await inner.runTests(path.join(root, suiteRoot), files.map(pkg), inOpts);
      const out: RunResult = {
        outcomes: r.outcomes.map((o) => ({ ...o, file: repo(o.file) })),
        witnessed: new Map([...r.witnessed].map(([id, set]) => [id, new Set([...set].map(repo))])),
        runErrors: r.runErrors,
        loadFailures: r.loadFailures.map((f) => ({ ...f, file: repo(f.file) })),
        properties: new Map([...r.properties].map(([id, byFile]) => [id, new Map([...byFile].map(([f, v]) => [repo(f), v]))])),
      };
      if (r.guardRefusals) out.guardRefusals = r.guardRefusals.map((g) => ({ ...g, importer: repoOrNull(g.importer) }));
      if (r.witnessRefusals) out.witnessRefusals = r.witnessRefusals.map((w) => ({ ...w, caller: repoOrNull(w.caller), file: repo(w.file) }));
      return out;
    },
    async runMutation(): Promise<never> {
      throw new MutationUnavailableError('package-suite', 'mutation testing is not available for a package-root suite');
    },
    async typecheck(root: string, files: string[], opts?: { overlayRoot?: string; tsconfig?: string | null }): Promise<TypeErrorEntry[]> {
      const inOpts: { overlayRoot?: string; tsconfig?: string | null } = { ...opts };
      if (opts?.overlayRoot !== undefined) inOpts.overlayRoot = path.join(opts.overlayRoot, suiteRoot);
      if (typeof opts?.tsconfig === 'string') inOpts.tsconfig = pkg(opts.tsconfig);
      const repo = repoMapper(suiteRoot, typeof opts?.tsconfig === 'string' ? [...files, opts.tsconfig] : files);
      const errors = await inner.typecheck(path.join(root, suiteRoot), files.map(pkg), inOpts);
      return errors.map((e) => ({ ...e, file: repo(e.file) }));
    },
  };
}
