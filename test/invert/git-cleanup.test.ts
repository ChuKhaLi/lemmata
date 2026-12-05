import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ failRm: 0 }));
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return {
    ...real,
    rm: async (...a: Parameters<typeof real.rm>) => {
      if (state.failRm > 0) {
        state.failRm--;
        throw new Error('simulated rm failure');
      }
      return real.rm(...a);
    },
  };
});

const { createWorktree } = await import('../../src/invert/git.js');
const real = await import('node:fs/promises');
const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await real.rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

describe('cleanup retry', () => {
  it('a failed cleanup can be retried and still prunes', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'lemmata-gc-'));
    roots.push(root);
    git(root, 'init', '-q');
    writeFileSync(path.join(root, 'f.txt'), 'x');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'one');
    const wt = await createWorktree(root, 'HEAD');
    state.failRm = 1;
    await expect(wt.cleanup()).rejects.toThrow(/simulated/);
    expect(existsSync(wt.dir)).toBe(true);
    await wt.cleanup();
    expect(existsSync(wt.dir)).toBe(false);
    expect(git(root, 'worktree', 'list')).not.toContain(path.basename(path.dirname(wt.dir)));
  });
});
