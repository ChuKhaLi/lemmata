import { sourceDiffWithPaths } from '../invert/git.js';
import { git } from './patch.js';

/** The fix's source paths at HEAD: unchanged paths and rename successors; files deleted since are dropped. */
export async function allowedAtHead(root: string, sha: string, paths: string[]): Promise<{ allowed: string[]; gone: string[] }> {
  const parts = (await git(root, ['diff', '-M', '--name-status', '-z', sha, 'HEAD'])).split('\0');
  const renamed = new Map<string, string>();
  const deleted = new Set<string>();
  for (let i = 0; i < parts.length; ) {
    const status = parts[i] ?? '';
    if (status.startsWith('R') || status.startsWith('C')) {
      if (status.startsWith('R')) renamed.set(parts[i + 1]!, parts[i + 2]!);
      i += 3;
    } else {
      if (status === 'D') deleted.add(parts[i + 1]!);
      i += 2;
    }
  }
  const allowed: string[] = [];
  const gone: string[] = [];
  for (const p of paths) {
    if (renamed.has(p)) allowed.push(renamed.get(p)!);
    else if (deleted.has(p) || (await git(root, ['cat-file', '-e', `HEAD:${p}`]).then(() => false, () => true))) gone.push(p);
    else allowed.push(p);
  }
  return { allowed: [...new Set(allowed)], gone };
}

/**
 * The files a seed of `sha` may change, computed from the fix commit itself (never from the manifest,
 * which is hand-editable): its source paths, mapped to HEAD.
 */
export async function seedScope(
  root: string,
  sha: string,
  opts: { exts: string[]; exclude: string[] },
): Promise<{ srcDiff: string; paths: string[]; allowed: string[]; gone: string[] }> {
  const { patch: srcDiff, paths } = await sourceDiffWithPaths(root, sha, opts);
  if (srcDiff === '') return { srcDiff, paths, allowed: [], gone: [] };
  return { srcDiff, paths, ...(await allowedAtHead(root, sha, paths)) };
}
