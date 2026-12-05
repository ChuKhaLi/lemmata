import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { angularAdapter, ngRunnerConfig, type RunNodeFn } from '../../src/adapters/angular.js';
import { AdapterError, MutationUnavailableError } from '../../src/adapters/types.js';
import type { Suite } from '../../src/suites.js';

const suite: Suite = {
  name: 'web',
  evidenceDir: 'web-evidence',
  runner: 'angular',
  tsconfig: null,
  witness: 'meta',
  description: '',
  mutation: false,
  trial: false,
  angular: { project: 'app', target: 'test' },
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ng-adapter-'));
  writeFileSync(
    path.join(root, 'angular.json'),
    JSON.stringify({
      projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { setupFiles: ['src/setup.ts'] } } } } },
    }),
  );
  // The runner config's execArgv shape depends on the vitest major, read from the repo.
  mkdirSync(path.join(root, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), '{}');
  writeFileSync(path.join(root, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ name: 'vitest', version: '5.0.5' }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const arg = (args: string[], flag: string): string => args[args.indexOf(flag) + 1]!;
const lastSetup = (args: string[]): string => args[args.lastIndexOf('--setup-files') + 1]!;
const runKeyOf = (args: string[]): string => /lemmata_[0-9a-f]{24}/.exec(readFileSync(path.resolve(root, lastSetup(args)), 'utf8'))![0];
const includes = (args: string[]): string[] => args.flatMap((a, i) => (a === '--include' ? [args[i + 1]!] : []));

type Test = { status: string; title: string; meta?: unknown };
const report = (files: Record<string, Test[]>, key: string, extra: object = {}) => ({
  success: true,
  testResults: Object.entries(files).map(([name, tests]) => ({
    name,
    status: tests.every((t) => t.status === 'passed') ? 'passed' : 'failed',
    assertionResults: tests.map((t) => ({ fullName: t.title, title: t.title, status: t.status, meta: t.meta === undefined ? { [key]: { records: [], refusals: [] } } : t.meta })),
  })),
  ...extra,
});

const entry = () => 'ng.js';
const noRun = (): RunNodeFn => async () => {
  throw new Error('run must not be called');
};

describe('angularAdapter', () => {
  it('spawns ng test with absolute includes, target setup files before the meta setup, json reporter', async () => {
    const dir = path.join(root, 'Dự án x');
    mkdirSync(dir);
    const file = 'Dự án x/a b.spec.ts';
    writeFileSync(path.join(root, file), '');
    let seen: string[] = [];
    let env: NodeJS.ProcessEnv = {};
    let entryArg = '';
    const run: RunNodeFn = async (_r, en, args, e) => {
      entryArg = en;
      seen = args;
      env = e;
      writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [path.join(root, file)]: [{ status: 'passed', title: '[R-web-001] ok' }] }, runKeyOf(args))));
      return { code: 0, stderr: '' };
    };
    const prev = process.env.UPDATE_SNAPSHOT;
    process.env.UPDATE_SNAPSHOT = '1';
    let res;
    try {
      res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, [file]);
    } finally {
      if (prev === undefined) delete process.env.UPDATE_SNAPSHOT;
      else process.env.UPDATE_SNAPSHOT = prev;
    }
    expect(entryArg).toBe('ng.js');
    expect(seen.slice(0, 3)).toEqual(['test', 'app', '--watch=false']);
    expect(includes(seen)).toEqual([path.resolve(root, file)]);
    const setups = seen.flatMap((a, i) => (a === '--setup-files' ? [seen[i + 1]!] : []));
    expect(setups[0]).toBe('src/setup.ts');
    // ng test joins --setup-files onto the workspace root: the meta setup is a repo-root file named relatively.
    expect(setups[1]).toMatch(/^\.lemmata-setup-[0-9a-f]+\.mjs$/);
    expect(seen).not.toContain('--ts-config');
    expect(seen.slice(seen.indexOf('--reporters'), seen.indexOf('--output-file'))).toEqual(['--reporters', 'json', '--reporters', 'dot']);
    expect(env.CI).toBe('true');
    expect(env.UPDATE_SNAPSHOT).toBeUndefined();
    // this machine's Node has the permission model: the test processes run under it, through a generated runner config
    expect(arg(seen, '--runner-config')).toMatch(/^\.lemmata-ng-vitest-[0-9a-f]+\.config\.mjs$/);
    expect(seen).not.toContain('--configuration');
    expect(env.NO_COLOR).toBe('1');
    // this machine's Node (22.23.x) has --disable-sigusr1: SIGUSR1 must not open the inspector in ng test either
    expect(env.NODE_OPTIONS ?? '').toContain('--disable-sigusr1');
    expect(res.outcomes).toEqual([{ file, name: '[R-web-001] ok', status: 'pass', ruleIds: ['R-web-001'] }]);
    expect(res.guardRefusals).toBeUndefined();
  });

  it('R6: a target other than test runs `run <project>:<target>` with the same remaining flags', async () => {
    writeFileSync(
      path.join(root, 'angular.json'),
      JSON.stringify({
        projects: { app: { architect: { unit: { builder: '@angular/build:unit-test', options: { setupFiles: ['src/unit-setup.ts'] } } } } },
      }),
    );
    const file = 'a.spec.ts';
    writeFileSync(path.join(root, file), '');
    let seen: string[] = [];
    const run: RunNodeFn = async (_r, _en, args) => {
      seen = args;
      writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [path.join(root, file)]: [{ status: 'passed', title: '[R-web-001] ok' }] }, runKeyOf(args))));
      return { code: 0, stderr: '' };
    };
    await angularAdapter({ ...suite, angular: { project: 'app', target: 'unit' } }, { run, ngEntry: entry }).runTests(root, [file]);
    expect(seen.slice(0, 3)).toEqual(['run', 'app:unit', '--watch=false']);
    expect(includes(seen)).toEqual([path.resolve(root, file)]);
    expect(seen[seen.indexOf('--setup-files') + 1]).toBe('src/unit-setup.ts');
    expect(seen.slice(seen.indexOf('--reporters'), seen.indexOf('--output-file'))).toEqual(['--reporters', 'json', '--reporters', 'dot']);
  });

  it('maps meta witness records to the file; a passed test without meta fails closed', async () => {
    writeFileSync(path.join(root, 'a.spec.ts'), '');
    const abs = path.join(root, 'a.spec.ts');
    const good: RunNodeFn = async (_r, _e, args) => {
      const k = runKeyOf(args);
      writeFileSync(
        arg(args, '--output-file'),
        JSON.stringify(
          report({ [abs]: [{ status: 'passed', title: 'RULE-1 ok', meta: { [k]: { records: [{ kind: 'witness', ruleId: 'RULE-1', caller: abs }, { kind: 'prop', ruleId: 'RULE-2', numRuns: 5, numSkips: 1, caller: abs }], refusals: [] } } }] }, k),
        ),
      );
      return { code: 0, stderr: '' };
    };
    const res = await angularAdapter(suite, { run: good, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect([...res.witnessed.get('RULE-1')!]).toEqual(['a.spec.ts']);
    expect(res.properties.get('RULE-2')!.get('a.spec.ts')).toEqual({ numRuns: 5, numSkips: 1 });
    const bad: RunNodeFn = async (_r, _e, args) => {
      writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [abs]: [{ status: 'passed', title: 't', meta: {} }] }, 'x')));
      return { code: 0, stderr: '' };
    };
    await expect(angularAdapter(suite, { run: bad, ngEntry: entry }).runTests(root, ['a.spec.ts'])).rejects.toBeInstanceOf(AdapterError);
  });

  it('refusals in the report meta come back as witnessRefusals; the setup file embeds the evidence list', async () => {
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src', 'forge.ts'), '');
    writeFileSync(path.join(root, 'a.spec.ts'), '');
    const abs = path.join(root, 'a.spec.ts');
    const forge = path.join(root, 'src', 'forge.ts').split(path.sep).join('/');
    let setup = '';
    const run: RunNodeFn = async (_r, _e, args) => {
      const k = runKeyOf(args);
      setup = readFileSync(path.resolve(root, lastSetup(args)), 'utf8');
      const refused = { [k]: { records: [], refusals: [{ why: 'caller', caller: process.platform === 'win32' ? forge.toLowerCase() : forge }] } };
      writeFileSync(
        arg(args, '--output-file'),
        JSON.stringify({ ...report({ [abs]: [{ status: 'failed', title: 'RULE-1 forged', meta: refused }, { status: 'passed', title: 'RULE-2 ok' }] }, k), success: false }),
      );
      return { code: 1, stderr: '' };
    };
    const res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect(res.outcomes.map((o) => o.status)).toEqual(['fail', 'pass']);
    expect(res.witnessRefusals).toEqual([{ caller: 'src/forge.ts', why: 'caller', file: 'a.spec.ts' }]);
    expect(setup).toContain(`const EVIDENCE = normAll(${JSON.stringify([abs])}`.slice(0, -1));
    expect(setup).toContain('const FC_IDENTITY = false;');
  });

  it('rejects files outside the requested set and missing files', async () => {
    writeFileSync(path.join(root, 'a.spec.ts'), '');
    const extra: RunNodeFn = async (_r, _e, args) => {
      const k = runKeyOf(args);
      writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [path.join(root, 'a.spec.ts')]: [{ status: 'passed', title: 't' }], [path.join(root, 'other.spec.ts')]: [] }, k)));
      return { code: 0, stderr: '' };
    };
    await expect(angularAdapter(suite, { run: extra, ngEntry: entry }).runTests(root, ['a.spec.ts'])).rejects.toThrow(/outside the evidence set/);
    const none: RunNodeFn = async (_r, _e, args) => {
      writeFileSync(arg(args, '--output-file'), JSON.stringify({ success: true, testResults: [] }));
      return { code: 0, stderr: '' };
    };
    await expect(angularAdapter(suite, { run: none, ngEntry: entry }).runTests(root, ['a.spec.ts'])).rejects.toThrow(/did not report results/);
  });

  it('a zero-assertion failed file becomes a load failure', async () => {
    const abs = path.join(root, 'a.spec.ts');
    const run: RunNodeFn = async (_r, _e, args) => {
      writeFileSync(arg(args, '--output-file'), JSON.stringify({ success: false, testResults: [{ name: abs, status: 'failed', message: 'boom', assertionResults: [] }] }));
      return { code: 1, stderr: '' };
    };
    const res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect(res.loadFailures).toEqual([{ file: 'a.spec.ts', message: 'boom' }]);
  });

  it('a failed test is reported as a failure with assertion flag', async () => {
    const abs = path.join(root, 'a.spec.ts');
    const run: RunNodeFn = async (_r, _e, args) => {
      writeFileSync(
        arg(args, '--output-file'),
        JSON.stringify({ success: false, testResults: [{ name: abs, status: 'failed', assertionResults: [{ fullName: 'RULE-1 t', status: 'failed', failureMessages: ['AssertionError: nope'] }] }] }),
      );
      return { code: 1, stderr: '' };
    };
    const res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect(res.outcomes[0]).toMatchObject({ status: 'fail', assertion: true, message: 'AssertionError: nope' });
  });

  it('an unhandled error in a failed run is reported in runErrors', async () => {
    const abs = path.join(root, 'a.spec.ts');
    const run: RunNodeFn = async (_r, _e, args) => {
      writeFileSync(
        arg(args, '--output-file'),
        JSON.stringify({ success: false, testResults: [{ name: abs, status: 'failed', assertionResults: [{ fullName: 'RULE-1 t', status: 'failed', failureMessages: ['AssertionError: nope'] }] }] }),
      );
      return { code: 1, stderr: ['noise', 'Unhandled Rejection', 'Error: late boom'].join(String.fromCharCode(10)) };
    };
    const res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect(res.runErrors).toHaveLength(1);
    expect(res.runErrors[0]).toMatch(/^Unhandled Rejection/);
  });

  it('a build failure with several files reruns each alone and merges', async () => {
    const a = path.join(root, 'a.spec.ts');
    let calls = 0;
    const run: RunNodeFn = async (_r, _e, args) => {
      calls++;
      const inc = includes(args);
      if (inc.length === 1 && inc[0] === a) {
        writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [a]: [{ status: 'passed', title: 'RULE-1 ok' }] }, runKeyOf(args))));
        return { code: 0, stderr: '' };
      }
      return { code: 1, stderr: inc.length === 1 ? 'b did not compile' : 'build failed' };
    };
    const res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts', 'b.spec.ts']);
    expect(calls).toBe(3);
    expect(res.outcomes.map((o) => o.file)).toEqual(['a.spec.ts']);
    expect(res.loadFailures).toEqual([{ file: 'b.spec.ts', message: 'b did not compile' }]);
  });

  it('a single file with no report is one load failure after one run', async () => {
    let calls = 0;
    const run: RunNodeFn = async () => {
      calls++;
      return { code: 1, stderr: 'x'.repeat(900) };
    };
    const res = await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect(calls).toBe(1);
    expect(res.loadFailures).toHaveLength(1);
    expect(res.loadFailures[0]!.file).toBe('a.spec.ts');
    expect(res.loadFailures[0]!.message.length).toBeLessThanOrEqual(500);
  });

  it('empty files never spawn', async () => {
    const res = await angularAdapter(suite, { run: noRun(), ngEntry: entry }).runTests(root, []);
    expect(res).toEqual({ outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() });
  });

  it('a rejected run removes the temp dir and leaves the repo untouched', async () => {
    let outDir = '';
    const before = readdirSync(root);
    const run: RunNodeFn = async (_r, _e, args) => {
      outDir = path.dirname(arg(args, '--output-file'));
      expect(existsSync(outDir)).toBe(true);
      throw new AdapterError('timed out');
    };
    await expect(angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts'])).rejects.toThrow('timed out');
    expect(existsSync(outDir)).toBe(false);
    expect(readdirSync(root)).toEqual(before);
  });

  it('the meta setup file and the generated tsconfig live in the repo root during the run and are removed after', async () => {
    const before = readdirSync(root);
    let during: string[] = [];
    const run: RunNodeFn = async () => {
      during =readdirSync(root).filter((n) => !before.includes(n));
      throw new AdapterError('timed out');
    };
    await expect(angularAdapter({ ...suite, tsconfig: 'tsconfig.spec.json' }, { run, ngEntry: entry }).runTests(root, ['a.spec.ts'])).rejects.toThrow('timed out');
    expect(during.sort()).toEqual([
      expect.stringMatching(/^\.lemmata-ng-tsconfig-[0-9a-f]+\.json$/),
      expect.stringMatching(/^\.lemmata-ng-vitest-[0-9a-f]+\.config\.mjs$/),
      expect.stringMatching(/^\.lemmata-setup-[0-9a-f]+\.mjs$/),
    ]);
    expect(readdirSync(root)).toEqual(before);
  });

  it('with a suite tsconfig, passes --ts-config to a repo-root config extending it with the evidence files', async () => {
    mkdirSync(path.join(root, 'Dự án x'));
    const files = ['Dự án x/a b.spec.ts', 'c.spec.ts'];
    for (const f of files) writeFileSync(path.join(root, f), '');
    let seen: string[] = [];
    let content: unknown;
    const run: RunNodeFn = async (_r, _e, args) => {
      seen = args;
      content = JSON.parse(readFileSync(path.resolve(root, arg(args, '--ts-config')), 'utf8'));
      const k = runKeyOf(args);
      writeFileSync(
        arg(args, '--output-file'),
        JSON.stringify(report(Object.fromEntries(files.map((f) => [path.join(root, f), [{ status: 'passed', title: 'RULE-1 ok' }]])), k)),
      );
      return { code: 0, stderr: '' };
    };
    const before = readdirSync(root);
    await angularAdapter({ ...suite, tsconfig: 'projects/app/tsconfig.spec.json' }, { run, ngEntry: entry }).runTests(root, files);
    const tsc = arg(seen, '--ts-config');
    expect(tsc).toMatch(/^\.lemmata-ng-tsconfig-[0-9a-f]+\.json$/);
    expect(seen.indexOf('--ts-config')).toBeLessThan(seen.indexOf('--include'));
    expect(seen.indexOf('--ts-config')).toBeGreaterThan(seen.indexOf('--watch=false'));
    expect(content).toEqual({ extends: './projects/app/tsconfig.spec.json', files: ['Dự án x/a b.spec.ts', 'c.spec.ts'] });
    expect(readdirSync(root)).toEqual(before);
  });

  it('without a suite tsconfig there is no --ts-config and no generated tsconfig', async () => {
    writeFileSync(path.join(root, 'a.spec.ts'), '');
    let seen: string[] = [];
    let extra: string[] = [];
    const before = readdirSync(root);
    const run: RunNodeFn = async (_r, _e, args) => {
      seen = args;
      extra = readdirSync(root).filter((n) => !before.includes(n));
      writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [path.join(root, 'a.spec.ts')]: [{ status: 'passed', title: 'RULE-1 ok' }] }, runKeyOf(args))));
      return { code: 0, stderr: '' };
    };
    await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts']);
    expect(seen).not.toContain('--ts-config');
    expect(extra.sort()).toEqual([expect.stringMatching(/^\.lemmata-ng-vitest-[0-9a-f]+\.config\.mjs$/), expect.stringMatching(/^\.lemmata-setup-[0-9a-f]+\.mjs$/)]);
  });

  it('the runner config wraps the target runnerConfig and runs the test processes under the permission model', async () => {
    writeFileSync(
      path.join(root, 'angular.json'),
      JSON.stringify({
        projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { runnerConfig: 'vitest-base.config.ts' } } } } },
      }),
    );
    writeFileSync(path.join(root, 'a.spec.ts'), '');
    let text = '';
    const run: RunNodeFn = async (_r, _e, args) => {
      text = readFileSync(path.resolve(root, arg(args, '--runner-config')), 'utf8');
      writeFileSync(arg(args, '--output-file'), JSON.stringify(report({ [path.join(root, 'a.spec.ts')]: [{ status: 'passed', title: 'RULE-1 ok' }] }, runKeyOf(args))));
      return { code: 0, stderr: '' };
    };
    const permissions = { allowWrite: ['out'], allowChildProcess: true, allowAddons: false, allowWorker: false, allowWasi: false };
    await angularAdapter(suite, { run, ngEntry: entry }).runTests(root, ['a.spec.ts'], { permissions });
    expect(text).toContain('import base from "./vitest-base.config.ts";');
    expect(text).toContain("pool: 'forks'");
    expect(text).toContain('"--permission"');
    expect(text).toContain(JSON.stringify(`--allow-fs-write=${path.join(root, 'out').split(path.sep).join('/')}/*`));
    expect(text).toContain('"--allow-child-process"');
    expect(text).toContain('return { ...cfg, test: { ...cfg.test, ...sandbox, env: { ...baseEnv, ...sandboxEnv } } };');
    // the test processes' os.tmpdir() is a scratch dir of the run (the only temp dir they may write), not tmp itself
    expect(text).toMatch(/const envOf = \(e\) => \{.*return \{ \.\.\.\{"TMPDIR":"[^"]*lemmata-ng-scratch-[^"]*","TEMP":/);
    expect(text).toContain('const sandboxEnv = envOf(cfg.test?.env);');
  });

  it('fails closed when the vitest version cannot be read (no safe execArgv shape)', async () => {
    writeFileSync(path.join(root, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ name: 'vitest', version: 'next' }));
    writeFileSync(path.join(root, 'a.spec.ts'), '');
    await expect(angularAdapter(suite, { run: noRun(), ngEntry: entry }).runTests(root, ['a.spec.ts'])).rejects.toThrow(
      /vitest version unreadable in this repo: ng test runs under the permission model need vitest >= 2/,
    );
  });

  it('the ng runner config does not rewrite or refuse test.projects (the builder drops them)', () => {
    const text = ngRunnerConfig('vitest-base.config.ts', { execArgv: ['--permission'], vitestMajor: 5, projects: false });
    expect(text).not.toContain('fixProjects(cfg.test.projects');
  });

  it('ngRunnerConfig without a target runnerConfig starts from an empty config; vitest 4+ uses test.execArgv', () => {
    const text = ngRunnerConfig(undefined, { execArgv: ['--permission'], vitestMajor: 5 });
    expect(text).toContain('const base = {};');
    expect(text).toContain("const sandboxOf = (t) => ({ pool: 'forks', poolMatchGlobs: [], coverage: { ...t?.coverage, enabled: false }, execArgv: [...keep(t?.execArgv), ...ours] });");
    expect(text).toContain('const ours = ["--permission"];');
  });

  it('a missing ng entry is an AdapterError', async () => {
    await expect(angularAdapter(suite, { run: noRun() }).runTests(root, ['a.spec.ts'])).rejects.toThrow(/ng not found: install @angular\/cli in/);
  });

  it('runMutation is unavailable', async () => {
    const p = angularAdapter(suite).runMutation(root, { mutate: [], testFiles: [] });
    await expect(p).rejects.toBeInstanceOf(MutationUnavailableError);
    await expect(p).rejects.toMatchObject({ reason: 'web-suite' });
  });
});
