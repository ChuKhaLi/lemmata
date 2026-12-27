import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeDir } from './removeDir.js';
import { useTempRoot } from './tempRoot.js';

let base: string;
const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
const restore = (): void => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'lemmata-root-'));
  for (const k of Object.keys(saved)) process.env[k] = base;
});
afterEach(async () => {
  restore();
  await removeDir(base);
});

/** The pid of a process that has ended. */
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

describe('useTempRoot', () => {
  it('puts tmpdir() of this process and of a child inside one folder, and removes it with everything in it', async () => {
    const done = await useTempRoot('t');
    const root = tmpdir();
    expect(root).not.toBe(base);
    mkdtempSync(join(root, 'left-behind-'));
    const child = spawnSync(process.execPath, ['-p', "require('node:os').tmpdir()"], { encoding: 'utf8' });
    expect(child.stdout.trim()).toBe(root);
    await done();
    expect(existsSync(root)).toBe(false);
    expect(tmpdir()).toBe(base);
    expect(readdirSync(base)).toEqual([]);
  });

  it('removes folders of stopped runs, and only those', async () => {
    const make = (name: string): string => {
      mkdirSync(join(base, name));
      writeFileSync(join(base, name, 'f'), 'x');
      return join(base, name);
    };
    const dead = make(`t-${deadPid()}-abc123`);
    const running = make(`t-${process.pid}-abc123`);
    const old = make(`t-${process.pid}-old123`);
    utimesSync(old, new Date(0), new Date(0));
    const others = [make('t-notes'), make(`other-${deadPid()}-abc123`), make(`t-${deadPid()}-abc123-mine`)];
    await (await useTempRoot('t'))();
    expect([dead, old].map((d) => existsSync(d))).toEqual([false, false]);
    expect([running, ...others].map((d) => existsSync(d))).toEqual([true, true, true, true]);
  });

  it('never removes what a link inside the folder points to', async () => {
    const outside = join(base, 'node_modules');
    mkdirSync(join(outside, 'pkg'), { recursive: true });
    writeFileSync(join(outside, 'pkg', 'index.js'), 'x');
    const done = await useTempRoot('t');
    mkdirSync(join(tmpdir(), 'repo'));
    symlinkSync(outside, join(tmpdir(), 'repo', 'node_modules'), 'junction');
    await done();
    expect(existsSync(join(outside, 'pkg', 'index.js'))).toBe(true);
  });
});
