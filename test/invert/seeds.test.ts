import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInvert } from '../../src/invert/command.js';
import { patchFile, saveManifest, seedsDir, type SeedEntry } from '../../src/seed/manifest.js';
import { makePatch } from '../../src/seed/patch.js';
import { lockAccept } from '../../src/verify.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const fixture = path.resolve(__dirname, '..', 'fixtures', 'sample-app');
const NL = String.fromCharCode(10);
const dirs: string[] = [];
afterEach(async () => {
  expect(existsSync(path.join(fixture, 'node_modules', 'vitest'))).toBe(true);
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const T = { timeout: 300_000 };
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
function put(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}
const cap = (n: number): string => `export function pickCovers(clips: string[]): string[] {${NL}  return clips.slice(0, ${n});${NL}}${NL}`;
const util = (n: number): string => `export const u = ${n};${NL}`;

/** A repo whose HEAD has cap 36; FIX is the real commit that changed cap from 40 to 36. */
let FIX = '';
async function buildRepo(): Promise<string> {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-is-'));
  dirs.push(root);
  for (const f of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
    cpSync(path.join(fixture, f), path.join(root, f), { recursive: true, filter: skipTempFiles });
  }
  put(root, '.gitignore', 'node_modules' + NL + '.lemmata/reports/' + NL + '.lemmata/tmp/' + NL);
  const rules = path.join(root, '.lemmata/rules/demo.rules.yaml');
  writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2' + NL + '    witness: null'));
  put(root, 'src/cap.ts', cap(40));
  put(root, 'src/util.ts', util(1));
  symlinkSync(path.join(fixture, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  await lockAccept(root);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  put(root, 'src/cap.ts', cap(36));
  git(root, 'commit', '-q', '-am', 'fix: cap at 36');
  FIX = git(root, 'rev-parse', 'HEAD');
  return root;
}
const junction = async (dir: string) => {
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return { ok: true } as const;
};
/** A seed for FIX; the id argument only names the patch file (several seeds per test). */
const entry = (id: string, over: Partial<SeedEntry> = {}): SeedEntry => ({
  id,
  commit: FIX,
  subject: `fix ${id}`,
  files: ['src/cap.ts'],
  description: 'cap goes back to 40',
  origin: 'ai',
  status: 'approved',
  typecheck: 'passed',
  createdAt: '2026-11-15T10:00:00.000Z',
  ...over,
});
async function seed(root: string, e: SeedEntry, patch: string | null): Promise<SeedEntry> {
  mkdirSync(seedsDir(root), { recursive: true });
  if (patch !== null) writeFileSync(patchFile(root, e.id), patch);
  return e;
}
const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
const red = { color: 'red' as const, achieved: 'L0' as const, reasons: ['test-failed:tests/lemmata/demo/cap.test.ts caps at 36'] };
/** R-demo-001 is red exactly when the tree caps at 40 (the seed is applied): a genuine, repeatable catch. */
const verifyRedAfterBaseline = () =>
  vi.fn(async (dir: string, _a?: unknown, _o?: { only?: string[] }) => {
    const seeded = readFileSync(path.join(dir, 'src/cap.ts'), 'utf8').includes('slice(0, 40)');
    return { result: { exitCode: 1 as const, summary: '' }, statuses: new Map([['R-demo-001', seeded ? red : ok]]) };
  });
/** Baseline green; red on the listed calls only (1-based), green otherwise. */
const verifyRedOn = (calls: number[]) => {
  let call = 0;
  return vi.fn(async (_d: string, _a?: unknown, _o?: { only?: string[] }) => {
    call++;
    return { result: { exitCode: 1 as const, summary: '' }, statuses: new Map([['R-demo-001', calls.includes(call) ? red : ok]]) };
  });
};
const report = (root: string): string => readFileSync(path.join(root, '.lemmata/reports/invert-seeds.md'), 'utf8');
const rowFor = (root: string, id: string): string => report(root).split(NL).find((l) => l.startsWith(`| seed ${id} `)) ?? '';
const trees = (root: string): string => git(root, 'worktree', 'list');

describe('runInvert --seeds', () => {
  it('an approved seed that turns a rule red is caught; drafts and rejected are not run but counted apart', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [
      await seed(root, entry('aaaaaaaa'), p),
      await seed(root, entry('bbbbbbbb', { status: 'draft' }), p),
      await seed(root, entry('cccccccc', { status: 'rejected' }), p),
    ]);
    const verifyRun = verifyRedAfterBaseline();
    const r = await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('lemmata invert: 1/1 seeds caught at HEAD; not in the score: 2 draft or rejected');
    // baseline, seeded run, then the confirm runs: the reddened rule alone with the seed, and alone without it.
    expect(verifyRun).toHaveBeenCalledTimes(4);
    expect(verifyRun.mock.calls[2]![2]).toMatchObject({ only: ['R-demo-001'] });
    expect(verifyRun.mock.calls[3]![2]).toMatchObject({ only: ['R-demo-001'] });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| caught |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('HEAD (seed)');
    expect(trees(root)).not.toContain('lemmata-invert-');
  });

  it('a rule red in the full run but green when rerun alone with the seed is flaky: not-caught, not in the catches', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    const r = await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedOn([2]) });
    expect(r.summary).toContain('lemmata invert: 0/1 seeds caught at HEAD');
    expect(rowFor(root, 'aaaaaaaa')).toContain('| not-caught |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('flaky (not counted): R-demo-001 (green when rerun alone with the change)');
  });

  it('a rule that is red alone with the seed but also red alone without it is flaky, not caught', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedOn([2, 3, 4]) });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| not-caught |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('flaky (not counted): R-demo-001 (red when rerun alone without the change)');
  });

  it('an approved seed whose patch no longer applies is does-not-apply and the next seed still runs', T, async () => {
    const root = await buildRepo();
    const stale = await makePatch([{ path: 'src/cap.ts', before: cap(35), after: cap(40) }]);
    const good = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), stale), await seed(root, entry('bbbbbbbb'), good)]);
    const r = await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedAfterBaseline() });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| does-not-apply |');
    expect(rowFor(root, 'bbbbbbbb')).toContain('| caught |');
    expect(r.summary).toContain('1/1 seeds caught at HEAD; not in the score: 1 other (does not apply or error)');
  });

  it('an approved seed with a missing patch file is an error row', T, async () => {
    const root = await buildRepo();
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), null)]);
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedAfterBaseline() });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| error |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('patch file missing');
  });

  it('an approved seed hand-edited to touch a file outside files is an error naming the check', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([
      { path: 'src/cap.ts', before: cap(36), after: cap(40) },
      { path: 'src/util.ts', before: util(1), after: util(2) },
    ]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    const verifyRun = verifyRedAfterBaseline();
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| error |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('outside the allowed files: src/util.ts');
    expect(verifyRun).toHaveBeenCalledTimes(1);
  });

  it('widening files by hand does not widen the scope: it is recomputed from the fix commit', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([
      { path: 'src/cap.ts', before: cap(36), after: cap(40) },
      { path: 'src/util.ts', before: util(1), after: util(2) },
    ]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa', { files: ['src/cap.ts', 'src/util.ts'] }), p)]);
    const verifyRun = verifyRedAfterBaseline();
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| error |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('outside the allowed files: src/util.ts');
    expect(verifyRun).toHaveBeenCalledTimes(1);
  });

  it('an approved seed hand-edited to add a type error is an error naming it, and is never run', T, async () => {
    const root = await buildRepo();
    const broken = `export function pickCovers(clips: string[]): string[] {${NL}  return clips.length;${NL}}${NL}`;
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: broken }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    const verifyRun = verifyRedAfterBaseline();
    const r = await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| error |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('new type error in src/cap.ts');
    expect(verifyRun).toHaveBeenCalledTimes(1);
    expect(r.summary).toContain('0/0 seeds caught at HEAD');
  });

  it('with --mutation the confirm reruns carry the mutation flag and only the changed rules', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    const verifyRun = verifyRedAfterBaseline();
    await runInvert(root, [], { seeds: '', mutation: true }, { install: async (d) => junction(d), verifyRun });
    expect(verifyRun).toHaveBeenCalledTimes(4);
    for (const call of verifyRun.mock.calls) expect(call[2]).toMatchObject({ mutation: true });
    expect(verifyRun.mock.calls[2]![2]).toEqual({ mutation: true, only: ['R-demo-001'] });
    expect(verifyRun.mock.calls[3]![2]).toEqual({ mutation: true, only: ['R-demo-001'] });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| caught |');
  });

  it('a seed whose commit does not resolve is an error row', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa', { commit: 'f'.repeat(40) }), p)]);
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedAfterBaseline() });
    expect(rowFor(root, 'aaaaaaaa')).toContain('| error |');
    expect(rowFor(root, 'aaaaaaaa')).toContain('does not resolve');
  });

  it('an invalid manifest exits 2 before any worktree', T, async () => {
    const root = await buildRepo();
    put(root, '.lemmata/seeds/seeds.yaml', 'seeds:\n  - id: nope\n');
    const before = trees(root);
    const install = vi.fn(async (d: string) => junction(d));
    const r = await runInvert(root, [], { seeds: '' }, { install });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('seeds.yaml');
    expect(install).not.toHaveBeenCalled();
    expect(trees(root)).toBe(before);
  });

  it('--seeds with commit arguments exits 2', T, async () => {
    const root = await buildRepo();
    const r = await runInvert(root, ['HEAD'], { seeds: '' }, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('--seeds and commits are mutually exclusive');
  });

  it('the report goes to invert-seeds.md and invert.md is left untouched', T, async () => {
    const root = await buildRepo();
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedAfterBaseline() });
    expect(existsSync(path.join(root, '.lemmata/reports/invert-seeds.md'))).toBe(true);
    expect(existsSync(path.join(root, '.lemmata/reports/invert.md'))).toBe(false);
    expect(report(root)).toContain('1/1 seeds caught at HEAD');
  });

  it('a prepare failure after applying a seed is an error row with one prefix', T, async () => {
    const root = await buildRepo();
    put(root, '.lemmata/config.yaml', 'verify:' + NL + '  prepare: build-it' + NL);
    await lockAccept(root);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'configure prepare');
    const p = await makePatch([{ path: 'src/cap.ts', before: cap(36), after: cap(40) }]);
    await saveManifest(root, [await seed(root, entry('aaaaaaaa'), p)]);
    const seeded = (dir: string): boolean => readFileSync(path.join(dir, 'src/cap.ts'), 'utf8').includes('slice(0, 40)');
    const prepare = vi.fn(async (dir: string) => (seeded(dir) ? 'exit 1: build-it' + NL + 'TS2304 boom' : null));
    const r = await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), prepare, verifyRun: verifyRedAfterBaseline() });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, 'aaaaaaaa');
    expect(row).toContain('| error |');
    expect(row).toContain('prepare failed: exit 1: build-it');
    expect(row.split('prepare failed')).toHaveLength(2);
    expect(row).not.toContain('TS2304');
    expect(readFileSync(path.join(root, '.lemmata/reports/invert-seeds.md'), 'utf8')).toContain('TS2304 boom');
  });
});

describe('invert --seeds across suites', () => {
  it('a seed that removes an export a web suite evidence file imports is an error naming the web file', T, async () => {
    const root = await buildRepo();
    put(root, 'angular.json', JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json', setupFiles: ['src/test-setup.ts'] } } } } } }));
    put(root, '.lemmata/config.yaml', 'suites:' + NL + '  web:' + NL + '    evidenceDir: test/web/lemmata' + NL + '    runner: angular' + NL);
    put(root, 'test/web/lemmata/demo/R-web-001.spec.ts', "import { LIMIT } from '../../../../src/cap';" + NL + "it('x [R-web-001]', () => { void LIMIT; });" + NL);
    const withLimit = cap(36) + 'export const LIMIT = 36;' + NL;
    put(root, 'src/cap.ts', withLimit);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'web evidence');
    const renamed = cap(40);
    const p = await makePatch([{ path: 'src/cap.ts', before: withLimit, after: renamed }]);
    await saveManifest(root, [await seed(root, entry('bbbbbbbb'), p)]);
    await runInvert(root, [], { seeds: '' }, { install: async (d) => junction(d), verifyRun: verifyRedAfterBaseline() });
    expect(rowFor(root, 'bbbbbbbb')).toContain('| error |');
    expect(rowFor(root, 'bbbbbbbb')).toMatch(/removes export LIMIT .*test\/web\/lemmata\/demo\/R-web-001\.spec\.ts/);
  });
});
