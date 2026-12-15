import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeStaleTrialFiles, ruleResults, trialRun } from '../../src/evidence/trial.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-trial-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('trialRun paths', () => {
  const runner = {
    typecheck: async () => [],
    runTests: async () => {
      throw new Error('must not run');
    },
  };
  for (const bad of ['../escape.test.ts', 'helpers/../../x.test.ts', '/abs.test.ts', 'C:/abs.test.ts', './a.test.ts', 'a//b.test.ts', 'a\..\b.test.ts']) {
    it(`refuses draft path ${JSON.stringify(bad)} before writing or running anything`, async () => {
      const r = await trialRun(root, 'tests/lemmata', 'demo', [{ path: bad, content: 'x' }], runner);
      expect(r).toEqual({ kind: 'error', message: expect.stringContaining('bad draft path') });
      expect(existsSync(join(root, 'tests'))).toBe(false);
      expect(existsSync(join(root, 'escape.test.ts'))).toBe(false);
    });
  }
});

describe('trialRun type-checks before running', () => {
  it('reports type errors in the drafts by draft path and still runs them', async () => {
    let typechecked: string[] = [];
    let ran: string[] = [];
    const runner = {
      typecheck: async (_root: string, files: string[]) => {
        typechecked = files;
        return [{ file: files[0]!, line: 3, message: "Module './helpers/media' has no exported member 'H'." }];
      },
      runTests: async (_root: string, files: string[]) => {
        ran = files;
        return {
          outcomes: [{ file: files[0]!, name: 'places it [R-demo-001]', status: 'pass' as const, ruleIds: ['R-demo-001'] }],
          witnessed: new Map(),
          runErrors: [],
          loadFailures: [],
          properties: new Map(),
        };
      },
    };
    const r = await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], runner);
    expect(typechecked).toHaveLength(1);
    expect(ran).toEqual(typechecked);
    expect(r).toMatchObject({
      kind: 'ran',
      passed: 1,
      total: 1,
      typeErrors: [{ file: 'R-demo-001.test.ts', line: 3, message: expect.stringContaining("no exported member 'H'") }],
    });
    expect(existsSync(join(root, 'tests'))).toBe(false);
  });
});

describe('trialRun placement and type-check errors', () => {
  const okRun = async (_root: string, files: string[]) => ({
    outcomes: files.map((f) => ({ file: f, name: 't [R-demo-001]', status: 'pass' as const, ruleIds: ['R-demo-001'] })),
    witnessed: new Map(),
    runErrors: [] as string[],
    loadFailures: [],
    properties: new Map(),
  });

  it('puts the drafts outside the evidence dir, at the same depth, so an interrupted trial never lands in it', async () => {
    let seen: string[] = [];
    let evidenceDirExisted = true;
    const runner = {
      typecheck: async (_root: string, files: string[]) => {
        seen = files;
        evidenceDirExisted = existsSync(join(root, 'tests', 'lemmata'));
        return [];
      },
      runTests: okRun,
    };
    const r = await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], runner);
    expect(r).toMatchObject({ kind: 'ran', passed: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.startsWith('tests/lemmata/')).toBe(false);
    // Same depth as tests/lemmata/demo/R-demo-001.test.ts, so ../../../ imports resolve the same.
    expect(seen[0]!.split('/')).toHaveLength(4);
    expect(seen[0]!.startsWith('tests/')).toBe(true);
    expect(evidenceDirExisted).toBe(false);
    expect(existsSync(join(root, 'tests'))).toBe(false);
  });

  it('a type-checker crash is recorded and the tests still run', async () => {
    let ran = false;
    const runner = {
      typecheck: async () => {
        throw new Error('tsc reported a non-file error');
      },
      runTests: async (root2: string, files: string[]) => {
        ran = true;
        return okRun(root2, files);
      },
    };
    const r = await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], runner);
    expect(ran).toBe(true);
    expect(r).toMatchObject({ kind: 'ran', passed: 1, runErrors: [expect.stringContaining('type-check could not run: tsc reported a non-file error')] });
  });
});

describe('trialRun per-batch results', () => {
  const mk = (outcomes: (files: string[]) => unknown[], loadFailures: (files: string[]) => unknown[] = () => [], seen?: { opts?: any }) => ({
    typecheck: async (_r: string, files: string[]) =>
      files.filter((f) => f.endsWith('R-demo-004.test.ts')).map((f) => ({ file: f, line: 2, message: 'Cannot find name X.' })),
    runTests: async (_r: string, files: string[], opts?: unknown) => {
      if (seen) seen.opts = opts;
      return {
        outcomes: outcomes(files),
        witnessed: new Map(),
        runErrors: [] as string[],
        loadFailures: loadFailures(files),
        properties: new Map(),
      } as any;
    },
  });
  const drafts = ['R-demo-001', 'R-demo-002', 'R-demo-003', 'R-demo-004', 'R-demo-005'].map((id) => ({ path: `${id}.test.ts`, content: 'x' }));

  it('passes the allowlist env and a 600000 ms timeout by default', async () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'secret-token';
    try {
      const seen: { opts?: any } = {};
      await trialRun(root, 'tests/lemmata', 'demo', drafts.slice(0, 1), mk(() => [], () => [], seen));
      expect(seen.opts.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(seen.opts.timeoutMs).toBe(600000);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });

  it('forwards verify options to runner.runTests and typecheck', async () => {
    const seen: { opts?: any } = {};
    let tc: unknown;
    const runner = mk(() => [], () => [], seen);
    const typecheck = runner.typecheck;
    runner.typecheck = (async (r: string, files: string[], o?: unknown) => {
      tc = o;
      return typecheck(r, files);
    }) as typeof runner.typecheck;
    const verify = { vitestConfig: 'vitest.api.config.mts', tsconfig: 'tsconfig.api.json', prepare: null, witness: 'meta' as const };
    await trialRun(root, 'tests/lemmata', 'demo', drafts.slice(0, 1), runner, { verify });
    expect(seen.opts).toMatchObject({ witness: 'meta', vitestConfig: 'vitest.api.config.mts' });
    expect(tc).toEqual({ tsconfig: 'tsconfig.api.json' });
  });

  it('ruleResults: green, red (assertion) with message, error (other throw), not-loaded, type-error', async () => {
    const runner = mk(
      (files) => {
        const f = (id: string) => files.find((x) => x.endsWith(`${id}.test.ts`))!;
        return [
          { file: f('R-demo-001'), name: 'ok [R-demo-001]', status: 'pass', ruleIds: ['R-demo-001'] },
          { file: f('R-demo-002'), name: 'bad total [R-demo-002]', status: 'fail', ruleIds: ['R-demo-002'], message: 'AssertionError: expected 3 to be 4', assertion: true },
          { file: f('R-demo-005'), name: 'crash [R-demo-005]', status: 'fail', ruleIds: ['R-demo-005'], message: 'TypeError: x is not a function', assertion: false },
          { file: f('R-demo-004'), name: 'typed [R-demo-004]', status: 'pass', ruleIds: ['R-demo-004'] },
        ];
      },
      (files) => [{ file: files.find((x) => x.endsWith('R-demo-003.test.ts'))!, message: 'Cannot find module ../x' }],
    );
    const r = await trialRun(root, 'tests/lemmata', 'demo', drafts, runner);
    expect(r?.kind).toBe('ran');
    const m = ruleResults(r as any, ['R-demo-001', 'R-demo-002', 'R-demo-003', 'R-demo-004', 'R-demo-005', 'R-demo-006']);
    expect(m.get('R-demo-001')).toMatchObject({ state: 'green' });
    expect(m.get('R-demo-002')!.state).toBe('red');
    expect(m.get('R-demo-002')!.failure).toContain('expected 3 to be 4');
    expect(m.get('R-demo-002')!.failure).toContain('bad total [R-demo-002]');
    expect(m.get('R-demo-003')!.state).toBe('not-loaded');
    expect(m.get('R-demo-003')!.failure).toContain('Cannot find module');
    expect(m.get('R-demo-004')!.state).toBe('type-error');
    expect(m.get('R-demo-004')!.failure).toContain('Cannot find name X.');
    expect(m.get('R-demo-005')!.state).toBe('error');
    expect(m.get('R-demo-005')!.failure).toContain('TypeError: x is not a function');
    expect(m.get('R-demo-006')!.state).toBe('not-loaded');
  });

  it('failing entries carry the message with the trial dir rewritten', async () => {
    const runner = mk((files) => [
      {
        file: files[0]!,
        name: 't [R-demo-001]',
        status: 'fail',
        ruleIds: ['R-demo-001'],
        message: `boom at ${files[0]}:3`,
      },
    ]);
    const r = await trialRun(root, 'tests/lemmata', 'demo', drafts.slice(0, 1), runner);
    const msg = (r as any).failing[0].message as string;
    expect(msg).toBe('boom at R-demo-001.test.ts:3');
    expect(msg).not.toContain('lemmata-trial-');
  });
});

describe('trialRun on an interrupt', () => {
  const fakeProc = () => Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
  const okResult = (files: string[]) => ({
    outcomes: files.map((f) => ({ file: f, name: 't [R-demo-001]', status: 'pass' as const, ruleIds: ['R-demo-001'] })),
    witnessed: new Map(),
    runErrors: [] as string[],
    loadFailures: [],
    properties: new Map(),
  });

  it('SIGINT mid-run removes the live trial dir, re-raises the signal and removes its handlers', async () => {
    const proc = fakeProc();
    let during: { existed: boolean; after: boolean } | undefined;
    const runner = {
      typecheck: async () => [],
      runTests: async (r: string, files: string[]) => {
        const f = join(r, files[0]!);
        const existed = existsSync(f);
        proc.emit('SIGINT');
        during = { existed, after: existsSync(join(r, 'tests')) };
        return okResult(files);
      },
    };
    await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], runner, { proc });
    expect(during).toEqual({ existed: true, after: false });
    expect(proc.kill).toHaveBeenCalledWith(4242, 'SIGINT');
    for (const e of ['SIGINT', 'SIGTERM', 'exit']) expect(proc.listenerCount(e)).toBe(0);
  });

  it('a normal run leaves no handlers behind', async () => {
    const proc = fakeProc();
    let installed = -1;
    const runner = {
      typecheck: async () => [],
      runTests: async (_r: string, files: string[]) => {
        installed = proc.listenerCount('SIGINT');
        return okResult(files);
      },
    };
    const before = process.listenerCount('SIGINT');
    await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], runner, { proc });
    expect(installed).toBe(1);
    for (const e of ['SIGINT', 'SIGTERM', 'exit']) expect(proc.listenerCount(e)).toBe(0);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});

describe('removeStaleTrialFiles', () => {
  it('removes trial dirs beside the evidence dir and wrapper configs in the root, nothing else', async () => {
    const stale = join(root, 'tests', 'lemmata-trial-0123456789ab', 'demo');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'R-demo-001.test.ts'), 'x');
    mkdirSync(join(root, 'tests', 'lemmata', 'demo'), { recursive: true });
    mkdirSync(join(root, 'tests', 'lemmata-trialnotes'), { recursive: true });
    writeFileSync(join(root, '.lemmata-vitest-lemmata-AbC123.config.mjs'), 'x');
    writeFileSync(join(root, '.lemmata-setup-lemmata-AbC123.mjs'), 'x');
    writeFileSync(join(root, '.lemmata-setup-notes.txt'), 'x');
    writeFileSync(join(root, '.lemmata-vitest-notes.txt'), 'x');
    const left = await removeStaleTrialFiles(root, ['tests/lemmata']);
    expect(left).toEqual([]);
    expect(readdirSync(join(root, 'tests')).sort()).toEqual(['lemmata', 'lemmata-trialnotes']);
    expect(readdirSync(root).sort()).toEqual(['.lemmata-setup-notes.txt', '.lemmata-vitest-notes.txt', 'tests']);
  });

  it("never removes a Stryker run's wrapper config (verify may be mutating in the same repo)", async () => {
    writeFileSync(join(root, '.lemmata-vitest-lemmata-stryker-a1b2c3d4-4001-AbC123.config.mjs'), 'x');
    expect(await removeStaleTrialFiles(root, ['tests/lemmata'])).toEqual([]);
    expect(existsSync(join(root, '.lemmata-vitest-lemmata-stryker-a1b2c3d4-4001-AbC123.config.mjs'))).toBe(true);
  });

  it('an evidence dir at the root level looks for trial dirs in the root', async () => {
    mkdirSync(join(root, 'lemmata-trial-abcdef'), { recursive: true });
    expect(await removeStaleTrialFiles(root, ['./lemmata/'])).toEqual([]);
    expect(existsSync(join(root, 'lemmata-trial-abcdef'))).toBe(false);
  });

  it('sweeps beside every evidence dir it is given (package suites too), each parent once', async () => {
    mkdirSync(join(root, 'tests', 'lemmata-trial-aaaaaa', 'demo'), { recursive: true });
    mkdirSync(join(root, 'packages', 'api', 'tests', 'lemmata-trial-bbbbbb', 'demo'), { recursive: true });
    const left = await removeStaleTrialFiles(root, ['tests/lemmata', 'packages/api/tests/lemmata', 'tests/lemmata-other']);
    expect(left).toEqual([]);
    expect(existsSync(join(root, 'tests', 'lemmata-trial-aaaaaa'))).toBe(false);
    expect(existsSync(join(root, 'packages', 'api', 'tests', 'lemmata-trial-bbbbbb'))).toBe(false);
  });
});

describe('trialRun cleanup failure', () => {
  const okRunner = {
    typecheck: async () => [],
    runTests: async (_r: string, files: string[]) => ({
      outcomes: files.map((f) => ({ file: f, name: 't [R-demo-001]', status: 'pass' as const, ruleIds: ['R-demo-001'] })),
      witnessed: new Map(),
      runErrors: [] as string[],
      loadFailures: [],
      properties: new Map(),
    }),
  };

  it('never throws: the result is kept and the leftover trial dir is named', async () => {
    const remove = async () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    };
    const r = await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], okRunner, { remove });
    expect(r).toMatchObject({ kind: 'ran', passed: 1, leftover: expect.stringMatching(/tests\/lemmata-trial-[0-9a-f]+.*EBUSY/) });
    rmSync(join(root, 'tests'), { recursive: true, force: true });
  });

  it('retries the removal', async () => {
    const seen: unknown[] = [];
    const remove = async (_p: string, o: unknown) => {
      seen.push(o);
    };
    await trialRun(root, 'tests/lemmata', 'demo', [{ path: 'R-demo-001.test.ts', content: 'x' }], okRunner, { remove });
    expect(seen[0]).toMatchObject({ recursive: true, force: true, maxRetries: expect.any(Number), retryDelay: expect.any(Number) });
    rmSync(join(root, 'tests'), { recursive: true, force: true });
  });
});

describe('trialRun import guard refusals', () => {
  const mkRunner = (guardRefusals: unknown, seen: { opts?: any } = {}) => ({
    typecheck: async () => [],
    runTests: async (_r: string, files: string[], opts?: unknown) => {
      seen.opts = opts;
      return {
        outcomes: [],
        witnessed: new Map(),
        runErrors: [] as string[],
        loadFailures: [],
        properties: new Map(),
        guardRefusals: typeof guardRefusals === 'function' ? guardRefusals(files) : guardRefusals,
      } as any;
    },
  });
  const drafts = [{ path: 'R-demo-001.test.ts', content: 'x' }];

  it('maps a refused draft importer to its path in the spec dir and anything else to null', async () => {
    const runner = mkRunner((files: string[]) => {
      const rel = files[0]!.slice(0, files[0]!.lastIndexOf('/'));
      return [
        { importer: `${rel}/R-demo-001.test.ts`, id: '/x/.env', why: 'secret-name' },
        { importer: `${rel}/helpers/h.ts`, id: '/x/a.json', why: 'extension' },
        { importer: 'src/other.ts', id: '/x/b', why: 'outside' },
        { importer: null, id: '/x/c', why: 'scheme' },
      ];
    });
    const r = await trialRun(root, 'tests/lemmata', 'demo', drafts, runner);
    expect(r).toMatchObject({
      kind: 'ran',
      refused: [
        { file: 'R-demo-001.test.ts', why: 'secret-name' },
        { file: 'helpers/h.ts', why: 'extension' },
        { file: null, why: 'outside' },
        { file: null, why: 'scheme' },
      ],
    });
  });

  it.runIf(process.platform === 'win32')('maps an importer whose trial dir differs only in case to its draft (win32)', async () => {
    const runner = mkRunner((files: string[]) => {
      const rel = files[0]!.slice(0, files[0]!.lastIndexOf('/'));
      return [{ importer: `${rel.toUpperCase()}/R-demo-001.test.ts`, id: '/x/.env', why: 'secret-name' }];
    });
    const r = await trialRun(root, 'tests/lemmata', 'demo', drafts, runner);
    expect(r).toMatchObject({ kind: 'ran', refused: [{ file: 'R-demo-001.test.ts', why: 'secret-name' }] });
  });

  it('maps witness refusals by caller like import refusals', async () => {
    const runner = {
      typecheck: async () => [],
      runTests: async (_r: string, files: string[]) => {
        const rel = files[0]!.slice(0, files[0]!.lastIndexOf('/'));
        return {
          outcomes: [],
          witnessed: new Map(),
          runErrors: [] as string[],
          loadFailures: [],
          properties: new Map(),
          witnessRefusals: [
            { caller: `${rel}/R-demo-001.test.ts`, why: 'caller', file: 'x' },
            { caller: 'src/prod.ts', why: 'tampered', file: 'x' },
            { caller: null, why: 'sink-replaced', file: 'x' },
          ],
        } as any;
      },
    };
    const r = await trialRun(root, 'tests/lemmata', 'demo', drafts, runner);
    expect(r).toMatchObject({
      kind: 'ran',
      refused: [
        { file: 'R-demo-001.test.ts', why: 'caller' },
        { file: null, why: 'tampered' },
        { file: null, why: 'sink-replaced' },
      ],
    });
  });

  it('has no refusals when the run reports none, and passes the evidence dir and build outputs', async () => {
    const seen: { opts?: any } = {};
    const verify = { vitestConfig: null, tsconfig: null, prepare: null, witness: 'file' as const, buildOutputs: ['dist/**'] };
    const r = await trialRun(root, 'tests/lemmata', 'demo', drafts, mkRunner(undefined, seen), { verify });
    expect(r).toMatchObject({ kind: 'ran', refused: [] });
    expect(seen.opts).toMatchObject({ evidenceDir: 'tests/lemmata', buildOutputs: ['dist/**'] });
  });
});
