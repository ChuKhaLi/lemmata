import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { linkNodeModules, unlinkAll } from '../../src/invert/link.js';
import { removeDir } from '../helpers/removeDir.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'sp-link-'));
  dirs.push(d);
  return d;
};
const put = (root: string, rel: string, text = 'x'): void => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

describe('linkNodeModules', () => {
  it('junctions every workspace node_modules into the tree, never nested ones, and unlinkAll leaves the targets intact', async () => {
    const root = tmp();
    put(root, 'node_modules/.pnpm/zod/index.js', 'zod');
    put(root, 'node_modules/zod/node_modules/inner/x.js');
    put(root, 'packages/core/node_modules/dep/index.js', 'dep');
    put(root, 'apps/web/node_modules/a/index.js');
    put(root, '.git/node_modules/no.js');
    const tree = tmp();
    mkdirSync(path.join(tree, 'packages/core'), { recursive: true });
    // apps/web is absent in the tree: nothing is linked there.
    const links = await linkNodeModules(root, tree);
    expect(links.map((l) => path.relative(tree, l).split(path.sep).join('/')).sort()).toEqual(['node_modules', 'packages/core/node_modules']);
    for (const l of links) expect(lstatSync(l).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(tree, 'packages/core/node_modules/dep/index.js'), 'utf8')).toBe('dep');
    await unlinkAll(links);
    for (const l of links) expect(existsSync(l)).toBe(false);
    expect(readFileSync(path.join(root, 'node_modules/.pnpm/zod/index.js'), 'utf8')).toBe('zod');
    expect(readFileSync(path.join(root, 'packages/core/node_modules/dep/index.js'), 'utf8')).toBe('dep');
  });

  it('does not replace a node_modules the tree already has', async () => {
    const root = tmp();
    put(root, 'node_modules/a/index.js');
    const tree = tmp();
    put(tree, 'node_modules/own/index.js', 'own');
    expect(await linkNodeModules(root, tree)).toEqual([]);
    expect(readFileSync(path.join(tree, 'node_modules/own/index.js'), 'utf8')).toBe('own');
  });
});
