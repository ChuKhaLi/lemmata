import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { guardModuleUrl, guardSettings, judgeInsideRepo, witnessModulePath } from '../../src/adapters/guardSettings.js';

const checkout = path.resolve(__dirname, '../..');
const made: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'lemmata-gs-'));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const has = (list: string[], p: string): boolean => list.some((x) => same(x, p));

describe('guardSettings', () => {
  it('allows the root, its realpath and the realpath of a junctioned node_modules', async () => {
    const root = temp();
    const target = path.join(temp(), 'node_modules');
    mkdirSync(target);
    symlinkSync(target, path.join(root, 'node_modules'), 'junction');
    const s = await guardSettings(root, { logFile: null });
    expect(has(s.allowDirs, root)).toBe(true);
    expect(has(s.allowDirs, realpathSync.native(root))).toBe(true);
    expect(has(s.allowDirs, realpathSync.native(path.join(root, 'node_modules')))).toBe(true);
    expect(s.logFile).toBeNull();
    expect(s.runKey).toBeNull();
    expect((await guardSettings(root, { logFile: 'g.jsonl', runKey: 'k' })).runKey).toBe('k');
  });

  const junction = (root: string, target: string): void => symlinkSync(target, path.join(root, 'node_modules'), 'junction');
  const named = (parent: string, name: string): string => {
    const d = path.join(parent, name);
    mkdirSync(d, { recursive: true });
    return realpathSync.native(d);
  };

  it('does not trust a node_modules link to the root parent or to a dir not named node_modules', async () => {
    const root = temp();
    junction(root, path.dirname(root));
    const up = await guardSettings(root, { logFile: null });
    expect(has(up.allowDirs, path.dirname(realpathSync.native(root)))).toBe(false);
    rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
    const other = named(temp(), 'other');
    junction(root, other);
    expect(has((await guardSettings(root, { logFile: null })).allowDirs, other)).toBe(false);
  });

  it('trusts a node_modules link to another checkout node_modules (the invert case)', async () => {
    const root = temp();
    const main = named(path.join(temp(), 'main'), 'node_modules');
    junction(root, main);
    expect(has((await guardSettings(root, { logFile: null })).allowDirs, main)).toBe(true);
  });

  const linkPackage = (root: string, withGuard: boolean): string => {
    const pkg = temp();
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'lemmata', exports: { './guard': './dist/runtime/guard.js' } }));
    mkdirSync(path.join(pkg, 'dist', 'runtime'), { recursive: true });
    if (withGuard) writeFileSync(path.join(pkg, 'dist', 'runtime', 'guard.js'), '');
    mkdirSync(path.join(root, 'node_modules'));
    symlinkSync(pkg, path.join(root, 'node_modules', 'lemmata'), 'junction');
    return realpathSync.native(path.join(pkg, 'dist'));
  };

  it('allows the dist of the lemmata the repo resolves', async () => {
    const root = temp();
    const dist = linkPackage(root, true);
    expect(has((await guardSettings(root, { logFile: null })).allowDirs, dist)).toBe(true);
  });

  it('does not trust a resolved lemmata dist without runtime/guard.js', async () => {
    const root = temp();
    const dist = linkPackage(root, false);
    expect(has((await guardSettings(root, { logFile: null })).allowDirs, dist)).toBe(false);
  });

  it('expands buildOutputs host-side to absolute files', async () => {
    const root = temp();
    mkdirSync(path.join(root, 'dist'));
    writeFileSync(path.join(root, 'dist', 'a.js'), '');
    writeFileSync(path.join(root, 'dist', 'b.js'), '');
    const s = await guardSettings(root, { logFile: null, buildOutputs: ['dist/**'] });
    expect(s.buildFiles.map((f) => path.resolve(f).toLowerCase()).sort()).toEqual(
      [path.join(root, 'dist', 'a.js'), path.join(root, 'dist', 'b.js')].map((f) => f.toLowerCase()).sort(),
    );
  });

  it('evidenceDirs is the resolved evidence dir, or empty', async () => {
    const root = temp();
    expect((await guardSettings(root, { logFile: 'x.jsonl', evidenceDir: 'tests/lemmata' })).evidenceDirs).toEqual([
      path.resolve(root, 'tests/lemmata'),
    ]);
    expect((await guardSettings(root, { logFile: null })).evidenceDirs).toEqual([]);
  });

  it('a root reached through a junction also gets the real spelling of the evidence dir and the build files', async () => {
    // Vite reports realpath ids; without the real spellings the build-output rule could never match.
    const realRoot = temp();
    mkdirSync(path.join(realRoot, 'tests', 'lemmata'), { recursive: true });
    mkdirSync(path.join(realRoot, 'dist'));
    writeFileSync(path.join(realRoot, 'dist', 'a.js'), '');
    const link = path.join(temp(), 'repo');
    symlinkSync(realRoot, link, 'junction');
    const s = await guardSettings(link, { logFile: null, evidenceDir: 'tests/lemmata', buildOutputs: ['dist/**'] });
    const realBase = realpathSync.native(realRoot);
    expect(has(s.evidenceDirs, path.join(link, 'tests', 'lemmata'))).toBe(true);
    expect(has(s.evidenceDirs, path.join(realBase, 'tests', 'lemmata'))).toBe(true);
    expect(has(s.buildFiles.map((f) => path.resolve(f)), path.join(link, 'dist', 'a.js'))).toBe(true);
    expect(has(s.buildFiles.map((f) => path.resolve(f)), path.join(realBase, 'dist', 'a.js'))).toBe(true);
  });

  it('guardRoot adds the repo root and its node_modules to allowDirs', async () => {
    const repo = temp();
    const pkg = path.join(repo, 'shop', 'worker');
    mkdirSync(pkg, { recursive: true });
    const target = named(temp(), 'node_modules');
    junction(repo, target);
    const s = await guardSettings(pkg, { logFile: null, guardRoot: repo });
    expect(has(s.allowDirs, pkg)).toBe(true);
    expect(has(s.allowDirs, repo)).toBe(true);
    expect(has(s.allowDirs, realpathSync.native(repo))).toBe(true);
    expect(has(s.allowDirs, target)).toBe(true);
  });

  it('without guardRoot allowDirs are unchanged', async () => {
    const repo = temp();
    const pkg = path.join(repo, 'shop', 'worker');
    mkdirSync(pkg, { recursive: true });
    const target = named(temp(), 'node_modules');
    junction(repo, target);
    const s = await guardSettings(pkg, { logFile: null });
    expect(has(s.allowDirs, repo)).toBe(false);
    expect(has(s.allowDirs, target)).toBe(false);
    // Today's list: the root, its realpath, and the running lemmata's dist (no node_modules, no resolved lemmata).
    const runningDist = realpathSync.native(path.join(checkout, 'dist'));
    const expected = [pkg, realpathSync.native(pkg), runningDist];
    expect(new Set(s.allowDirs.map((d) => d.toLowerCase()))).toEqual(new Set(expected.map((d) => d.toLowerCase())));
  });

  it('guardModuleUrl points at the guard module next to the running one', () => {
    const p = fileURLToPath(guardModuleUrl());
    expect(path.relative(checkout, p).split(path.sep).join('/')).toBe('src/runtime/guard.ts');
  });

  it('witnessModulePath is the witness runtime next to the running one, and the settings carry it', async () => {
    expect(path.relative(checkout, witnessModulePath()).split(path.sep).join('/')).toBe('src/runtime/witness.ts');
    expect((await guardSettings(temp(), { logFile: null })).witness).toBe(witnessModulePath());
  });
});

describe('judgeInsideRepo', () => {
  const root = path.resolve('/work/app');
  it('is true for a judge under the repo root', () => {
    expect(judgeInsideRepo(root, path.join(root, 'dist', 'runtime', 'witness.js'))).toBe(true);
  });
  it("is false for the repo's installed lemmata under node_modules", () => {
    expect(judgeInsideRepo(root, path.join(root, 'node_modules', 'lemmata', 'dist', 'runtime', 'witness.js'))).toBe(false);
  });
  it('is false for a judge outside the root, even one whose path starts with the root', () => {
    expect(judgeInsideRepo(root, path.resolve('/work/judge/dist/runtime/witness.js'))).toBe(false);
    expect(judgeInsideRepo(root, path.resolve('/work/app-judge/dist/runtime/witness.js'))).toBe(false);
  });
  it.runIf(process.platform === 'win32')('folds case on Windows', () => {
    expect(judgeInsideRepo(root, path.join(root.toUpperCase(), 'dist', 'runtime', 'witness.js'))).toBe(true);
  });
});
