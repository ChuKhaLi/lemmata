import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { linkPackageModules, newOverlayDir, removeOverlay } from '../../src/adapters/overlay.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspaceRepo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-ov-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'packages/core/src'), { recursive: true });
  writeFileSync(path.join(root, 'packages/core/src/index.ts'), 'export interface Thing { n: number }\n');
  mkdirSync(path.join(root, 'apps/web/node_modules/@demo'), { recursive: true });
  symlinkSync(path.join(root, 'packages/core'), path.join(root, 'apps/web/node_modules/@demo/core'), 'junction');
  return root;
}

describe('overlay', () => {
  it('links the nearest package node_modules for a module and removeOverlay leaves the real one intact', async () => {
    const root = workspaceRepo();
    const overlay = newOverlayDir(root);
    expect(path.relative(root, overlay).split(path.sep).slice(0, 2)).toEqual(['.lemmata', 'tmp']);
    expect(path.basename(overlay)).toMatch(/^overlay-[0-9a-f]{12}$/);
    mkdirSync(overlay, { recursive: true });
    const links: string[] = [];
    await linkPackageModules(root, overlay, ['apps/web/src/kit.ts'], links);
    expect(links).toEqual([path.join(overlay, 'apps', 'web', 'node_modules')]);
    expect(await removeOverlay(overlay, links, path.dirname(overlay))).toBeNull();
    expect(existsSync(overlay)).toBe(false);
    expect(existsSync(path.join(root, 'packages/core/src/index.ts'))).toBe(true);
    expect(existsSync(path.join(root, 'apps/web/node_modules/@demo/core/src/index.ts'))).toBe(true);
  });

  it('removeOverlay keeps the overlay and warns when a link cannot be removed', async () => {
    const root = workspaceRepo();
    const overlay = newOverlayDir(root);
    // A real non-empty directory where a link was expected: unlink and rmdir both fail.
    const stuck = path.join(overlay, 'apps', 'web', 'node_modules');
    mkdirSync(stuck, { recursive: true });
    writeFileSync(path.join(stuck, 'keep.txt'), 'x');
    const warning = await removeOverlay(overlay, [stuck], path.dirname(overlay));
    expect(warning).toContain('left');
    expect(existsSync(path.join(stuck, 'keep.txt'))).toBe(true);
  });
});
