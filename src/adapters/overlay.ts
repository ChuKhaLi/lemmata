import { randomBytes } from 'node:crypto';
import { lstat, mkdir, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * Typecheck overlays: files written under `<root>/.lemmata/tmp/overlay-*` and type-checked with
 * `rootDirs` against the real tree (see adapters/typecheck.ts). Shared by the evidence writer and seeds.
 */

const isDir = (p: string) => lstat(p).then((s) => s.isDirectory() || s.isSymbolicLink(), () => false);

/** A fresh overlay path under `<root>/.lemmata/tmp` (not created). */
export function newOverlayDir(root: string): string {
  return path.join(root, '.lemmata', 'tmp', `overlay-${randomBytes(6).toString('hex')}`);
}

/**
 * A file at <overlay>/<pkg>/src/x.ts resolves bare imports by walking up the overlay, which skips
 * <root>/<pkg>/node_modules (where workspace managers such as pnpm link a package's own deps).
 * Link the nearest such node_modules below the root into the overlay at the same relative place.
 * Every link is pushed to `created` as soon as it exists; the caller passes them to removeOverlay.
 */
export async function linkPackageModules(root: string, overlay: string, modules: string[], created: string[]): Promise<void> {
  const done = new Set<string>();
  for (const mod of modules) {
    const parts = mod.split('/').slice(0, -1);
    for (let n = parts.length; n > 0; n--) {
      const rel = parts.slice(0, n).join('/');
      const real = path.join(root, ...parts.slice(0, n), 'node_modules');
      if (!(await isDir(real))) continue;
      if (!done.has(rel)) {
        done.add(rel);
        const link = path.join(overlay, ...parts.slice(0, n), 'node_modules');
        if (!(await isDir(link))) {
          await mkdir(path.dirname(link), { recursive: true });
          await symlink(real, link, 'junction');
          created.push(link);
        }
      }
      break;
    }
  }
}

/**
 * Remove an overlay: unlink the package links first, so the recursive delete can never reach a real
 * node_modules. When any link is still there, nothing is deleted and a warning is returned.
 * On success, `tmpParent` is removed too when it is empty. Returns null when everything was removed.
 */
export async function removeOverlay(overlay: string, links: string[], tmpParent: string): Promise<string | null> {
  for (const l of links) await unlink(l).catch(() => rmdir(l).catch(() => undefined));
  const stuck: string[] = [];
  for (const l of links) if (await lstat(l).then(() => true, () => false)) stuck.push(l);
  if (stuck.length > 0) {
    return `left ${overlay} in place: could not remove package link(s) ${stuck.join(', ')}; remove them, then the folder`;
  }
  await rm(overlay, { recursive: true, force: true });
  await rmdir(tmpParent).catch(() => undefined); // only succeeds when empty
  return null;
}
