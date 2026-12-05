import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { glob } from 'tinyglobby';
import type { PlanDoc, SpecDoc } from '../specs/types.js';

const run = promisify(execFile);
const BS = String.fromCharCode(92);
const NUL = String.fromCharCode(0);

function posix(p: string): string {
  return p.split(BS).join('/');
}

export function isTestPath(p: string): boolean {
  const q = posix(p);
  if (/\.(test|spec)\.[^/]+$/.test(q)) return true;
  return q
    .split('/')
    .slice(0, -1)
    .some((seg) => seg === 'test' || seg === 'tests' || seg === '__tests__' || seg === '__snapshots__');
}

export function isSourcePath(p: string, exts: string[]): boolean {
  return exts.includes(extname(p)) && !isTestPath(p);
}

function backticked(line: string): string[] {
  return [...line.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]!);
}

export function planFilesFor(spec: SpecDoc, plans: PlanDoc[]): string[] {
  const out = new Set<string>();
  for (const plan of plans) {
    if (plan.specPath !== spec.path) continue;
    for (const line of plan.lines) {
      if (!/^\s*-\s*(Create|Modify):/i.test(line)) continue;
      // Plans also backtick identifiers (`CLIP_READ_PROMPT`): only a token with a / or an extension is a path.
      for (const p of backticked(line)) if (p.includes('/') || /\.\w+$/.test(p)) out.add(posix(p));
    }
  }
  const ext = /\.(tsx?|jsx?|mjs|cjs|py)$/;
  for (const line of spec.lines) {
    for (const tok of backticked(line)) if (tok.includes('/') && ext.test(tok)) out.add(posix(tok));
  }
  return [...out].sort();
}

function insideRoot(realRoot: string, abs: string): boolean {
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch {
    return false;
  }
  const rel = relative(realRoot, real);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export type SkipReason = 'outside-repo' | 'missing' | 'not-source';

export function keepReadable(
  root: string,
  paths: string[],
  exts: string[],
): { kept: string[]; skipped: { path: string; reason: SkipReason }[] } {
  const kept: string[] = [];
  const skipped: { path: string; reason: SkipReason }[] = [];
  const base = resolve(root);
  const realRoot = realpathSync.native(base);
  for (const path of paths) {
    const abs = resolve(base, path);
    const rel = relative(base, abs);
    if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      skipped.push({ path, reason: 'outside-repo' });
    } else if (!existsSync(abs) || !statSync(abs).isFile()) {
      skipped.push({ path, reason: 'missing' });
    } else if (!insideRoot(realRoot, abs)) {
      skipped.push({ path, reason: 'outside-repo' });
    } else if (!isSourcePath(rel, exts)) {
      skipped.push({ path, reason: 'not-source' });
    } else {
      kept.push(path);
    }
  }
  return { kept, skipped };
}

export async function repoSourceFiles(root: string, exts: string[]): Promise<string[]> {
  const base = resolve(root);
  const realRoot = realpathSync.native(base);
  let files: string[];
  try {
    const { stdout } = await run('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    files = stdout.split(NUL).filter(Boolean);
  } catch {
    files = await glob('**/*', { cwd: root, ignore: ['**/node_modules/**', '**/.git/**'] });
  }
  return files
    .map(posix)
    .filter((f) => isSourcePath(f, exts))
    .filter((f) => insideRoot(realRoot, resolve(base, f)))
    .sort();
}
