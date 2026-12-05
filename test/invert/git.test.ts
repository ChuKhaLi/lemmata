import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyReverse, createWorktree, isCleanCheckout, removeFiles, sourceDiff, sourceDiffWithPaths, type Worktree } from '../../src/invert/git.js';

const dirs: string[] = [];
const trees: Worktree[] = [];
afterEach(async () => {
  for (const t of trees.splice(0)) await t.cleanup();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

function put(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

function tempRepo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-gt-'));
  dirs.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  put(root, 'src/a.ts', 'export const a = 1;\n');
  put(root, 'src/a.test.ts', 'test 1\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'one');
  put(root, 'src/a.ts', 'export const a = 2;\n');
  put(root, 'src/a.test.ts', 'test 2\n');
  put(root, 'docs/n.md', 'notes\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'two');
  return root;
}
const opts = { exts: ['.ts'], exclude: ['docs/', '.lemmata/'] };

describe('invert git helpers', () => {
  it('sourceDiff covers only source files', async () => {
    const root = tempRepo();
    const diff = await sourceDiff(root, 'HEAD', opts);
    expect(diff).toContain('src/a.ts');
    expect(diff).not.toContain('a.test.ts');
    expect(diff).not.toContain('n.md');
  });

  it('sourceDiff is empty when no source files changed', async () => {
    const root = tempRepo();
    expect(await sourceDiff(root, 'HEAD', { exts: ['.py'], exclude: [] })).toBe('');
  });

  it('createWorktree + applyReverse restores source but keeps tests', async () => {
    const root = tempRepo();
    const diff = await sourceDiff(root, 'HEAD', opts);
    const wt = await createWorktree(root, 'HEAD');
    trees.push(wt);
    expect(readFileSync(path.join(wt.dir, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(await applyReverse(wt.dir, diff)).toEqual({ ok: true });
    expect(readFileSync(path.join(wt.dir, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(readFileSync(path.join(wt.dir, 'src/a.test.ts'), 'utf8')).toBe('test 2\n');
  });

  it('applyReverse reports git failure', async () => {
    const root = tempRepo();
    const wt = await createWorktree(root, 'HEAD');
    trees.push(wt);
    const bogus = 'diff --git a/src/zzz.ts b/src/zzz.ts\n--- a/src/zzz.ts\n+++ b/src/zzz.ts\n@@ -1 +1 @@\n-x\n+y\n';
    const r = await applyReverse(wt.dir, bogus);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
  });

  it('isCleanCheckout reflects working tree state', async () => {
    const root = tempRepo();
    expect(await isCleanCheckout(root, ['src'])).toBe(true);
    put(root, 'src/a.ts', 'dirty\n');
    expect(await isCleanCheckout(root, ['src'])).toBe(false);
    expect(await isCleanCheckout(root, ['docs'])).toBe(true);
  });

  it('isCleanCheckout treats paths literally (brackets are not globs)', async () => {
    const root = tempRepo();
    put(root, 'src/[x].ts', 'a' + String.fromCharCode(10));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'brackets');
    put(root, 'src/x.ts', 'new' + String.fromCharCode(10));
    expect(await isCleanCheckout(root, ['src/[x].ts'])).toBe(true);
    put(root, 'src/[x].ts', 'changed' + String.fromCharCode(10));
    expect(await isCleanCheckout(root, ['src/[x].ts'])).toBe(false);
  });

  it('cleanup does not follow junctions out of the worktree, and is idempotent', async () => {
    const root = tempRepo();
    const outside = mkdtempSync(path.join(tmpdir(), 'lemmata-outside-'));
    dirs.push(outside);
    writeFileSync(path.join(outside, 'marker.txt'), 'keep me');
    const wt = await createWorktree(root, 'HEAD');
    symlinkSync(outside, path.join(wt.dir, 'node_modules'), 'junction');
    await wt.cleanup();
    expect(existsSync(wt.dir)).toBe(false);
    expect(git(root, 'worktree', 'list')).not.toContain(path.basename(wt.dir));
    expect(existsSync(path.join(outside, 'marker.txt'))).toBe(true);
    await wt.cleanup();
  });
});

describe('invert git hardening', () => {
  it('option-like refs are rejected and write nothing', async () => {
    const root = tempRepo();
    const out = path.join(root, 'pwned');
    await expect(sourceDiff(root, `--output=${out}`, opts)).rejects.toThrow();
    await expect(createWorktree(root, '--orphan')).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
    expect(existsSync(out + '^')).toBe(false);
  });

  it('paths with glob characters are matched literally', async () => {
    const root = tempRepo();
    put(root, 'src/[id].ts', 'x1\n');
    put(root, 'src/i.ts', 'i1\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'three');
    const names = (d: string): (string | undefined)[] => [...d.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]).sort();
    expect(names(await sourceDiff(root, 'HEAD', opts))).toEqual(['src/[id].ts', 'src/i.ts']);
    put(root, 'src/[id].ts', 'x2\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'four');
    expect(names(await sourceDiff(root, 'HEAD', opts))).toEqual(['src/[id].ts']);
  });

  it('GIT_INDEX_FILE in the environment does not leak into git calls', async () => {
    const root = tempRepo();
    const diff = await sourceDiff(root, 'HEAD', opts);
    const idxDir = mkdtempSync(path.join(tmpdir(), 'lemmata-idx-'));
    dirs.push(idxDir);
    const fake = path.join(idxDir, 'index');
    const prev = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = fake;
    try {
      const wt = await createWorktree(root, 'HEAD');
      trees.push(wt);
      expect(await applyReverse(wt.dir, diff)).toEqual({ ok: true });
      expect(readFileSync(path.join(wt.dir, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
      expect(existsSync(fake)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = prev;
    }
  });
});
