import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rootDir } from '../src/root.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('rootDir', () => {
  const long = (): string => 'LONG';
  it('looks up only a Windows path with a short name in it', () => {
    expect(rootDir('a~1', 'win32', long)).toBe('LONG');
    expect(rootDir('plain', 'win32', long)).toBe(resolve('plain'));
    expect(rootDir('a~1', 'linux', long)).toBe(resolve('a~1'));
  });
  it('a root that does not exist stays as it is', () => {
    expect(rootDir('gone~1', 'win32', () => { throw new Error('ENOENT'); })).toBe(resolve('gone~1'));
  });
  it.runIf(process.platform === 'win32')('gives a real short path its long name', (ctx) => {
    const base = mkdtempSync(join(realpathSync.native(tmpdir()), 'lemmata-root-'));
    dirs.push(base);
    const dir = join(base, 'a long folder name');
    mkdirSync(dir);
    const short = execFileSync('cmd.exe', ['/d', '/c', 'for %I in (.) do @echo %~sI'], { cwd: dir, encoding: 'utf8' }).trim();
    if (!/~\d/.test(short)) return ctx.skip(); // short names are off on this volume
    expect(rootDir(short)).toBe(dir);
  });
});
