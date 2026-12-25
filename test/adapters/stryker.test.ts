import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  forwardSignals,
  killTree,
  parseFirstRun,
  watchFirstRun,
  type FirstRun,
  parseStrykerReport,
  removeAll,
  removeAllPatiently,
  removeStaleStrykerFiles,
  hostToken,
  runStryker,
  strykerPoolOption,
  TASKKILL_TIMEOUT_MS,
  typescriptMajor,
} from '../../src/adapters/stryker.js';
import { AdapterError, MutationUnavailableError } from '../../src/adapters/types.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';
import { removeDir } from '../helpers/removeDir.js';

const root = path.resolve(__dirname, '../fixtures/l3-app');

/** A throwaway copy of the l3-app fixture: runStryker writes configs and sandboxes into its root. */
function l3Copy(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-l3-'));
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests']) {
    cpSync(path.join(root, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}

describe('runStryker', () => {
  it('kills mutants with the evidence test and never runs other tests', { timeout: 300_000 }, async () => {
    const dir = l3Copy();
    try {
      const mutants = await runStryker(dir, {
        mutate: ['src/refund.ts'],
        testFiles: ['tests/lemmata/money/R-money-001.test.ts'],
      });
      expect(mutants.some((x) => x.status === 'Killed' && x.killedBy.some((n) => n.includes('[R-money-001]')))).toBe(true);
      expect(mutants.every((x) => x.coveredBy.every((n) => !n.includes('weak')))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the first run once, with its test and setup time and the mutant count', { timeout: 300_000 }, async () => {
    const dir = l3Copy();
    try {
      const seen: FirstRun[] = [];
      await runStryker(dir, {
        mutate: ['src/refund.ts'],
        testFiles: ['tests/lemmata/money/R-money-001.test.ts'],
        onFirstRun: (r) => seen.push(r),
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.tests).toBeGreaterThanOrEqual(1);
      expect(seen[0]!.netMs).toBeGreaterThanOrEqual(0);
      expect(seen[0]!.overheadMs).toBeGreaterThanOrEqual(0);
      expect(seen[0]!.mutants).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('missing Stryker -> AdapterError naming the package', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toThrow(
        /@stryker-mutator\/core/,
      );
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toBeInstanceOf(AdapterError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseFirstRun', () => {
  const dry =
    '07:09:20 (25556) INFO DryRunExecutor Initial test run succeeded. Ran 21 tests in 16 seconds (net 8098.725100000003 ms, overhead 8816.274899999997 ms).';
  const inst = '07:09:04 (25556) INFO Instrumenter Instrumented 1 source file(s) with 56 mutant(s)';

  it('reads tests, net and overhead from the dry-run line and the mutant count from the instrument line', () => {
    const r = parseFirstRun(`${inst}\n07:09:05 (25556) INFO DryRunExecutor Starting initial test run.\n${dry}\n`);
    expect(r).not.toBeNull();
    expect(r!.mutants).toBe(56);
    expect(r!.tests).toBe(21);
    expect(r!.netMs).toBeCloseTo(8098.7251, 3);
    expect(r!.overheadMs).toBeCloseTo(8816.2749, 3);
  });

  it('reads lines that carry ANSI colour codes', () => {
    const r = parseFirstRun(`\u001b[32m${inst}\u001b[39m\n\u001b[32m07:09:20 (25556) INFO DryRunExecutor\u001b[39m ${dry.slice(dry.indexOf('Initial'))}`);
    expect(r).toMatchObject({ mutants: 56, tests: 21 });
  });

  it('mutants is null without an instrument line', () => {
    expect(parseFirstRun(dry)!.mutants).toBeNull();
  });

  it('null until the dry-run line is there', () => {
    expect(parseFirstRun(`${inst}\n07:09:05 (25556) INFO DryRunExecutor Starting initial test run.`)).toBeNull();
    expect(parseFirstRun(dry.slice(0, 120))).toBeNull();
  });

  it('a run with no time takes 0 and 0', () => {
    const r = parseFirstRun('INFO DryRunExecutor Initial test run succeeded. Ran 0 tests in 0 seconds (net 0 ms, overhead 0 ms).');
    expect(r).toMatchObject({ tests: 0, netMs: 0, overheadMs: 0 });
  });

  it('watchFirstRun: a line split across chunks is reported once, later repeats are ignored', () => {
    const seen: FirstRun[] = [];
    const feed = watchFirstRun((r) => seen.push(r)).stream();
    feed(`${inst}\n${dry.slice(0, 70)}`);
    expect(seen).toHaveLength(0);
    feed(`${dry.slice(70)}\n`);
    feed(`${dry}\n`);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ mutants: 56, tests: 21 });
  });

  it('watchFirstRun: a throwing callback never breaks the run (report only)', () => {
    const feed = watchFirstRun(() => {
      throw new Error('broken progress sink');
    }).stream();
    expect(() => feed(`${dry}\n`)).not.toThrow();
  });

  it('only Stryker\'s own log lines count: the same text printed by a test is ignored', () => {
    expect(parseFirstRun('Initial test run succeeded. Ran 1 tests in 1 seconds (net 1 ms, overhead 1 ms).')).toBeNull();
    expect(parseFirstRun(`console.log Instrumented 1 source file(s) with 9 mutant(s)\n${dry}`)!.mutants).toBeNull();
  });

  it('watchFirstRun: each stream keeps its own partial line, so stderr between two halves of a stdout line does not hide it', () => {
    const seen: FirstRun[] = [];
    const w = watchFirstRun((r) => seen.push(r));
    const out = w.stream();
    const err = w.stream();
    out(`${inst}\n${dry.slice(0, 70)}`);
    err('07:09:19 (25556) WARN Something unrelated\n');
    out(`${dry.slice(70)}\n`);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ mutants: 56, tests: 21 });
  });

  it('watchFirstRun: CRLF line ends (Windows) still parse', () => {
    const seen: FirstRun[] = [];
    watchFirstRun((r) => seen.push(r)).stream()(`${inst}\r\n${dry}\r\n`);
    expect(seen[0]).toMatchObject({ mutants: 56, tests: 21, netMs: expect.closeTo(8098.7251, 3) });
  });

  it('watchFirstRun: finds the line after many unrelated lines', () => {
    const seen: FirstRun[] = [];
    const feed = watchFirstRun((r) => seen.push(r)).stream();
    for (let i = 0; i < 20_000; i++) feed(`07:09:10 (25556) DEBUG Something line ${i}\n`);
    feed(`${dry}\n`);
    expect(seen).toHaveLength(1);
  });

  it('sums the mutants of several instrument lines', () => {
    expect(parseFirstRun(`${inst}\nINFO Instrumenter Instrumented 2 source file(s) with 4 mutant(s)\n${dry}`)!.mutants).toBe(60);
  });
});

describe('parseStrykerReport', () => {
  const mutant = { status: 'Killed', location: { start: { line: 1 } }, coveredBy: ['1'], killedBy: ['1'] };
  it('maps ids to names', () => {
    const r = parseStrykerReport(
      { files: { 'src/a.ts': { mutants: [mutant] } }, testFiles: { 't.ts': { tests: [{ id: '1', name: 'x [R-1]' }] } } },
      (f) => f,
    );
    expect(r[0]!.killedBy).toEqual(['x [R-1]']);
  });
  it('keeps column, mutator and replacement, which tell mutants on one line apart (a re-check matches on them)', () => {
    const m = {
      ...mutant,
      location: { start: { line: 4, column: 9 }, end: { line: 6, column: 2 } },
      mutatorName: 'ConditionalExpression',
      replacement: 'false',
    };
    const r = parseStrykerReport({ files: { 'src/a.ts': { mutants: [m] } }, testFiles: { 't.ts': { tests: [{ id: '1', name: 'x' }] } } }, (f) => f);
    expect(r[0]).toMatchObject({ line: 4, column: 9, endLine: 6, endColumn: 2, mutator: 'ConditionalExpression', replacement: 'false' });
  });
  it('rejects a report without testFiles', () => {
    expect(() => parseStrykerReport({ files: { 'src/a.ts': { mutants: [mutant] } } }, (f) => f)).toThrow(
      /per-test coverage/,
    );
  });
  it('rejects a report where no scored mutant has coveredBy', () => {
    const bare = { status: 'Survived', location: { start: { line: 1 } } };
    expect(() =>
      parseStrykerReport(
        { files: { 'src/a.ts': { mutants: [bare] } }, testFiles: { 't.ts': { tests: [{ id: '1', name: 'n' }] } } },
        (f) => f,
      ),
    ).toThrow(/per-test coverage/);
  });
});

describe('runStryker hardening', () => {
  it('kills a hung Stryker and throws MutationUnavailableError(timeout)', { timeout: 45_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-hang-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      for (const [pkg, extra] of [
        ['core', { bin: { stryker: 'bin.js' } }],
        ['vitest-runner', {}],
      ] as const) {
        const d = path.join(dir, 'node_modules', '@stryker-mutator', pkg);
        mkdirSync(d, { recursive: true });
        writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: pkg, version: '0.0.0', ...extra }));
      }
      writeFileSync(
        path.join(dir, 'node_modules/@stryker-mutator/core/bin.js'),
        'setInterval(() => {}, 1000);\n',
      );
      const err = await runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'], timeoutMs: 200 }).catch(
        (e: unknown) => e,
      );
      expect((err as Error).message).toMatch(/timed out/);
      // A run that cannot finish in time leaves the candidates below L3 instead of failing verify.
      expect(err).toBeInstanceOf(MutationUnavailableError);
      expect((err as MutationUnavailableError).reason).toBe('timeout');
    } finally {
      // The SIGKILLed child may still hold its cwd for a while on Windows.
      await removeDir(dir);
    }
  });

  it('a grandchild holding the pipes open cannot stall the timeout', { timeout: 45_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-tree-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      for (const [pkg, extra] of [
        ['core', { bin: { stryker: 'bin.js' } }],
        ['vitest-runner', {}],
      ] as const) {
        const d = path.join(dir, 'node_modules', '@stryker-mutator', pkg);
        mkdirSync(d, { recursive: true });
        writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: pkg, version: '0.0.0', ...extra }));
      }
      writeFileSync(
        path.join(dir, 'node_modules/@stryker-mutator/core/bin.js'),
        [
          "const { spawn } = require('node:child_process');",
          "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
          'setInterval(() => {}, 1000);',
          '',
        ].join(String.fromCharCode(10)),
      );
      const started = Date.now();
      await expect(
        runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'], timeoutMs: 200, killGraceMs: 500 }),
      ).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      // Under load the killed grandchild can hold its cwd for more than 5 s (EBUSY seen 2026-11-16).
      await removeDir(dir);
    }
  });

  it('a widened repo vitest config never runs other tests under Stryker', { timeout: 300_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-wide-'));
    try {
      for (const f of ['package.json', 'tsconfig.json', 'src', 'tests']) {
        cpSync(path.join(root, f), path.join(dir, f), { recursive: true });
      }
      writeFileSync(
        path.join(dir, 'vitest.config.ts'),
        "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['tests/**/*.test.ts'] } });\n",
      );
      symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
      const mutants = await runStryker(dir, {
        mutate: ['src/refund.ts'],
        testFiles: ['tests/lemmata/money/R-money-001.test.ts'],
      });
      expect(mutants.some((x) => x.coveredBy.length > 0)).toBe(true);
      expect(mutants.every((x) => x.coveredBy.every((n) => !n.includes('weak')))).toBe(true);
      expect(existsSync(path.join(dir, '.stryker-tmp'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads the repo vitest config (alias, globalSetup) while running only the evidence files', { timeout: 300_000 }, async () => {
    const dir = l3Copy();
    try {
      writeFileSync(
        path.join(dir, 'vitest.config.ts'),
        [
          "import { fileURLToPath } from 'node:url';",
          "import { defineConfig } from 'vitest/config';",
          'export default defineConfig({',
          "  resolve: { alias: { '@app': fileURLToPath(new URL('./src', import.meta.url)) } },",
          "  test: { include: ['tests/**/*.test.ts'], globalSetup: ['tests/global-setup.ts'] },",
          '});',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(dir, 'tests/global-setup.ts'),
        "export default function setup() { process.env.L3_GLOBAL_SETUP = 'ran'; }\n",
      );
      writeFileSync(
        path.join(dir, 'tests/lemmata/money/R-money-002.test.ts'),
        [
          "import { expect, it } from 'vitest';",
          "import { clampRefund } from '@app/refund';",
          "it('caps through the alias [R-money-002]', () => {",
          "  expect(process.env.L3_GLOBAL_SETUP).toBe('ran');",
          '  expect(clampRefund(100, 250)).toBe(100);',
          '  expect(clampRefund(100, 40)).toBe(40);',
          '  expect(clampRefund(100, -5)).toBe(0);',
          '});',
          '',
        ].join('\n'),
      );
      const mutants = await runStryker(dir, {
        mutate: ['src/refund.ts'],
        testFiles: ['tests/lemmata/money/R-money-002.test.ts'],
      });
      expect(mutants.some((x) => x.status === 'Killed' && x.killedBy.some((n) => n.includes('[R-money-002]')))).toBe(true);
      expect(mutants.every((x) => x.coveredBy.every((n) => !n.includes('weak') && !n.includes('[R-money-001]')))).toBe(true);
    } finally {
      await removeDir(dir);
    }
  });

  it('loads verify.vitestConfig when given', { timeout: 300_000 }, async () => {
    const dir = l3Copy();
    try {
      writeFileSync(
        path.join(dir, 'vitest.evidence.config.ts'),
        [
          "import { fileURLToPath } from 'node:url';",
          "import { defineConfig } from 'vitest/config';",
          "export default defineConfig({ resolve: { alias: { '@app': fileURLToPath(new URL('./src', import.meta.url)) } } });",
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(dir, 'tests/lemmata/money/R-money-002.test.ts'),
        [
          "import { expect, it } from 'vitest';",
          "import { clampRefund } from '@app/refund';",
          "it('caps through the alias [R-money-002]', () => {",
          '  expect(clampRefund(100, 250)).toBe(100);',
          '  expect(clampRefund(100, -5)).toBe(0);',
          '});',
          '',
        ].join('\n'),
      );
      const mutants = await runStryker(dir, {
        mutate: ['src/refund.ts'],
        testFiles: ['tests/lemmata/money/R-money-002.test.ts'],
        vitestConfig: 'vitest.evidence.config.ts',
      });
      expect(mutants.some((x) => x.status === 'Killed' && x.killedBy.some((n) => n.includes('[R-money-002]')))).toBe(true);
    } finally {
      await removeDir(dir);
    }
  });

  it('the generated vitest config loads the repo config with include narrowed to the evidence; dry run gets our time limit', { timeout: 15_000 }, async () => {
    // The stub Stryker copies the configs it was handed, then fails.
    const bin = [
      "const fs = require('node:fs');",
      'const conf = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));',
      "fs.writeFileSync('seen-stryker.json', JSON.stringify(conf));",
      "fs.writeFileSync('seen-vitest.mjs', fs.readFileSync(conf.vitest.configFile, 'utf8'));",
      'process.exit(3);',
      '',
    ].join('\n');
    const dir = stubRepo('lemmata-st-cfg-', bin);
    try {
      writeFileSync(path.join(dir, 'vitest.config.ts'), 'export default {};\n');
      await expect(
        runStryker(dir, { mutate: ['src/a.ts'], testFiles: ['tests/lemmata/a.test.ts'], timeoutMs: 20 * 60_000 }),
      ).rejects.toThrow(/exit 3/);
      const vitestSrc = readFileSync(path.join(dir, 'seen-vitest.mjs'), 'utf8');
      expect(vitestSrc).toContain('import base from "./vitest.config.ts";');
      expect(vitestSrc).toContain('include: ["tests/lemmata/a.test.ts"], update: false');
      // Stryker runs the config from a sandbox copy: no dir pinned to the original root.
      expect(vitestSrc).not.toMatch(/\bdir: /);
      const conf = JSON.parse(readFileSync(path.join(dir, 'seen-stryker.json'), 'utf8')) as Record<string, unknown>;
      expect(conf.dryRunTimeoutMinutes).toBe(20);
      expect(conf.mutate).toEqual(['src/a.ts']);
      // Every test that kills a mutant must be in killedBy, or a rule whose tests run after another rule's never gets
      // the kill (a real rule: 0/14 with bail, 10/14 without).
      expect(conf.disableBail).toBe(true);
      // Static mutants (module-level constants) force a full re-run each; they are noise for per-rule scoring.
      expect(conf.ignoreStatic).toBe(true);
      // Stryker's own defaults unless a caller (the Timeout re-check) asks otherwise.
      expect(conf).not.toHaveProperty('concurrency');
      expect(conf).not.toHaveProperty('timeoutFactor');
      // Agent worktrees are full copies of the repo that no test needs; Stryker would copy them into its sandbox for
      // every run (one real repo: 23,216 files under .claude/worktrees).
      expect(conf.ignorePatterns).toEqual(['/.claude/worktrees', '/.worktrees']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });

  it('a Timeout re-check: line ranges reach Stryker as given, with its worker count and per-mutant limit', { timeout: 15_000 }, async () => {
    const bin = [
      "const fs = require('node:fs');",
      "fs.writeFileSync('seen-stryker.json', fs.readFileSync(process.argv[3], 'utf8'));",
      'process.exit(3);',
      '',
    ].join('\n');
    const dir = stubRepo('lemmata-st-recheck-', bin);
    try {
      await expect(
        runStryker(dir, {
          mutate: ['src/a.ts:3-3', 'src/a.ts:7-7'],
          testFiles: ['tests/lemmata/a.test.ts'],
          concurrency: 1,
          timeoutFactor: 3,
          ignore: ['/data', '*.sqlite'],
        }),
      ).rejects.toThrow(/exit 3/);
      const conf = JSON.parse(readFileSync(path.join(dir, 'seen-stryker.json'), 'utf8')) as Record<string, unknown>;
      expect(conf.mutate).toEqual(['src/a.ts:3-3', 'src/a.ts:7-7']);
      expect(conf.concurrency).toBe(1);
      expect(conf.timeoutFactor).toBe(3);
      // verify.mutationIgnore entries come after the built-in ones.
      expect(conf.ignorePatterns).toEqual(['/.claude/worktrees', '/.worktrees', '/data', '*.sqlite']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });

  it('asks for the forks pool only when the installed vitest runner has the option (10.x)', () => {
    const v10 = stubRepo('lemmata-st-pool10-', '');
    const v9 = stubRepo('lemmata-st-pool9-', '');
    try {
      const schemaDir = path.join(v10, 'node_modules/@stryker-mutator/vitest-runner/dist/schema');
      mkdirSync(schemaDir, { recursive: true });
      writeFileSync(
        path.join(schemaDir, 'vitest-runner-options.json'),
        JSON.stringify({
          properties: { vitest: { properties: { pool: { enum: ['threads', 'forks', 'vmThreads', 'vmForks'], default: 'threads' } } } },
        }),
      );
      expect(strykerPoolOption(v10)).toEqual({ pool: 'forks' });
      expect(strykerPoolOption(v9)).toEqual({});
      // The real 9.6.1 runner of the l3-app fixture has no pool option.
      expect(strykerPoolOption(root)).toEqual({});
    } finally {
      rmSync(v10, { recursive: true, force: true });
      rmSync(v9, { recursive: true, force: true });
    }
  });

  it('a missing verify.vitestConfig is an AdapterError before Stryker starts', async () => {
    const dir = stubRepo('lemmata-st-nocfg-', "require('node:fs').writeFileSync('ran.txt', 'x');\n");
    try {
      await expect(
        runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'], vitestConfig: 'vitest.evidence.config.ts' }),
      ).rejects.toThrow(/verify.vitestConfig not found/);
      expect(existsSync(path.join(dir, 'ran.txt'))).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(['node_modules', 'package.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });

  it('a failed initial test run keeps the error block, not only the tail', { timeout: 15_000 }, async () => {
    const filler = Array.from({ length: 200 }, (_, i) => `DEBUG trailing noise line ${i}`).join('\\n');
    const bin = [
      "console.log('INFO starting');",
      "console.error('ERROR DryRunExecutor One or more tests failed in the initial test run:\\n    R-x caps\\n        ReferenceError: SECRET_CAUSE is not defined');",
      `console.log('${filler}');`,
      "console.error('Error: Something went wrong in the initial test run');",
      'process.exit(1);',
      '',
    ].join('\n');
    const dir = stubRepo('lemmata-st-err-', bin);
    try {
      const err = (await runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] }).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(AdapterError);
      expect(err.message).toMatch(/SECRET_CAUSE is not defined/);
      expect(err.message).toMatch(/Something went wrong in the initial test run/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });

  it('keeps a pre-existing .stryker-tmp', { timeout: 300_000 }, async () => {
    const dir = l3Copy();
    const keep = path.join(dir, '.stryker-tmp');
    mkdirSync(keep, { recursive: true });
    writeFileSync(path.join(keep, 'keep.txt'), 'x');
    try {
      await runStryker(dir, { mutate: ['src/refund.ts'], testFiles: ['tests/lemmata/money/R-money-001.test.ts'] });
      expect(existsSync(path.join(keep, 'keep.txt'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A repo with stub Stryker packages whose bin runs `binJs`, plus the given TypeScript version (if any). */
function stubRepo(prefix: string, binJs: string, tsVersion?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  writeFileSync(path.join(dir, 'package.json'), '{}');
  for (const [pkg, extra] of [
    ['@stryker-mutator/core', { bin: { stryker: 'bin.js' } }],
    ['@stryker-mutator/vitest-runner', {}],
    ...(tsVersion ? ([['typescript', { version: tsVersion }]] as const) : []),
  ] as const) {
    const d = path.join(dir, 'node_modules', pkg);
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: pkg, version: '0.0.0', ...extra }));
  }
  writeFileSync(path.join(dir, 'node_modules/@stryker-mutator/core/bin.js'), binJs);
  return dir;
}

describe('runStryker on vitest 5', () => {
  const marker = "require('node:fs').writeFileSync('ran.txt', ''); process.exit(2);\n";
  const install = (dir: string, vitest: string, runner: string): void => {
    for (const [pkg, version] of [['vitest', vitest], ['@stryker-mutator/vitest-runner', runner]] as const) {
      mkdirSync(path.join(dir, 'node_modules', pkg), { recursive: true });
      writeFileSync(path.join(dir, 'node_modules', pkg, 'package.json'), JSON.stringify({ name: pkg, version }));
    }
  };
  // A runner before 10.1 looks for tests by names vitest 5 no longer gives (live check 2026-12-25: 9.6.1 and vitest 5.0.5
  // ran no test in a describe, so every mutant survived).
  it.each([['5.0.5', '9.6.1'], ['5.1.2', '10.0.0'], ['6.0.0', '9.6.1']])('vitest %s with runner %s is refused before it runs, and says what to install', async (vitest, runner) => {
    const dir = stubRepo('lemmata-st-v5-', marker, '5.9.3');
    try {
      install(dir, vitest, runner);
      const e = (await runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] }).catch((x: unknown) => x)) as Error;
      expect(e).toBeInstanceOf(AdapterError);
      expect(e.message).toContain(`@stryker-mutator/vitest-runner ${runner} cannot find tests by name in vitest ${vitest.split('.')[0]}`);
      expect(e.message).toContain('@stryker-mutator/core@^10.1.1 @stryker-mutator/vitest-runner@^10.1.1');
      expect(existsSync(path.join(dir, 'ran.txt'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([['5.0.5', '10.1.1'], ['5.1.2', '10.2.0'], ['5.1.2', '11.0.0'], ['4.1.12', '9.6.1'], ['2.1.9', '10.0.0']])('vitest %s with runner %s runs', async (vitest, runner) => {
    const dir = stubRepo('lemmata-st-v5-', marker, '5.9.3');
    try {
      install(dir, vitest, runner);
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toThrow(/exit 2/);
      expect(existsSync(path.join(dir, 'ran.txt'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runStryker on TypeScript 7', () => {
  // The stub Stryker copies the config it was given into ran.txt, then exits 2.
  const marker = "const fs = require('node:fs'); fs.writeFileSync('ran.txt', fs.readFileSync(process.argv[3], 'utf8')); process.exit(2);\n";
  const ranConfig = (dir: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(dir, 'ran.txt'), 'utf8'));
  // Stryker (9.6 and 10.1) rewrites the repo's tsconfig into its sandbox with ts.parseConfigFileTextToJson, which TS 7
  // removed; pointing tsconfigFile at a file that does not exist skips that rewrite (live check 2026-12-15: TS 7.0.2).
  it('runs Stryker with the tsconfig rewrite skipped', { timeout: 15_000 }, async () => {
    const dir = stubRepo('lemmata-st-ts7-', marker, '7.0.1');
    try {
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toThrow(/exit 2/);
      const cfg = ranConfig(dir);
      expect(cfg.tsconfigFile).toBe('.lemmata-no-tsconfig.json');
      expect(existsSync(path.join(dir, '.lemmata-no-tsconfig.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });
  it('TypeScript 5 runs Stryker with its own tsconfig handling', { timeout: 15_000 }, async () => {
    const dir = stubRepo('lemmata-st-ts5-', marker, '5.9.3');
    try {
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toThrow(/exit 2/);
      expect(ranConfig(dir).tsconfigFile).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });
  it('typescriptMajor reads the version the repo resolves (undefined when absent)', () => {
    const with7 = stubRepo('lemmata-st-tsv-', '', '7.0.0-dev.1');
    const none = stubRepo('lemmata-st-tsn-', '');
    try {
      expect(typescriptMajor(with7)).toBe(7);
      expect(typescriptMajor(none)).toBeUndefined();
    } finally {
      rmSync(with7, { recursive: true, force: true });
      rmSync(none, { recursive: true, force: true });
    }
  });
});

type FakeChild = { pid: number | undefined; kill: ReturnType<typeof vi.fn>; stdout: null; stderr: null };
const fakeChild = (pid: number | undefined = 4242): FakeChild => ({ pid, kill: vi.fn(), stdout: null, stderr: null });
const pidlessChild = (): FakeChild => ({ ...fakeChild(), pid: undefined });

describe('killTree', () => {
  it('Windows: taskkill /T /F with a timeout, then child.kill(SIGKILL)', () => {
    const child = fakeChild();
    const spawnSync = vi.fn();
    const kill = vi.fn();
    killTree(child as never, { platform: 'win32', spawnSync: spawnSync as never, kill });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnSync.mock.calls[0]!;
    expect(cmd).toBe('taskkill');
    expect(args).toEqual(['/pid', '4242', '/T', '/F']);
    expect(opts).toMatchObject({ timeout: TASKKILL_TIMEOUT_MS });
    expect(TASKKILL_TIMEOUT_MS).toBeGreaterThan(0);
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('Windows: still kills the child when taskkill throws', () => {
    const child = fakeChild();
    const spawnSync = vi.fn(() => {
      throw new Error('ENOENT');
    });
    killTree(child as never, { platform: 'win32', spawnSync: spawnSync as never, kill: vi.fn() });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('Windows: still kills the child when taskkill times out', () => {
    const child = fakeChild();
    const spawnSync = vi.fn(() => ({ status: null, signal: 'SIGTERM', error: new Error('spawnSync taskkill ETIMEDOUT') }));
    killTree(child as never, { platform: 'win32', spawnSync: spawnSync as never, kill: vi.fn() });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('POSIX: kills the process group (negative pid), then the child', () => {
    const child = fakeChild();
    const spawnSync = vi.fn();
    const kill = vi.fn();
    killTree(child as never, { platform: 'linux', spawnSync: spawnSync as never, kill });
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('POSIX: a group already gone (ESRCH) still kills the child', () => {
    const child = fakeChild();
    const kill = vi.fn(() => {
      throw new Error('ESRCH');
    });
    killTree(child as never, { platform: 'darwin', spawnSync: vi.fn() as never, kill });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
  it('no pid (spawn failed): only child.kill', () => {
    const child = pidlessChild();
    const spawnSync = vi.fn();
    const kill = vi.fn();
    killTree(child as never, { platform: 'linux', spawnSync: spawnSync as never, kill });
    expect(spawnSync).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('removeStaleStrykerFiles', () => {
  const HOST = 'a1b2c3d4';
  const OLD = Date.now() - 10 * 60_000;
  const make = (dir: string, stamp: string, mtime = OLD): void => {
    const names = [`.stryker-tmp-lemmata-${stamp}`, `.lemmata-vitest-${stamp}.config.mjs`, `.lemmata-stryker-${stamp}.conf.json`];
    mkdirSync(path.join(dir, names[0]!, 'sandbox-1'), { recursive: true });
    writeFileSync(path.join(dir, names[1]!), '');
    writeFileSync(path.join(dir, names[2]!), '{}');
    for (const n of names) utimesSync(path.join(dir, n), mtime / 1000, mtime / 1000);
  };
  const sweep = (dir: string, alive: (pid: number) => boolean) => removeStaleStrykerFiles(dir, { alive, host: HOST });

  it("removes a dead run's sandbox and configs, keeps a live run's and anything else", () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-stale-'));
    try {
      const dead = `lemmata-stryker-${HOST}-4001-AbC123`;
      const live = `lemmata-stryker-${HOST}-4002-XyZ789`;
      make(dir, dead);
      make(dir, live);
      writeFileSync(path.join(dir, '.lemmata-vitest-lemmata-run-Q1w2e3.config.mjs'), ''); // a test run's wrapper: not ours
      writeFileSync(path.join(dir, 'keep.ts'), '');
      const removed = sweep(dir, (pid) => pid === 4002);
      expect(removed.sort()).toEqual([`.lemmata-stryker-${dead}.conf.json`, `.lemmata-vitest-${dead}.config.mjs`, `.stryker-tmp-lemmata-${dead}`]);
      expect(readdirSync(dir).sort()).toEqual(
        [`.lemmata-stryker-${live}.conf.json`, `.lemmata-vitest-${live}.config.mjs`, '.lemmata-vitest-lemmata-run-Q1w2e3.config.mjs', `.stryker-tmp-lemmata-${live}`, 'keep.ts'].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the files of a run on another host or OS (its pids are not ours to judge), however old', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-host-'));
    try {
      make(dir, 'lemmata-stryker-ffff0000-4001-AbC123');
      expect(sweep(dir, () => false)).toEqual([]);
      expect(readdirSync(dir)).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps files younger than a few minutes even when their pid looks dead', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-st-young-'));
    try {
      make(dir, `lemmata-stryker-${HOST}-4001-AbC123`, Date.now());
      expect(sweep(dir, () => false)).toEqual([]);
      expect(readdirSync(dir)).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a run's temp names carry this host's token and this process's pid", async () => {
    const marker = "require('node:fs').writeFileSync('ran.txt', process.argv[3]); process.exit(2);\n";
    const dir = stubRepo('lemmata-st-pid-', marker);
    try {
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toThrow(/exit 2/);
      expect(readFileSync(path.join(dir, 'ran.txt'), 'utf8')).toMatch(
        new RegExp(`^\\.lemmata-stryker-lemmata-stryker-${hostToken()}-${process.pid}-[^.]+\\.conf\\.json$`),
      );
      expect(hostToken()).toMatch(/^[0-9a-f]{8}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });
});

describe('forwardSignals', () => {
  const fakeProc = () => Object.assign(new EventEmitter(), { pid: 99, kill: vi.fn(), platform: 'linux' as NodeJS.Platform });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    it(`POSIX ${sig}: kills the tree, removes its handlers, re-raises the signal`, () => {
      const proc = fakeProc();
      const killTreeFn = vi.fn();
      const child = fakeChild();
      forwardSignals(child as never, { proc: proc as never, killTree: killTreeFn });
      expect(proc.listenerCount('SIGINT')).toBe(1);
      expect(proc.listenerCount('SIGTERM')).toBe(1);
      proc.emit(sig, sig);
      expect(killTreeFn).toHaveBeenCalledWith(child);
      expect(proc.listenerCount('SIGINT')).toBe(0);
      expect(proc.listenerCount('SIGTERM')).toBe(0);
      expect(proc.kill).toHaveBeenCalledWith(99, sig);
    });
  }
  it('POSIX: removes the run\'s leftovers after killing the tree and before re-raising, even when the kill throws', () => {
    const proc = fakeProc();
    const order: string[] = [];
    forwardSignals(fakeChild() as never, {
      proc: proc as never,
      killTree: () => {
        order.push('kill');
        throw new Error('kill failed');
      },
      cleanup: () => order.push('cleanup'),
    });
    proc.kill.mockImplementation(() => order.push('raise'));
    expect(() => proc.emit('SIGINT', 'SIGINT')).toThrow('kill failed');
    expect(order).toEqual(['kill', 'cleanup', 'raise']);
  });
  it('dispose removes the handlers without killing anything', () => {
    const proc = fakeProc();
    const killTreeFn = vi.fn();
    const dispose = forwardSignals(fakeChild() as never, { proc: proc as never, killTree: killTreeFn });
    dispose();
    expect(proc.listenerCount('SIGINT')).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    proc.emit('SIGINT', 'SIGINT');
    expect(killTreeFn).not.toHaveBeenCalled();
    expect(proc.kill).not.toHaveBeenCalled();
  });
  it('Windows: installs nothing (the child is not detached and shares the console)', () => {
    const proc = Object.assign(fakeProc(), { platform: 'win32' as NodeJS.Platform });
    const dispose = forwardSignals(fakeChild() as never, { proc: proc as never, killTree: vi.fn() });
    expect(proc.listenerCount('SIGINT')).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    dispose();
  });
  it('runStryker leaves no signal handlers behind on the real process', { timeout: 15_000 }, async () => {
    const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
    const dir = stubRepo('lemmata-st-sig-', 'process.exit(3);\n');
    try {
      await expect(runStryker(dir, { mutate: ['a.ts'], testFiles: ['a.test.ts'] })).rejects.toThrow(/exit 3/);
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });
});

describe('removeAllPatiently', () => {
  it('retries only what is left until it goes (a sandbox locked a moment after a kill)', async () => {
    let busy = 3;
    const calls: string[] = [];
    const rm = (p: string) => {
      calls.push(p);
      if (p === 'sandbox' && busy-- > 0) throw new Error('EBUSY');
    };
    expect(await removeAllPatiently(['sandbox', 'cfg'], { rm, pauseMs: 1 })).toEqual([]);
    expect(calls).toEqual(['sandbox', 'cfg', 'sandbox', 'sandbox', 'sandbox']);
  });
  it('gives up after its patience and returns what is left', async () => {
    let t = 0;
    const rm = (p: string) => {
      if (p === 'sandbox') throw new Error('EBUSY');
    };
    const left = await removeAllPatiently(['sandbox', 'cfg'], { rm, pauseMs: 1, patienceMs: 1000, now: () => (t += 400) });
    expect(left).toEqual(['sandbox']);
  });
});

describe('removeAll', () => {
  it('removes in order, each in its own try, with retries, and returns what is left', () => {
    const calls: [string, object][] = [];
    const rm = (p: string, o: object) => {
      calls.push([p, o]);
      if (p === 'b') throw new Error('EBUSY');
    };
    expect(removeAll(['sandbox', 'b', 'c'], rm)).toEqual(['b']);
    expect(calls.map(([p]) => p)).toEqual(['sandbox', 'b', 'c']);
    for (const [, o] of calls) expect(o).toMatchObject({ recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
});
