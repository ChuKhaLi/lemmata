import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { linkPackageModules, newOverlayDir, removeOverlay } from '../adapters/overlay.js';
import { typecheck } from '../adapters/typecheck.js';
import type { TypeErrorEntry } from '../adapters/types.js';
import type { Config } from '../config.js';
import { isSourcePath } from '../init/files.js';
import { listSuites } from '../suites.js';
import { evidenceImports, exportedNames } from './exports.js';
import { git, gitSummaryProblems, patchedContents, patchPaths, unsupportedHeaders } from './patch.js';

export type SeedCheck = { ok: true; typecheck: 'passed' | 'skipped' } | { ok: false; problems: string[] };

/** Dirs never part of a source diff: tooling and every suite's evidence dir. */
export function suiteExclude(config: Config): string[] {
  return ['.lemmata/', 'docs/', ...listSuites(config).map((s) => s.evidenceDir.replace(/\/+$/, '') + '/')];
}

/** Paths a seed may never touch: suiteExclude plus plain-path `protected` files (setup files, tsconfigs). */
export function seedExclude(config: Config): string[] {
  const files = config.protected.filter((p) => !/[*?[\]{}()!]/.test(p)).map((p) => p.replace(/^\.\//, ''));
  return [...suiteExclude(config), ...files];
}

const TS = /\.(c|m)?tsx?$/;

/** Paths from `git apply --numstat -z`: "add\tdel\tpath\0", or "add\tdel\t\0src\0dst\0" for a rename. */
function numstatPaths(out: string): string[] {
  const parts = out.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const f = parts[i]!.split('\t');
    if (f.length < 3) continue;
    if (f[2] !== '') paths.push(f[2]!);
    else {
      paths.push(parts[i + 1] ?? '', parts[i + 2] ?? '');
      i += 2;
    }
  }
  return paths.filter(Boolean);
}
const excluded = (p: string, exclude: string[]): boolean =>
  exclude.some((x) => p === x.replace(/\/$/, '') || p.startsWith(x.endsWith('/') ? x : x + '/'));

/** Error messages per file, so a count can be compared before and after (line numbers move). */
function byFile(errors: TypeErrorEntry[], wanted: Set<string>, mapFile: (f: string) => string | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of errors) {
    const f = mapFile(e.file);
    if (f === null || !wanted.has(f)) continue;
    out.set(f, [...(out.get(f) ?? []), e.message]);
  }
  return out;
}

/**
 * Type errors of `contents` (path → text, null = absent) placed in an overlay over the real tree, by file.
 * Both sides of the comparison go through here, so uncommitted working-tree edits never count.
 */
async function typecheckContents(root: string, contents: Map<string, string | null>, wanted: Set<string>, tsconfig: string | null): Promise<Map<string, string[]>> {
  const overlay = newOverlayDir(root);
  const overlayRel = path.relative(root, overlay).split(path.sep).join('/');
  const links: string[] = [];
  const listed: string[] = [];
  let errors: TypeErrorEntry[] = [];
  try {
    for (const [p, text] of contents) {
      if (text === null) continue;
      const abs = path.join(overlay, ...p.split('/'));
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, text, 'utf8');
      listed.push(`${overlayRel}/${p}`);
    }
    await linkPackageModules(root, overlay, [...contents.keys()], links);
    if (listed.length > 0) errors = await typecheck(root, listed, { overlayRoot: overlay, tsconfig });
  } finally {
    const warning = await removeOverlay(overlay, links, path.dirname(overlay));
    if (warning) throw new Error(warning);
  }
  return byFile(errors, wanted, (f) => (f.startsWith(`${overlayRel}/`) ? f.slice(overlayRel.length + 1) : null));
}

/** Type errors the patched files have that the same files at HEAD do not (compared by message). */
async function newTypeErrors(root: string, patch: string, tsPaths: string[], tsconfig: string | null): Promise<string[]> {
  const wanted = new Set(tsPaths);
  const head = new Map<string, string | null>();
  for (const p of tsPaths) head.set(p, await git(root, ['show', `HEAD:${p}`]).catch(() => null));
  const before = await typecheckContents(root, head, wanted, tsconfig);
  const now = await typecheckContents(root, await patchedContents(root, patch, tsPaths), wanted, tsconfig);

  const problems: string[] = [];
  for (const [f, msgs] of now) {
    const old = [...(before.get(f) ?? [])];
    for (const m of msgs) {
      const i = old.indexOf(m);
      if (i >= 0) old.splice(i, 1);
      else problems.push(`new type error in ${f}: ${m}`);
    }
  }
  return problems;
}

/**
 * Deterministic checks every seed passes before it is written or used: non-empty, only allowed source
 * files, applies at HEAD, and no new type errors in the TypeScript files it touches.
 */
export async function checkSeed(
  root: string,
  patch: string,
  allowed: string[],
  /** evidenceDirs: when given, a seed may not remove an export the locked evidence imports. */
  opts: {
    exts: string[];
    exclude: string[];
    evidenceDirs?: string[];
    /** verify.tsconfig */
    tsconfig?: string | null;
    /** invert --spec: only evidence for these rules runs, so only it must keep its imports */
    onlyRules?: string[];
  },
): Promise<SeedCheck> {
  if (patch.trim() === '') return { ok: false, problems: ['empty patch'] };
  const problems: string[] = [];
  // Only plain content edits, new files and deletions of regular files: no renames, copies, mode changes,
  // symlinks or submodules, and no quoted names (git's view and ours must be the same list of paths).
  problems.push(...unsupportedHeaders(patch));
  problems.push(...(await gitSummaryProblems(root, patch).catch(() => [])));
  const headerPaths = patchPaths(patch);
  let gitPaths: string[] = [];
  try {
    gitPaths = numstatPaths(await git(root, ['apply', '--numstat', '-z', '--binary', '-'], patch));
  } catch (e) {
    problems.push(`does not parse as a patch: ${(e as Error).message}`);
  }
  for (const p of gitPaths) if (!headerPaths.includes(p)) problems.push(`section without a diff --git header: ${p}`);
  const paths = [...new Set([...headerPaths, ...gitPaths])];
  for (const p of paths) {
    if (!isSourcePath(p, opts.exts) || excluded(p, opts.exclude)) problems.push(`not a source file: ${p}`);
    else if (!allowed.includes(p)) problems.push(`outside the allowed files: ${p}`);
  }
  try {
    await git(root, ['apply', '--check', '--cached', '--binary', '-'], patch);
  } catch (e) {
    problems.push(`does not apply at HEAD: ${(e as Error).message}`);
  }
  if (problems.length > 0) return { ok: false, problems };

  const tsPaths = paths.filter((p) => TS.test(p));
  // A seed that removes something the locked evidence imports only breaks the evidence (breaks-evidence),
  // it never measures it: keep every export the evidence uses.
  if (opts.evidenceDirs !== undefined && tsPaths.length > 0) {
    const imports = await evidenceImports(root, opts.evidenceDirs, tsPaths, opts.onlyRules);
    if (imports.size > 0) {
      // Apply to every file the patch touches: a scratch repo holding only the imported modules would
      // reject the sections for the others ("No such file or directory").
      const after = await patchedContents(root, patch, paths);
      for (const [mod, uses] of imports) {
        const before = exportedNames((await git(root, ['show', `HEAD:${mod}`]).catch(() => '')) ?? '');
        const now = exportedNames(after.get(mod) ?? '');
        for (const u of uses) {
          if (before.has(u.name) && !now.has(u.name)) {
            problems.push(`removes export ${u.name} of ${mod} that the locked evidence imports (${u.file}); keep it and change behaviour only`);
          }
        }
      }
      if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
    }
  }
  if (tsPaths.length === 0) return { ok: true, typecheck: 'skipped' };
  // Only the default tsconfig may be absent; a configured one that is missing is an AdapterError from typecheck, as in verify.
  if (opts.tsconfig == null && !existsSync(path.join(root, 'tsconfig.json'))) return { ok: true, typecheck: 'skipped' };
  const typeProblems = await newTypeErrors(root, patch, tsPaths, opts.tsconfig ?? null);
  return typeProblems.length > 0 ? { ok: false, problems: typeProblems } : { ok: true, typecheck: 'passed' };
}
