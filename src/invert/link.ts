import { existsSync } from 'node:fs';
import { lstat, readdir, rmdir, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';

/** How deep below the root a workspace package's node_modules may sit (apps/web, packages/core, templates/x/y). */
const MAX_DEPTH = 4;
const SKIP = new Set(['node_modules', '.git', '.lemmata', 'dist', 'build']);

/** Repo-relative dirs holding a node_modules directory (the root's and each workspace package's), never nested ones. */
export async function nodeModulesDirs(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      // A node_modules may itself be a junction/symlink (it is linked to, never walked into).
      if (e.name === 'node_modules' && (e.isDirectory() || e.isSymbolicLink())) {
        found.push(rel);
        continue;
      }
      if (!e.isDirectory()) continue; // any other junction or symlink is never followed
      if (!SKIP.has(e.name) && !e.name.startsWith('lemmata-') && depth < MAX_DEPTH) await walk(path.join(rel, e.name), depth + 1);
    }
  };
  await walk('', 0);
  return found;
}

/**
 * Instead of installing, junction the main checkout's node_modules (root and workspace packages) into a
 * worktree, where the worktree has that package dir and no node_modules of its own. Returns the links
 * made; remove them with `unlinkAll` before deleting the worktree, so no recursive delete ever walks
 * into the main checkout's node_modules.
 */
export async function linkNodeModules(root: string, tree: string): Promise<string[]> {
  const links: string[] = [];
  for (const rel of await nodeModulesDirs(root)) {
    const pkgDir = path.join(tree, rel);
    const link = path.join(pkgDir, 'node_modules');
    if (!existsSync(pkgDir) || existsSync(link)) continue;
    await symlink(path.join(root, rel, 'node_modules'), link, 'junction');
    links.push(link);
  }
  return links;
}

/** Remove the links themselves (never their targets). */
export async function unlinkAll(links: string[]): Promise<void> {
  for (const l of links) {
    try {
      const st = await lstat(l);
      if (!st.isSymbolicLink()) continue; // not ours any more: never delete a real directory here
      // A Windows junction is removed like an empty directory; a POSIX symlink is unlinked.
      await (process.platform === 'win32' ? rmdir(l) : unlink(l));
    } catch {
      // already gone
    }
  }
}
