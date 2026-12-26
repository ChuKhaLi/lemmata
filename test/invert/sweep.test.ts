import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sweepStaleWorktrees } from '../../src/invert/git.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const temp = (prefix: string): string => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });

function repo(): string {
  const root = temp('lemmata-sw-');
  git(root, 'init', '-q');
  writeFileSync(path.join(root, 'f.txt'), 'x');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'one');
  return root;
}

/** A leftover worktree dir: `<base>/lemmata-invert-<id>/wt`, registered with git, node_modules junctioned to `target`. */
function leftover(root: string, base: string, id: string, target: string, owner: string | null): string {
  const dir = path.join(base, `lemmata-invert-${id}`);
  const wt = path.join(dir, 'wt');
  git(root, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
  chmodSync(dir, 0o700); // as mkdtemp makes it: on POSIX nothing that others can read is swept
  symlinkSync(target, path.join(wt, 'node_modules'), 'junction');
  if (owner !== null) writeFileSync(path.join(dir, 'owner'), JSON.stringify({ pid: Number(owner), root }));
  return dir;
}

function realModules(): { dir: string; file: string } {
  const dir = temp('lemmata-nm-');
  const file = path.join(dir, 'pkg', 'index.js');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'module.exports = 1;');
  return { dir, file };
}

describe('sweepStaleWorktrees', () => {
  it('removes a dead run\'s worktree without touching its junction target, and prunes it from git', async () => {
    const root = repo();
    const base = temp('lemmata-swb-');
    const nm = realModules();
    const dir = leftover(root, base, 'dead', nm.dir, '999999');
    const swept = await sweepStaleWorktrees(root, { base, isAlive: () => false });
    expect(swept).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(nm.file)).toBe(true);
    expect(git(root, 'worktree', 'list')).not.toContain('lemmata-invert-dead');
  });

  it('keeps a worktree whose owner is still running', async () => {
    const root = repo();
    const base = temp('lemmata-swb-');
    const dir = leftover(root, base, 'live', realModules().dir, String(process.pid));
    expect(await sweepStaleWorktrees(root, { base, isAlive: (pid) => pid === process.pid })).toEqual([]);
    expect(existsSync(path.join(dir, 'wt', 'node_modules'))).toBe(true);
  });

  it('never removes a dir without an owner file, however old', async () => {
    const root = repo();
    const base = temp('lemmata-swb-');
    const old = leftover(root, base, 'old', realModules().dir, null);
    const day = Date.now() / 1000 - 30 * 24 * 3600;
    utimesSync(old, day, day);
    expect(await sweepStaleWorktrees(root, { base, isAlive: () => false })).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });

  it('keeps a dead run’s dir that belongs to another repo', async () => {
    const root = repo();
    const other = repo();
    const base = temp('lemmata-swb-');
    const dir = leftover(other, base, 'other', realModules().dir, '999999');
    expect(await sweepStaleWorktrees(root, { base, isAlive: () => false })).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a dir whose owner file is not ours', async () => {
    const root = repo();
    const base = temp('lemmata-swb-');
    const dir = leftover(root, base, 'junk', realModules().dir, null);
    writeFileSync(path.join(dir, 'owner'), '999999');
    expect(await sweepStaleWorktrees(root, { base, isAlive: () => false })).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('leaves other names alone and removes the side dir once it is empty', async () => {
    const root = repo();
    const parent = temp('lemmata-swp-');
    const base = path.join(parent, '.lemmata-tmp');
    mkdirSync(base);
    leftover(root, base, 'dead', realModules().dir, '999999');
    await sweepStaleWorktrees(root, { base, isAlive: () => false, side: true });
    expect(existsSync(base)).toBe(false);

    mkdirSync(path.join(base, 'something-else'), { recursive: true });
    await sweepStaleWorktrees(root, { base, isAlive: () => false, side: true });
    expect(existsSync(path.join(base, 'something-else'))).toBe(true);
  });

  it('is a no-op when the base does not exist', async () => {
    const root = repo();
    expect(await sweepStaleWorktrees(root, { base: path.join(tmpdir(), 'lemmata-none-' + process.pid), isAlive: () => false })).toEqual([]);
  });
});
