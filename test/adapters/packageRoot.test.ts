import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { packageAdapter, toPackagePath, toRepoPath } from '../../src/adapters/packageRoot.js';
import { MutationUnavailableError, type LanguageAdapter, type RunOpts, type RunResult, type TypeErrorEntry } from '../../src/adapters/types.js';

const ROOT = path.resolve('/repo');
const SUITE = 'shop/worker';

type Calls = { run?: { root: string; files: string[]; opts?: RunOpts }; tc?: { root: string; files: string[]; opts?: { overlayRoot?: string; tsconfig?: string | null } } };

function fake(result: RunResult, errors: TypeErrorEntry[] = []): { inner: LanguageAdapter; calls: Calls } {
  const calls: Calls = {};
  const inner: LanguageAdapter = {
    name: 'vitest',
    async runTests(root, files, opts) {
      calls.run = { root, files, opts };
      return result;
    },
    async runMutation() {
      throw new Error('inner runMutation must not be called');
    },
    async typecheck(root, files, opts) {
      calls.tc = { root, files, opts };
      return errors;
    },
  };
  return { inner, calls };
}

const empty = (): RunResult => ({ outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() });

describe('packageAdapter', () => {
  it('passes package-relative files, evidenceDir, vitestConfig and the repo root as guardRoot', async () => {
    const { inner, calls } = fake(empty());
    const a = packageAdapter(inner, SUITE);
    expect(a.name).toBe('vitest@shop/worker');
    await a.runTests(ROOT, ['shop/worker/test/a.test.ts'], {
      evidenceDir: 'shop/worker/test',
      vitestConfig: 'shop/worker/vitest.config.ts',
      buildOutputs: ['dist/**'],
      witness: 'meta',
      timeoutMs: 5,
    });
    expect(calls.run?.root).toBe(path.join(ROOT, SUITE));
    expect(calls.run?.files).toEqual(['test/a.test.ts']);
    expect(calls.run?.opts).toEqual({
      evidenceDir: 'test',
      vitestConfig: 'vitest.config.ts',
      buildOutputs: [],
      witness: 'meta',
      timeoutMs: 5,
      guardRoot: ROOT,
    });
    await a.runTests(ROOT, [], { vitestConfig: null });
    expect(calls.run?.opts?.vitestConfig).toBeNull();
    expect(calls.run?.opts?.evidenceDir).toBeUndefined();
    await a.runTests(ROOT, []);
    expect(calls.run?.opts).toEqual({ buildOutputs: [], guardRoot: ROOT });
  });

  it('maps every path field back', async () => {
    const r: RunResult = {
      outcomes: [{ file: 'test/a.test.ts', name: 'n', status: 'pass', ruleIds: ['R-1'] }],
      witnessed: new Map([['R-1', new Set(['test/a.test.ts', 'test/b.test.ts'])]]),
      runErrors: ['boom'],
      loadFailures: [{ file: 'test/c.test.ts', message: 'x' }],
      properties: new Map([['R-1', new Map([['test/a.test.ts', { numRuns: 3, numSkips: 1 }]])]]),
      guardRefusals: [
        { importer: 'src/a.ts', id: '../secret.ts', why: 'outside' },
        { importer: null, id: 'fs', why: 'scheme' },
      ],
      witnessRefusals: [
        { caller: 'src/b.ts', why: 'caller', file: 'test/a.test.ts' },
        { caller: null, why: 'tampered', file: 'test/b.test.ts' },
      ],
    };
    const { inner } = fake(r);
    const out = await packageAdapter(inner, SUITE).runTests(ROOT, ['shop/worker/test/a.test.ts']);
    expect(out.outcomes).toEqual([{ file: 'shop/worker/test/a.test.ts', name: 'n', status: 'pass', ruleIds: ['R-1'] }]);
    expect([...out.witnessed.get('R-1')!]).toEqual(['shop/worker/test/a.test.ts', 'shop/worker/test/b.test.ts']);
    expect(out.runErrors).toEqual(['boom']);
    expect(out.loadFailures).toEqual([{ file: 'shop/worker/test/c.test.ts', message: 'x' }]);
    expect([...out.properties.get('R-1')!.entries()]).toEqual([['shop/worker/test/a.test.ts', { numRuns: 3, numSkips: 1 }]]);
    expect(out.guardRefusals).toEqual([
      { importer: 'shop/worker/src/a.ts', id: '../secret.ts', why: 'outside' },
      { importer: null, id: 'fs', why: 'scheme' },
    ]);
    expect(out.witnessRefusals).toEqual([
      { caller: 'shop/worker/src/b.ts', why: 'caller', file: 'shop/worker/test/a.test.ts' },
      { caller: null, why: 'tampered', file: 'shop/worker/test/b.test.ts' },
    ]);
    // Absent optional fields stay absent.
    const bare = await packageAdapter(fake(empty()).inner, SUITE).runTests(ROOT, []);
    expect('guardRefusals' in bare).toBe(false);
    expect('witnessRefusals' in bare).toBe(false);
  });

  it('paths outside the package map to repo-relative', async () => {
    const abs = path.resolve('/elsewhere/x.ts');
    const r: RunResult = { ...empty(), guardRefusals: [{ importer: '../shared/x.ts', id: 'y', why: 'outside' }, { importer: abs, id: 'z', why: 'outside' }] };
    const out = await packageAdapter(fake(r).inner, SUITE).runTests(ROOT, []);
    expect(out.guardRefusals!.map((g) => g.importer)).toEqual(['shop/shared/x.ts', abs]);
    expect(toRepoPath(SUITE, '../shared/x.ts')).toBe('shop/shared/x.ts');
    expect(toRepoPath(SUITE, '/abs/x.ts')).toBe('/abs/x.ts');
    expect(toRepoPath(SUITE, 'C:/abs/x.ts')).toBe('C:/abs/x.ts');
    expect(toRepoPath(SUITE, './src/../test/a.ts')).toBe('shop/worker/test/a.ts');
  });

  it('typecheck maps tsconfig, overlayRoot and error files', async () => {
    const overlay = path.resolve('/overlay');
    const { inner, calls } = fake(empty(), [
      { file: 'src/a.ts', line: 3, message: 'm' },
      { file: '../shared/b.ts', line: 4, message: 'n' },
    ]);
    const out = await packageAdapter(inner, SUITE).typecheck(ROOT, ['shop/worker/src/a.ts'], { overlayRoot: overlay, tsconfig: 'shop/worker/tsconfig.json' });
    expect(calls.tc).toEqual({ root: path.join(ROOT, SUITE), files: ['src/a.ts'], opts: { overlayRoot: path.join(overlay, SUITE), tsconfig: 'tsconfig.json' } });
    expect(out).toEqual([
      { file: 'shop/worker/src/a.ts', line: 3, message: 'm' },
      { file: 'shop/shared/b.ts', line: 4, message: 'n' },
    ]);
    await packageAdapter(inner, SUITE).typecheck(ROOT, [], { tsconfig: null });
    expect(calls.tc?.opts).toEqual({ tsconfig: null });
    await packageAdapter(inner, SUITE).typecheck(ROOT, []);
    expect(calls.tc?.opts).toEqual({});
  });

  // win32 folds case: a config root spelled differently from the globbed evidence paths must not change the spelling
  // of results (verify matches them exactly against the evidence set).
  it.runIf(process.platform === 'win32')('results come back in the input files’ spelling when the config root differs in case', async () => {
    const r: RunResult = {
      ...empty(),
      outcomes: [{ file: 'test/a.test.ts', name: 'n', status: 'pass', ruleIds: ['R-1'] }],
      witnessed: new Map([['R-1', new Set(['test/a.test.ts', 'test/b.test.ts'])]]),
      loadFailures: [{ file: 'TEST/A.test.ts', message: 'x' }],
      guardRefusals: [{ importer: 'src/a.ts', id: 'y', why: 'outside' }],
    };
    const { inner, calls } = fake(r, [
      { file: 'test/a.test.ts', line: 1, message: 'm' },
      { file: 'src/x.ts', line: 2, message: 'n' },
      { file: '../shared/b.ts', line: 3, message: 'o' },
    ]);
    const a = packageAdapter(inner, 'Shop/Worker');
    const out = await a.runTests(ROOT, ['shop/worker/test/a.test.ts'], { evidenceDir: 'shop/worker/test' });
    expect(calls.run?.files).toEqual(['test/a.test.ts']);
    expect(out.outcomes.map((o) => o.file)).toEqual(['shop/worker/test/a.test.ts']);
    expect([...out.witnessed.get('R-1')!]).toEqual(['shop/worker/test/a.test.ts', 'shop/worker/test/b.test.ts']);
    expect(out.loadFailures.map((f) => f.file)).toEqual(['shop/worker/test/a.test.ts']);
    expect(out.guardRefusals!.map((g) => g.importer)).toEqual(['shop/worker/src/a.ts']);
    const errors = await a.typecheck(ROOT, ['shop/worker/test/a.test.ts'], { tsconfig: 'shop/worker/tsconfig.json' });
    expect(errors.map((e) => e.file)).toEqual(['shop/worker/test/a.test.ts', 'shop/worker/src/x.ts', 'shop/shared/b.ts']);
    // With no input path to take the spelling from, the config's own spelling stays.
    const bare = await packageAdapter(fake(r).inner, 'Shop/Worker').runTests(ROOT, []);
    expect(bare.outcomes.map((o) => o.file)).toEqual(['Shop/Worker/test/a.test.ts']);
  });

  it('runMutation is unavailable', async () => {
    const a = packageAdapter(fake(empty()).inner, SUITE);
    const p = a.runMutation(ROOT, { mutate: ['shop/worker/src/a.ts'], testFiles: [] });
    await expect(p).rejects.toBeInstanceOf(MutationUnavailableError);
    await expect(p).rejects.toMatchObject({ reason: 'package-suite', message: 'mutation testing is not available for a package-root suite' });
  });

  it('toPackagePath refuses a path outside the suite root', () => {
    expect(toPackagePath(SUITE, 'shop/worker/test/a.test.ts')).toBe('test/a.test.ts');
    expect(toPackagePath(SUITE, './shop/worker/src/../test/a.ts')).toBe('test/a.ts');
    expect(() => toPackagePath(SUITE, 'shop/other/a.ts')).toThrow(/shop\/other\/a\.ts/);
    expect(() => toPackagePath(SUITE, 'shop/workerx/a.ts')).toThrow();
    expect(() => toPackagePath(SUITE, 'shop/worker/../shared/a.ts')).toThrow();
    expect(() => toPackagePath(SUITE, 'shop/worker')).toThrow();
    expect(() => toPackagePath(SUITE, path.resolve('/x.ts'))).toThrow();
  });
});
