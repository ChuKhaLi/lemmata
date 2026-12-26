import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInvert } from '../../src/invert/command.js';
import type { Color } from '../../src/grade/grade.js';
import { saveContract, type ContractEntry } from '../../src/evidence/contract.js';
import { lockAccept } from '../../src/verify.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const fixture = path.resolve(__dirname, '..', 'fixtures', 'sample-app');
const NL = String.fromCharCode(10);
const dirs: string[] = [];

afterEach(async () => {
  // Safety: the shared fixture's node_modules must survive every test (junction cleanup must never follow links).
  expect(existsSync(path.join(fixture, 'node_modules', '.bin'))).toBe(true);
  expect(existsSync(path.join(fixture, 'node_modules', 'vitest'))).toBe(true);
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

function put(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

const capSrc = (n: number): string => `export function pickCovers(clips: string[]): string[] {${NL}  return clips.slice(0, ${n});${NL}}${NL}`;

/** Temp git repo from the sample-app fixture: c1 buggy cap (40), c2 fix (36), c3 README, c4 adds extra.ts, c5 rewrites it. */
async function buildRepo(): Promise<{ root: string; c: Record<'fix' | 'readme' | 'later', string> }> {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-ic-'));
  dirs.push(root);
  for (const f of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
    cpSync(path.join(fixture, f), path.join(root, f), { recursive: true, filter: skipTempFiles });
  }
  put(root, '.gitignore', 'node_modules' + NL + '.lemmata/reports/' + NL + '.lemmata/tmp/' + NL);
  const rules = path.join(root, '.lemmata/rules/demo.rules.yaml');
  writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2' + NL + '    witness: null'));
  put(root, 'src/cap.ts', capSrc(40));
  put(root, 'README.md', 'one' + NL);
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  await lockAccept(root);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  put(root, 'src/cap.ts', capSrc(36));
  git(root, 'commit', '-q', '-am', 'fix: cap at 36');
  const fix = git(root, 'rev-parse', 'HEAD');
  put(root, 'README.md', 'two' + NL);
  git(root, 'commit', '-q', '-am', 'docs');
  const readme = git(root, 'rev-parse', 'HEAD');
  put(root, 'src/extra.ts', 'export const v = 1;' + NL);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'add extra');
  const later = git(root, 'rev-parse', 'HEAD');
  put(root, 'src/extra.ts', 'export const v = 2;' + NL + 'export const w = 3;' + NL);
  git(root, 'commit', '-q', '-am', 'rewrite extra');
  return { root, c: { fix, readme, later } };
}

const trees = (root: string): string => git(root, 'worktree', 'list');
const junction = async (dir: string) => {
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return { ok: true } as const;
};
const report = (root: string): string => readFileSync(path.join(root, '.lemmata/reports/invert.md'), 'utf8');
const rowFor = (root: string, sha: string): string => report(root).split(NL).find((l) => l.startsWith(`| ${sha.slice(0, 8)} `)) ?? '';
/** The fenced output block the report lists under "### <sha>" after the table, or ''. */
const outputFor = (root: string, sha: string): string => {
  const parts = report(root).split(NL + '### ' + sha.slice(0, 8) + NL);
  return parts.length < 2 ? '' : (parts[1]!.split(NL + '```' + NL)[0] ?? '');
};
const T = { timeout: 300_000 };
/** True when the tree has the bug back (the fix commit reverted): fakes that key on the tree, not the call order. */
const capAt40 = (dir: string): boolean => readFileSync(path.join(dir, 'src/cap.ts'), 'utf8').includes('slice(0, 40)');

describe('runInvert', () => {
  it('invert.linkNodeModules: no install; the main node_modules is junctioned into each worktree and survives', T, async () => {
    const { root, c } = await buildRepo();
    const rootModules = path.join(root, 'node_modules');
    symlinkSync(path.join(fixture, 'node_modules'), rootModules, 'junction');
    try {
      put(root, '.lemmata/config.yaml', 'invert:' + NL + '  linkNodeModules: true' + NL);
      await lockAccept(root);
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'link node_modules');
      const install = vi.fn(async (dir: string) => junction(dir));
      const r = await runInvert(root, [c.fix], {}, { install });
      expect(install).not.toHaveBeenCalled();
      expect(r.summary).toContain('1/1 caught at HEAD');
      expect(existsSync(path.join(fixture, 'node_modules', 'vitest', 'package.json'))).toBe(true);
      expect(trees(root)).not.toContain('lemmata-invert-');
    } finally {
      unlinkSync(rootModules);
    }
  });

  const withPrepare = async (root: string) => {
    put(root, '.lemmata/config.yaml', 'verify:' + NL + '  prepare: build-it' + NL);
    await lockAccept(root);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'configure prepare');
  };
  const okStatuses = (dir: string) => {
    const red = { color: 'red' as const, achieved: 'L0' as const, reasons: ['test-failed:x'] };
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    return new Map([['R-demo-001', capAt40(dir) ? red : ok], ['R-demo-002', ok]]);
  };

  it('verify.prepare runs after the link/install and again after the revert; verify reruns do not prepare', T, async () => {
    const { root, c } = await buildRepo();
    await withPrepare(root);
    const events: string[] = [];
    const install = vi.fn(async (dir: string) => {
      events.push('install');
      return junction(dir);
    });
    const prepare = vi.fn(async (dir: string) => {
      events.push(capAt40(dir) ? 'prepare:reverted' : 'prepare:head');
      return null;
    });
    const verifyRun = vi.fn(async (dir: string) => {
      events.push('verify');
      return { result: { exitCode: 1 as const, summary: '' }, statuses: okStatuses(dir) };
    });
    const r = await runInvert(root, [c.fix], {}, { install, prepare, verifyRun });
    expect(r.summary).toContain('1/1 caught at HEAD');
    // baseline: install, prepare, verify; the reverted tree: install, prepare (after the revert), verify; confirm reruns
    expect(events.slice(0, 6)).toEqual(['install', 'prepare:head', 'verify', 'install', 'prepare:reverted', 'verify']);
    // confirm: verify with the change, undo the change (prepare again), verify without it. Never a prepare between two verifies otherwise.
    expect(events.slice(6)).toEqual(['verify', 'prepare:head', 'verify']);
    expect(verifyRun).toHaveBeenCalledTimes(4);
    expect(prepare).toHaveBeenCalledTimes(3);
  });

  it('invert runs suite prepare per tree', T, async () => {
    const { root, c } = await buildRepo();
    put(root, 'shop/worker/package.json', '{"name":"worker"}' + NL);
    put(root, 'shop/worker/tests/lemmata/.keep', '');
    put(root, '.lemmata/config.yaml', ['verify:', '  prepare: build-it', 'suites:', '  worker:', '    runner: vitest', '    root: shop/worker', '    evidenceDir: shop/worker/tests/lemmata', '    tsconfig: shop/worker/tsconfig.json', '    prepare: build-worker', ''].join(NL));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'suite with prepare');
    const seen: { dir: string; command: string }[] = [];
    const prepare = vi.fn(async (dir: string, config: { verify: { prepare: string | null } }, command: string | null = config.verify.prepare) => {
      seen.push({ dir: dir.split(String.fromCharCode(92)).join('/'), command: command ?? '' });
      return null;
    });
    const verifyRun = vi.fn(async (dir: string) => ({ result: { exitCode: 1 as const, summary: '' }, statuses: okStatuses(dir) }));
    await runInvert(root, [c.fix], {}, { install: async (d) => junction(d), prepare: prepare as never, verifyRun });
    // baseline, reverted tree, undo of the change: each a [<wt>, <wt>/shop/worker] pair, verify.prepare first
    expect(seen).toHaveLength(6);
    const trees = [0, 2, 4].map((i) => {
      expect(seen[i]!.command).toBe('build-it');
      expect(seen[i + 1]!.command).toBe('build-worker');
      expect(seen[i + 1]!.dir).toBe(seen[i]!.dir + '/shop/worker');
      return seen[i]!.dir;
    });
    expect(trees[0]).not.toBe(trees[1]);
  });

  /** Two vitest suites: shop/worker has its own lockfile, shop/api has none. */
  const withPackageSuites = (root: string) => {
    for (const p of ['worker', 'api']) {
      put(root, `shop/${p}/package.json`, `{"name":"${p}"}` + NL);
      put(root, `shop/${p}/tests/lemmata/.keep`, '');
    }
    put(root, 'shop/worker/pnpm-lock.yaml', "lockfileVersion: '9.0'" + NL);
    const suite = (p: string) => [`  ${p}:`, '    runner: vitest', `    root: shop/${p}`, `    evidenceDir: shop/${p}/tests/lemmata`, `    tsconfig: shop/${p}/tsconfig.json`];
    put(root, '.lemmata/config.yaml', ['suites:', ...suite('worker'), ...suite('api'), ''].join(NL));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'package suites');
  };
  const posixDir = (d: string): string => d.split(String.fromCharCode(92)).join('/');

  it('without linkNodeModules, a suite root with its own lockfile is installed too; one without is not', T, async () => {
    const { root, c } = await buildRepo();
    withPackageSuites(root);
    const seen: string[] = [];
    const install = vi.fn(async (dir: string) => {
      seen.push(posixDir(dir));
      return seen.length % 2 === 1 ? junction(dir) : ({ ok: true } as const);
    });
    const verifyRun = vi.fn(async (dir: string) => ({ result: { exitCode: 1 as const, summary: '' }, statuses: okStatuses(dir) }));
    await runInvert(root, [c.fix], {}, { install, verifyRun });
    // baseline and reverted tree: each a [<wt>, <wt>/shop/worker] pair; shop/api has no lockfile
    expect(seen).toHaveLength(4);
    for (const i of [0, 2]) expect(seen[i + 1]).toBe(seen[i] + '/shop/worker');
    expect(seen.some((d) => d.endsWith('/shop/api'))).toBe(false);
    expect(install.mock.calls[1]![1]).toBe('pnpm install --frozen-lockfile --prefer-offline');
  });

  it('a failed suite root install is an error row naming the suite', T, async () => {
    const { root, c } = await buildRepo();
    withPackageSuites(root);
    const install = vi.fn(async (dir: string) => {
      if (!posixDir(dir).endsWith('/shop/worker')) return junction(dir);
      return capAt40(path.join(dir, '..', '..')) ? ({ ok: false, error: 'boom' } as const) : ({ ok: true } as const);
    });
    const verifyRun = vi.fn(async (dir: string) => ({ result: { exitCode: 1 as const, summary: '' }, statuses: okStatuses(dir) }));
    const r = await runInvert(root, [c.fix], {}, { install, verifyRun });
    expect(r.exitCode).toBe(0);
    expect(rowFor(root, c.fix)).toContain('| error |');
    expect(rowFor(root, c.fix)).toContain('worker suite (shop/worker): boom');
  });

  it('first removes a worktree a killed run left behind, without touching its node_modules target', T, async () => {
    const { root, c } = await buildRepo();
    await withPrepare(root);
    const dead = spawnSync(process.execPath, ['-e', '']).pid!; // has exited by now
    const left = mkdtempSync(path.join(tmpdir(), 'lemmata-invert-'));
    const target = mkdtempSync(path.join(tmpdir(), 'lemmata-nm-'));
    writeFileSync(path.join(target, 'keep.js'), '1');
    git(root, 'worktree', 'add', '-q', '--detach', path.join(left, 'wt'), 'HEAD');
    symlinkSync(target, path.join(left, 'wt', 'node_modules'), 'junction');
    writeFileSync(path.join(left, 'owner'), JSON.stringify({ pid: dead, root }));
    const r = await runInvert(root, [c.fix], {}, { install: async (d) => junction(d), prepare: async () => 'exit 1: build-it', verifyRun: vi.fn() });
    expect(r.exitCode).toBe(2);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(path.join(target, 'keep.js'))).toBe(true);
    expect(trees(root)).not.toContain(path.basename(left));
    await rm(target, { recursive: true, force: true });
  });

  it('a prepare failure at the baseline stops the run', T, async () => {
    const { root, c } = await buildRepo();
    await withPrepare(root);
    const prepare = vi.fn(async () => 'exit 1: build-it' + NL + 'TS2304 boom');
    const verifyRun = vi.fn();
    const r = await runInvert(root, [c.fix], {}, { install: async (d) => junction(d), prepare, verifyRun });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('baseline prepare failed: exit 1: build-it' + NL + 'TS2304 boom');
    expect(r.summary.split('prepare failed')).toHaveLength(2);
    expect(verifyRun).not.toHaveBeenCalled();
    expect(trees(root)).not.toContain('lemmata-invert-');
  });

  it('a prepare failure after the revert is an error row and the next commit still runs', T, async () => {
    const { root, c } = await buildRepo();
    await withPrepare(root);
    const prepare = vi.fn(async (dir: string) => (capAt40(dir) ? 'exit 1: build-it' + NL + 'TS2304 boom' : null));
    const verifyRun = vi.fn(async (dir: string) => ({ result: { exitCode: 1 as const, summary: '' }, statuses: okStatuses(dir) }));
    const r = await runInvert(root, [c.fix, c.readme], {}, { install: async (d) => junction(d), prepare, verifyRun });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, c.fix);
    expect(row).toContain('| error |');
    expect(row).toContain('prepare failed after revert: exit 1: build-it');
    expect(row.split('prepare failed')).toHaveLength(2);
    // The table cell keeps the first line; the build output goes under the table.
    expect(row).not.toContain('TS2304');
    expect(outputFor(root, c.fix)).toContain('TS2304 boom');
    expect(rowFor(root, c.readme)).toContain('no-source-changes');
  });

  it('a prepare failure on the at-commit path is an error row naming the commit', T, async () => {
    const { root, c } = await buildRepo();
    await withPrepare(root);
    let call = 0;
    // The HEAD baseline builds; the tree at the commit does not.
    const prepare = vi.fn(async () => (++call === 1 ? null : 'exit 1: build-it' + NL + 'TS2304 boom'));
    const verifyRun = vi.fn(async (dir: string) => ({ result: { exitCode: 1 as const, summary: '' }, statuses: okStatuses(dir) }));
    const r = await runInvert(root, [c.later], { atCommit: true }, { install: async (d) => junction(d), prepare, verifyRun });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, c.later);
    expect(row).toContain('| error |');
    expect(row).toContain(`evidence does not run at ${c.later.slice(0, 8)}: prepare failed: exit 1: build-it`);
    expect(row.split('prepare failed')).toHaveLength(2);
    expect(row).not.toContain('TS2304');
    expect(outputFor(root, c.later)).toContain('TS2304 boom');
  });

  it('--spec scores against that spec only: every verify runs only its rules', T, async () => {
    const { root, c } = await buildRepo();
    const calls: (string[] | undefined)[] = [];
    const verifyRun = vi.fn(async (dir: string, _a?: unknown, o?: { only?: string[] }) => {
      calls.push(o?.only);
      const red = { color: 'red' as const, achieved: 'L0' as const, reasons: ['test-failed:x'] };
      const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
      return { result: { exitCode: 1 as const, summary: '' }, statuses: new Map([['R-demo-001', capAt40(dir) ? red : ok], ['R-demo-002', ok]]) };
    });
    const r = await runInvert(root, [c.fix], { spec: 'demo' }, { install: async (d) => junction(d), verifyRun });
    expect(r.exitCode).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    for (const only of calls) expect(only).toEqual(expect.arrayContaining(['R-demo-001']));
    expect(calls[0]).toEqual(['R-demo-001', 'R-demo-002']);
    const bad = await runInvert(root, [c.fix], { spec: 'nope' }, { install: async (d) => junction(d), verifyRun });
    expect(bad.exitCode).toBe(2);
    expect(bad.summary).toContain('unknown spec "nope"');
  });

  it('classifies caught / no-source-changes / conflicting-at-HEAD and never leaves worktrees', T, async () => {
    const { root, c } = await buildRepo();
    const install = vi.fn(async (dir: string) => junction(dir));
    const r = await runInvert(root, [c.fix, c.readme, c.later], {}, { install });
    expect(r.exitCode).toBe(0);
    // Only commits evaluated at HEAD are scored; the rest are counted apart.
    expect(r.summary).toContain(
      'lemmata invert: 1/1 caught at HEAD; not in the score: 1 evaluated at the commit itself (0 caught there), 1 other (no source changes, does not apply or error)',
    );
    expect(report(root)).toContain('1/1 caught at HEAD; not in the score:');
    const fix = rowFor(root, c.fix);
    expect(fix).toContain('caught');
    expect(fix).toContain('R-demo-001');
    expect(fix).toContain('green -> red');
    expect(rowFor(root, c.readme)).toContain('no-source-changes');
    // The reverse patch conflicts at HEAD, so it is evaluated at the commit itself (where it applies; no rule depends on extra.ts).
    expect(rowFor(root, c.later)).toContain('| not-caught |');
    expect(rowFor(root, c.later)).toContain('at ' + c.later.slice(0, 8));
    expect(trees(root)).not.toContain('lemmata-invert-');
  });

  it('an install failure is an error row and the next commit still runs', T, async () => {
    const { root, c } = await buildRepo();
    let calls = 0;
    const install = vi.fn(async (dir: string) => {
      calls++;
      if (calls === 2) return { ok: false, error: 'boom' } as const;
      return junction(dir);
    });
    const r = await runInvert(root, [c.fix, c.fix], {}, { install });
    expect(r.exitCode).toBe(0);
    const rows = report(root).split(NL).filter((l) => l.startsWith(`| ${c.fix.slice(0, 8)} `));
    expect(rows[0]).toContain('error');
    expect(rows[0]).toContain('boom');
    expect(rows[1]).toContain('| caught |');
    expect(trees(root)).not.toContain('lemmata-invert-');
  });

  it('a HEAD baseline whose evidence does not run exits 2 instead of reporting not-caught', T, async () => {
    const { root, c } = await buildRepo();
    const install = vi.fn(async (dir: string) => junction(dir));
    const statuses = new Map([
      ['R-demo-001', { color: 'red' as const, achieved: 'L0' as const, reasons: ['no-evidence', "evidence-load-failed:x.test.ts:1 Cannot find module 'lemmata/witness'"] }],
      ['R-demo-002', { color: 'yellow' as const, achieved: 'L0' as const, reasons: ['no-evidence'] }],
      // An assumption has no evidence either: it must not hide that no evidence runs.
      ['R-demo-003', { color: 'assumed' as const, achieved: 'L0' as const, reasons: ['assumption'] }],
    ]);
    const verifyRun = vi.fn(async () => ({ result: { exitCode: 1 as const, summary: '' }, statuses }));
    const r = await runInvert(root, [c.fix], {}, { install, verifyRun });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/evidence does not run at HEAD/);
    expect(r.summary).toContain('lemmata/witness');
    expect(verifyRun).toHaveBeenCalledTimes(1);
    expect(trees(root)).not.toContain('lemmata-invert-');
  });

  it('rules whose evidence cannot load at the evaluated tree are listed as not measurable', T, async () => {
    const { root, c } = await buildRepo();
    const install = vi.fn(async (dir: string) => junction(dir));
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    const broken = { color: 'red' as const, achieved: 'L0' as const, reasons: ['no-evidence', "type-error:t.test.ts:3 Module './x' has no exported member 'getView'"] };
    let call = 0;
    const verifyRun = vi.fn(async () => {
      call++;
      // 1: HEAD baseline (all measurable); 2: baseline at the commit (R-demo-002 cannot load); 3: after the revert.
      const two = call === 1 ? ok : broken;
      return { result: { exitCode: 1 as const, summary: '' }, statuses: new Map([['R-demo-001', ok], ['R-demo-002', two]]) };
    });
    const r = await runInvert(root, [c.later], { atCommit: true }, { install, verifyRun });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, c.later);
    expect(row).toContain('| not-caught |');
    expect(row).toContain('R-demo-002');
    expect(report(root)).toContain('| not measurable |');
    expect(r.summary).toMatch(/not-caught[^\n]*1 rule\(s\) not measurable/);
  });

  it('a lock violation at the HEAD baseline exits 2; it is not "not measurable"', T, async () => {
    const { root, c } = await buildRepo();
    const install = vi.fn(async (dir: string) => junction(dir));
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    const locked = { color: 'red' as const, achieved: 'L0' as const, reasons: ['lock:tests/lemmata/demo/x.test.ts changed'] };
    const verifyRun = vi.fn(async () => ({
      result: { exitCode: 1 as const, summary: '' },
      statuses: new Map([['R-demo-001', ok], ['R-demo-002', locked]]),
    }));
    const r = await runInvert(root, [c.fix], {}, { install, verifyRun });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/lock violation at HEAD/);
    expect(r.summary).toContain('lock:tests/lemmata/demo/x.test.ts changed');
    expect(verifyRun).toHaveBeenCalledTimes(1);
  });

  it('a lock violation at an at-commit baseline makes that row an error, not "not measurable"', T, async () => {
    const { root, c } = await buildRepo();
    const install = vi.fn(async (dir: string) => junction(dir));
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    const locked = { color: 'red' as const, achieved: 'L0' as const, reasons: ['lock:.lemmata/rules/demo.rules.yaml changed'] };
    let call = 0;
    const verifyRun = vi.fn(async () => {
      call++;
      const two = call === 1 ? ok : locked;
      return { result: { exitCode: 1 as const, summary: '' }, statuses: new Map([['R-demo-001', ok], ['R-demo-002', two]]) };
    });
    const r = await runInvert(root, [c.later], { atCommit: true }, { install, verifyRun });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, c.later);
    expect(row).toContain('| error |');
    expect(row).toContain('lock violation at');
    expect(row).not.toContain('| R-demo-002 |');
    expect(verifyRun).toHaveBeenCalledTimes(2);
  });

  const afterRevert = async (reasons: Record<string, string[]>) => {
    const { root, c } = await buildRepo();
    const install = vi.fn(async (dir: string) => junction(dir));
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    const verifyRun = vi.fn(async (dir: string) => {
      const entries = Object.keys(reasons).length === 0 ? [] : Object.entries(reasons);
      const m = new Map<string, { color: Color; achieved: 'L0' | 'L2'; reasons: string[] }>([['R-demo-001', ok], ['R-demo-002', ok], ['R-demo-003', { color: 'assumed', achieved: 'L0', reasons: ['assumption'] }]]);
      if (capAt40(dir)) for (const [id, rs] of entries) m.set(id, { color: 'red' as const, achieved: 'L0' as const, reasons: rs });
      return { result: { exitCode: 1 as const, summary: '' }, statuses: m };
    });
    const r = await runInvert(root, [c.fix], {}, { install, verifyRun });
    return { r, row: rowFor(root, c.fix), rep: report(root) };
  };

  it('a revert that only breaks the evidence (load/type errors) is breaks-evidence and not counted as caught', T, async () => {
    const { r, row, rep } = await afterRevert({ 'R-demo-001': ['type-error:x.test.ts:3 no exported member'] });
    expect(row).toContain('| breaks-evidence |');
    expect(row).not.toContain('| caught |');
    expect(r.summary).toContain('0/1 caught');
    expect(r.summary).toContain('breaks-evidence');
    expect(rep).toContain('0/1 caught');
    expect(rep).toMatch(/breaks-evidence/);
  });

  it('a change where some rule went red on a failing test stays caught', T, async () => {
    const { r, row } = await afterRevert({ 'R-demo-001': ['type-error:x.test.ts:3 no exported member'], 'R-demo-002': ['test-failed'] });
    expect(row).toContain('| caught |');
    expect(r.summary).toContain('1/1 caught');
  });

  it('an assumed rule that a run-wide error turned red is not listed as changed; its lock violation still counts', T, async () => {
    const { row } = await afterRevert({ 'R-demo-002': ['test-failed'], 'R-demo-003': ['no-evidence', 'run-error'] });
    expect(row).toContain('| caught |');
    expect(row).not.toContain('R-demo-003');
    const locked = await afterRevert({ 'R-demo-003': ['no-evidence', 'lock:src/cap.ts changed'] });
    expect(locked.row).toContain('| error |');
  });

  it('a load reason beside another non-load reason stays caught', T, async () => {
    const { row } = await afterRevert({ 'R-demo-001': ['type-error:x.test.ts:3 nope', 'cheat:skip'] });
    expect(row).toContain('| caught |');
  });

  it('a non-load reason hidden beyond the third reason still keeps the row caught', T, async () => {
    const { row } = await afterRevert({ 'R-demo-001': ['no-evidence', 'type-error:a', 'run-error:b', 'witness-not-hit'] });
    expect(row).toContain('| caught |');
  });

  it('a lock violation in the reverted tree is an error, not caught or breaks-evidence', T, async () => {
    const { r, row } = await afterRevert({ 'R-demo-001': ['lock:src/cap.ts changed'] });
    expect(row).toContain('| error |');
    expect(row).toContain('lock violation in the reverted tree: lock:src/cap.ts changed');
    // An error measured nothing: it is left out of the score, never counted as a miss or a catch.
    expect(r.summary).toContain('0/0 caught at HEAD; not in the score: 1 other');
  });

  it('a rule that went red only once (flaky) is not counted; a rule red again alone and green without the revert is', T, async () => {
    const { root, c } = await buildRepo();
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    const red = { color: 'red' as const, achieved: 'L0' as const, reasons: ['test-failed'] };
    let fullReverted = 0;
    const verifyRun = vi.fn(async (dir: string, _a?: unknown, o?: { only?: string[] }) => {
      // R-demo-001 follows the tree; R-demo-002 goes red in the reverted full run only, never when rerun alone.
      const full = o?.only === undefined;
      if (capAt40(dir) && full) fullReverted++;
      return {
        result: { exitCode: 1 as const, summary: '' },
        statuses: new Map([['R-demo-001', capAt40(dir) ? red : ok], ['R-demo-002', capAt40(dir) && full && fullReverted === 1 ? red : ok]]),
      };
    });
    const r = await runInvert(root, [c.fix], {}, { install: async (d) => junction(d), verifyRun });
    expect(r.summary).toContain('1/1 caught at HEAD');
    const row = rowFor(root, c.fix);
    expect(row).toContain('| caught |');
    expect(row).toContain('R-demo-001 green -> red');
    expect(row).not.toContain('R-demo-002 green -> red');
    expect(row).toContain('flaky (not counted): R-demo-002 (green when rerun alone with the change)');
    expect(r.summary).toContain('flaky (not counted): R-demo-002');
  });

  it('a revert whose only red rule is flaky is not-caught', T, async () => {
    const { root, c } = await buildRepo();
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    let call = 0;
    const verifyRun = vi.fn(async () => {
      call++;
      const m = new Map([['R-demo-001', call === 2 ? { color: 'red' as const, achieved: 'L0' as const, reasons: ['test-failed'] } : ok]]);
      return { result: { exitCode: 1 as const, summary: '' }, statuses: m };
    });
    const r = await runInvert(root, [c.fix], {}, { install: async (d) => junction(d), verifyRun });
    expect(r.summary).toContain('0/1 caught at HEAD');
    expect(rowFor(root, c.fix)).toContain('| not-caught |');
  });

  it('a commit that only changes docs/ is no-source-changes even for .ts files', T, async () => {
    const { root } = await buildRepo();
    put(root, 'docs/x.ts', 'export const d = 1;' + NL);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'docs example');
    const sha = git(root, 'rev-parse', 'HEAD');
    const r = await runInvert(root, [sha], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(0);
    expect(rowFor(root, sha)).toContain('| no-source-changes |');
  });

  it('an unknown commit exits 2 before any worktree is created', T, async () => {
    const { root } = await buildRepo();
    const before = trees(root);
    const install = vi.fn(async (dir: string) => junction(dir));
    const r = await runInvert(root, ['does-not-exist'], {}, { install });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('does-not-exist');
    expect(install).not.toHaveBeenCalled();
    expect(trees(root)).toBe(before);
  });

  it('an uncommitted change to a locked file exits 2', T, async () => {
    const { root, c } = await buildRepo();
    const before = trees(root);
    const file = path.join(root, 'tests/lemmata/cap.test.ts');
    writeFileSync(file, readFileSync(file, 'utf8') + '// edit' + NL);
    const r = await runInvert(root, [c.fix], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/uncommitted/);
    expect(trees(root)).toBe(before);
  });

  it('an uncommitted change to lock.json itself exits 2 before any worktree', T, async () => {
    const { root, c } = await buildRepo();
    const before = trees(root);
    const file = path.join(root, '.lemmata/lock.json');
    writeFileSync(file, readFileSync(file, 'utf8') + NL);
    const install = vi.fn(async (dir: string) => junction(dir));
    const r = await runInvert(root, [c.fix], {}, { install });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/uncommitted/);
    expect(install).not.toHaveBeenCalled();
    expect(trees(root)).toBe(before);
  });

  it('a caught row says why the rule went red', T, async () => {
    const { root, c } = await buildRepo();
    const r = await runInvert(root, [c.fix], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(0);
    expect(rowFor(root, c.fix)).toContain('test-failed');
  });

  it('resolves HEAD once: a commit made mid-run does not change later worktrees', T, async () => {
    const { root, c } = await buildRepo();
    const head = git(root, 'rev-parse', 'HEAD');
    const seen: string[] = [];
    let n = 0;
    const install = vi.fn(async (dir: string) => {
      seen.push(git(dir, 'rev-parse', 'HEAD'));
      if (++n === 1) {
        put(root, 'src/moved.ts', 'export const m = 1;' + NL);
        git(root, 'add', '-A');
        git(root, 'commit', '-q', '-m', 'moved during run');
      }
      return junction(dir);
    });
    const r = await runInvert(root, [c.fix], {}, { install });
    expect(r.exitCode).toBe(0);
    expect(git(root, 'rev-parse', 'HEAD')).not.toBe(head);
    expect(seen).toEqual([head, head]);
    expect(report(root)).toContain(`HEAD ${head.slice(0, 8)}`);
  });

  it('not a git repository exits 2', T, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-ic-'));
    dirs.push(dir);
    const r = await runInvert(dir, ['HEAD'], {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/git/);
  });

  it('SIGINT cleans up every live worktree, then re-raises the signal and removes its handlers', T, async () => {
    const { root, c } = await buildRepo();
    const proc = Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const install = vi.fn(async (dir: string) => {
      await gate;
      return junction(dir);
    });
    const done = runInvert(root, [c.fix], {}, { install, proc });
    while (install.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 50));
    expect(trees(root)).toContain('lemmata-invert-');
    proc.emit('SIGINT');
    while (proc.kill.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 50));
    expect(proc.kill).toHaveBeenCalledWith(4242, 'SIGINT');
    expect(trees(root)).not.toContain('lemmata-invert-');
    expect(proc.listenerCount('SIGINT')).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    release();
    await done.catch(() => undefined);
    expect(trees(root)).not.toContain('lemmata-invert-');
  });
});

/**
 * Like buildRepo, but the fix (cap 36) is later rewritten on the same line so its reverse patch conflicts at HEAD.
 * The last commit edits the locked evidence and re-locks; with `helper` it imports a module that only exists after the fix.
 */
async function buildConflictRepo(helper: boolean, contract?: ContractEntry, extra?: { noEvidenceRule?: boolean; protectCap?: boolean }): Promise<{ root: string; fix: string }> {
  const { root, c } = await buildRepo();
  put(root, 'src/cap.ts', `export function pickCovers(clips: string[]): string[] {${NL}  return clips.slice(0, 30 + 6);${NL}}${NL}`);
  if (helper) put(root, 'src/helper.ts', 'export const h = 1;' + NL);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'refactor cap');
  const file = path.join(root, 'tests/lemmata/cap.test.ts');
  const text = readFileSync(file, 'utf8');
  const edited = helper
    ? `import { h } from '../../src/helper';${NL}` + text.replace("expect(pickCovers(input)).toEqual(['a', 'b', 'c']);", "expect(pickCovers(input)).toEqual(['a', 'b', 'c']);" + NL + '    expect(h).toBe(1);')
    : text + '// relocked' + NL;
  writeFileSync(file, edited);
  if (extra?.noEvidenceRule) {
    const rules = path.join(root, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rules, readFileSync(rules, 'utf8') + ['  - id: R-demo-003', '    statement: No evidence yet', '    source:', '      file: spec.md', '      line: 7', '    kind: behavior', '    criticality: normal', '    pinned: {}', '    witness: null', ''].join(NL));
  }
  if (extra?.protectCap) put(root, '.lemmata/config.yaml', 'protected:' + NL + '  - src/cap.ts' + NL);
  if (contract) await saveContract(root, { specId: 'demo', entries: [contract] }, 'locked');
  await lockAccept(root, { allowChanges: true });
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'evidence update');
  return { root, fix: c.fix };
}

describe('runInvert at-commit evaluation', () => {
  it('falls back to the fix commit when the reverse patch conflicts at HEAD, and catches the bug there', T, async () => {
    const { root, fix } = await buildConflictRepo(false);
    const porcelain = git(root, 'status', '--porcelain');
    const r = await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, fix);
    expect(row).toContain('| caught |');
    expect(row).toContain(`at ${fix.slice(0, 8)}`);
    expect(row).toContain('R-demo-001');
    expect(git(root, 'status', '--porcelain')).toBe(porcelain);
    expect(git(root, 'rev-parse', 'HEAD')).not.toBe(fix);
    expect(trees(root)).not.toContain('lemmata-invert-');
  });

  it('evidence importing a module absent at the fix commit is an error, never caught', T, async () => {
    const { root, fix } = await buildConflictRepo(true);
    const r = await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, fix);
    expect(row).toContain('| error |');
    expect(row).toContain(`evidence does not run at ${fix.slice(0, 8)}`);
    expect(row).not.toContain('| caught |');
  });

  it('breaks-evidence is also reported on the at-commit path and not counted', T, async () => {
    const { root, fix } = await buildConflictRepo(false);
    const ok = { color: 'green' as const, achieved: 'L2' as const, reasons: [] as string[] };
    const verifyRun = vi.fn(async (dir: string) => {
      const m = new Map([['R-demo-001', capAt40(dir) ? { color: 'red' as const, achieved: 'L0' as const, reasons: ['type-error:x.test.ts:1 missing export'] } : ok]]);
      return { result: { exitCode: 1 as const, summary: '' }, statuses: m };
    });
    const r = await runInvert(root, [fix], {}, { install: async (d) => junction(d), verifyRun });
    expect(rowFor(root, fix)).toContain('| breaks-evidence |');
    expect(rowFor(root, fix)).toContain('at ' + fix.slice(0, 8));
    expect(r.summary).toContain('0/0 caught at HEAD; not in the score: 1 evaluated at the commit itself (0 caught there)');
  });

  it('--at-commit forces at-commit evaluation for a commit that applies at HEAD; default stays at HEAD', T, async () => {
    const { root, c } = await buildRepo();
    const install = async (d: string) => junction(d);
    await runInvert(root, [c.fix], {}, { install });
    expect(rowFor(root, c.fix)).toContain('| HEAD |');
    await runInvert(root, [c.fix], { atCommit: true }, { install });
    const row = rowFor(root, c.fix);
    expect(row).toContain('| caught |');
    expect(row).toContain(`at ${c.fix.slice(0, 8)}`);
  });

  it('a contract entry with origin existing is not overlaid: at-commit evaluation sees the own source of the commit', T, async () => {
    const entry: ContractEntry = { module: 'src/cap.ts', export: 'pickCovers', signature: '(clips: string[]) => string[]', rules: ['R-demo-001'], origin: 'existing' };
    const { root, fix } = await buildConflictRepo(false, entry);
    const r = await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, fix);
    // Overlaying HEAD's cap.ts would have made the reverse patch conflict (does-not-apply) or test the wrong code.
    expect(row).toContain('| caught |');
    expect(row).toContain('at ' + fix.slice(0, 8));
  });

  it('a contract entry with origin proposed that is missing at the commit is overlaid from HEAD', T, async () => {
    const entry: ContractEntry = { module: 'src/helper.ts', export: 'h', signature: 'number', rules: ['R-demo-001'], origin: 'proposed' };
    const { root, fix } = await buildConflictRepo(true, entry);
    const r = await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    expect(r.exitCode).toBe(0);
    const row = rowFor(root, fix);
    expect(row).toContain('| caught |');
    expect(row).toContain('at ' + fix.slice(0, 8));
  });

  it('a rule without evidence does not hide a broken at-commit baseline', T, async () => {
    const { root, fix } = await buildConflictRepo(true, undefined, { noEvidenceRule: true });
    await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    const row = rowFor(root, fix);
    expect(row).toContain('| error |');
    expect(row).toContain('evidence does not run at ' + fix.slice(0, 8));
  });

  it('does-not-apply when the patch fails at HEAD and at the commit (a locked source file is overlaid)', T, async () => {
    const { root, fix } = await buildConflictRepo(false, undefined, { protectCap: true });
    await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    const row = rowFor(root, fix);
    expect(row).toContain('| does-not-apply |');
    expect(row).toContain('at ' + fix.slice(0, 8));
  });

  it('a proposed module touched by the commit keeps the commit version and says so', T, async () => {
    const entry: ContractEntry = { module: 'src/cap.ts', export: 'pickCovers', signature: '(clips: string[]) => string[]', rules: ['R-demo-001'], origin: 'proposed' };
    const { root, fix } = await buildConflictRepo(false, entry);
    await runInvert(root, [fix], {}, { install: async (d) => junction(d) });
    const row = rowFor(root, fix);
    expect(row).toContain('| caught |');
    expect(row).toContain('kept the commit');
  });
});
