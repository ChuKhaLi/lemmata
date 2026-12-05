import { describe, it, expect } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { listSuites, suiteOfPath, suiteOfRule, MAIN_SUITE } from '../src/suites.js';
import type { Rule } from '../src/rules/schema.js';

async function cfg(over: Partial<Config> = {}): Promise<Config> {
  const base = await loadConfig('/nonexistent-lemmata-root');
  return {
    ...base,
    verify: { ...base.verify, tsconfig: 'tsconfig.json' },
    suites: {
      web: { evidenceDir: 'test/web/lemmata', runner: 'angular', angular: { project: null, target: 'test' }, tsconfig: 'tsconfig.spec.json', description: 'Angular pages' },
    },
    ...over,
  };
}

const rule = (suite?: string): Rule => ({ id: 'R-a-001', statement: 's', source: { file: 'a.md', line: 1 }, kind: 'example', criticality: 'low', pinned: {}, target_level: 'L1', witness: null, ...(suite ? { suite } : {}) }) as Rule;

describe('listSuites', () => {
  it('main first, then configured suites', async () => {
    const list = listSuites(await cfg());
    expect(list.map((s) => s.name)).toEqual(['main', 'web']);
    expect(list[0]).toMatchObject({ name: MAIN_SUITE, evidenceDir: 'tests/lemmata', runner: 'vitest', tsconfig: 'tsconfig.json', witness: 'file', mutation: true, trial: true });
    expect(list[1]).toMatchObject({ name: 'web', evidenceDir: 'test/web/lemmata', runner: 'angular', tsconfig: 'tsconfig.spec.json', witness: 'meta', description: 'Angular pages', mutation: false, trial: false, angular: { project: null, target: 'test' } });
  });

  it('maps a vitest suite; angular suites get root null', async () => {
    const c = await cfg({
      suites: {
        worker: { evidenceDir: 'shop/worker/tests/lemmata', runner: 'vitest', root: 'shop/worker', vitestConfig: 'shop/worker/vitest.config.ts', tsconfig: 'shop/worker/tsconfig.json', prepare: 'pnpm build', description: '' },
      },
    });
    const w = listSuites(c)[1]!;
    expect(w).toMatchObject({ name: 'worker', runner: 'vitest', root: 'shop/worker', witness: 'meta', mutation: false, trial: false, prepare: 'pnpm build', vitestConfig: 'shop/worker/vitest.config.ts', tsconfig: 'shop/worker/tsconfig.json' });
    expect('angular' in w).toBe(false);
    expect(listSuites(await cfg())[1]).toMatchObject({ root: null, prepare: null, vitestConfig: null });
  });

  it('main has no mutation when verify.witness is meta', async () => {
    const c = await cfg();
    c.verify.witness = 'meta';
    const main = listSuites(c)[0]!;
    expect(main.mutation).toBe(false);
    expect(main.witness).toBe('meta');
  });
});

describe('suiteOfPath', () => {
  it('maps a path to its suite', async () => {
    const c = await cfg();
    expect(suiteOfPath(c, 'test/web/lemmata/x/R-a-001.test.ts')?.name).toBe('web');
    expect(suiteOfPath(c, 'tests/lemmata/x/R-a-001.test.ts')?.name).toBe('main');
    expect(suiteOfPath(c, 'src/a.ts')).toBeNull();
    expect(suiteOfPath(c, 'tests/lemmata-other/a.ts')).toBeNull();
  });
});

describe('suiteOfPath vitest', () => {
  it.runIf(process.platform === 'win32')('folds case for vitest suites', async () => {
    const c = await cfg({
      suites: { worker: { evidenceDir: 'shop/worker/tests/lemmata', runner: 'vitest', root: 'shop/worker', vitestConfig: null, tsconfig: 'shop/worker/tsconfig.json', prepare: null, description: '' } },
    });
    expect(suiteOfPath(c, 'Shop/Worker/tests/lemmata/a.test.ts')?.name).toBe('worker');
  });
});

describe('suiteOfRule', () => {
  it('defaults to main, honors suite, throws for unknown', async () => {
    const c = await cfg();
    expect(suiteOfRule(c, rule()).name).toBe('main');
    expect(suiteOfRule(c, rule('web')).name).toBe('web');
    expect(() => suiteOfRule(c, rule('nope'))).toThrow(/nope/);
  });
});
