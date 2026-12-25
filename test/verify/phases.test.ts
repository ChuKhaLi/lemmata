import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AdapterError, MutationUnavailableError, StrykerRunError, type FirstRun, type LanguageAdapter, type Mutant, type RunResult } from '../../src/adapters/types.js';
import type { Config } from '../../src/config.js';
import type { RuleStatus } from '../../src/grade/grade.js';
import type { Rule } from '../../src/rules/schema.js';
import { openMutationCache, ruleCacheKey } from '../../src/evidence/mutationCache.js';
import { MAX_RECHECK_TIMEOUTS, mutationPhase, scopedCacheKey, setupShare } from '../../src/verify/phases.js';

const root = path.resolve(__dirname, '../fixtures/l3-app');
const config: Config = {
  evidenceDir: 'tests/lemmata',
  protected: [],
  blockOn: ['money'],
  costCeilingUsd: 5,
  maxPropertySkipRatio: 0.5,
  mutationThreshold: 0.8,
  verify: { vitestConfig: null, tsconfig: null, prepare: null, witness: 'file', buildOutputs: [], mutationTimeoutMinutes: 15, mutationMinMutants: 10, mutationTotalMinutes: null, mutationConcurrency: null, mutationIgnore: [] },
};
const rule = { id: 'R-money-001', target_level: 'L3', criticality: 'money' } as Rule;
const status = { rule, achieved: 'L2', color: 'red', reasons: [], tests: [], property: null, mutation: null } as RuleStatus;
const run: RunResult = {
  outcomes: [{ file: 'tests/lemmata/money/R-money-001.test.ts', name: 'n [R-money-001]', status: 'pass', ruleIds: ['R-money-001'] }],
  witnessed: new Map(),
  runErrors: [],
  loadFailures: [],
  properties: new Map(),
};
const adapter = (runMutation: LanguageAdapter['runMutation']): LanguageAdapter => ({
  name: 'fake',
  runTests: async () => run,
  typecheck: async () => [],
  runMutation,
});

describe('mutationPhase: what a proof is held against', () => {
  const at = (line: number): Mutant => ({ file: 'src/a.ts', line, column: 1, status: 'Killed', coveredBy: ['n [R-1]'], killedBy: ['n [R-1]'] }) as Mutant;
  const setup = (code: string): string => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'lemmata-ph-'));
    for (const [f, text] of Object.entries({ 'package.json': '{}', 'src/a.ts': code, 'tests/lemmata/a.test.ts': "import { a } from '../../src/a.js';\na(1);\n" })) {
      mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      writeFileSync(path.join(tmp, f), text);
    }
    return tmp;
  };
  const go = async (code: string) => {
    const r = { ...run, outcomes: [{ file: 'tests/lemmata/a.test.ts', name: 'n [R-1]', status: 'pass' as const, ruleIds: ['R-1'] }] };
    const s = { ...status, rule: { ...rule, id: 'R-1' } } as RuleStatus;
    return (await mutationPhase(setup(code), adapter(async () => [at(2)]), r, [s], config))!.get('R-1')!;
  };
  it('counts by function, and names files that switch mutants off', async () => {
    const body = 'export function a(n: number): number {\n return n + 1;\n}\n';
    expect(await go(body)).toMatchObject({ byFunction: { 'src/a.ts#a': { covered: 1, killed: 1 } }, files: ['src/a.ts'] });
    expect((await go(body)).disabled).toBeUndefined();
    for (const c of ['// Stryker disable all', '// Stryker disable next-line all: why', '/* Stryker disable EqualityOperator */', '//Stryker disable all']) expect((await go(`${c}\n${body}`)).disabled, c).toEqual(['src/a.ts']);
    expect((await go(`// We do not let Stryker disable this\n${body}`)).disabled).toBeUndefined();
  });
});

describe('mutationPhase', () => {
  it('mutation unavailable -> every candidate scored as unavailable with the reason', async () => {
    const scores = await mutationPhase(
      root,
      adapter(async () => {
        throw new MutationUnavailableError('web-suite', 'no mutation runner for ng test');
      }),
      run,
      [status],
      config,
    );
    expect(scores?.get('R-money-001')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'web-suite' });
  });
  it('a failed Stryker run (non-zero exit) costs only that rule: stryker-failed, the next rule still runs', async () => {
    let calls = 0;
    const two = { ...run, outcomes: [...run.outcomes, { file: 'tests/lemmata/money/R-money-001.test.ts', name: 'n [R-money-002]', status: 'pass' as const, ruleIds: ['R-money-002'] }] };
    const st2 = { ...status, rule: { id: 'R-money-002', target_level: 'L3', criticality: 'money' } } as RuleStatus;
    const scores = await mutationPhase(
      root,
      adapter(async () => {
        calls++;
        if (calls === 1) throw new StrykerRunError('stryker failed (exit 1): initial test run failed');
        return [];
      }),
      two,
      [status, st2],
      config,
    );
    expect(calls).toBe(2);
    expect(scores?.get('R-money-001')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'stryker-failed' });
    expect(scores?.get('R-money-002')?.unavailable).toBeUndefined();
  });
  it('runs the candidates in sorted rule id order, whatever order the statuses come in', async () => {
    let calls = 0;
    const two = { ...run, outcomes: [...run.outcomes, { file: 'tests/lemmata/money/R-money-001.test.ts', name: 'n [R-money-002]', status: 'pass' as const, ruleIds: ['R-money-002'] }] };
    const st2 = { ...status, rule: { id: 'R-money-002', target_level: 'L3', criticality: 'money' } } as RuleStatus;
    const scores = await mutationPhase(
      root,
      adapter(async () => {
        calls++;
        if (calls === 1) throw new StrykerRunError('stryker failed (exit 1): first run');
        return [];
      }),
      two,
      [st2, status],
      config,
    );
    // The first run is R-money-001's, although its status came second.
    expect(scores?.get('R-money-001')?.unavailable).toBe('stryker-failed');
    expect(scores?.get('R-money-002')?.unavailable).toBeUndefined();
  });
  it('any other adapter failure still propagates', async () => {
    await expect(
      mutationPhase(
        root,
        adapter(async () => {
          throw new AdapterError('stryker failed (exit 2)');
        }),
        run,
        [status],
        config,
      ),
    ).rejects.toThrow(/exit 2/);
  });
  it('hands verify.vitestConfig to the mutation runner (the config evidence runs load)', async () => {
    const seen: (string | null | undefined)[] = [];
    await mutationPhase(
      root,
      adapter(async (_root, o) => {
        seen.push(o.vitestConfig);
        return [];
      }),
      run,
      [status],
      { ...config, verify: { ...config.verify, vitestConfig: 'vitest.evidence.config.ts' } },
    );
    expect(seen).toEqual(['vitest.evidence.config.ts']);
  });

  describe('direct targets', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'phases-'));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      writeFileSync(path.join(tmp, f), text);
    };
    put('src/deep.ts', 'export const d = 1;\n');
    put('src/a.ts', "import { d } from './deep';\nexport const a = d;\n");
    put('src/b.ts', 'export const b = 2;\n');
    put('tests/lemmata/R-1.test.ts', "import { a } from '../../src/a';\nexport const x = a;\n");
    put('tests/lemmata/R-2.test.ts', "import { b } from '../../src/b';\nexport const x = b;\n");
    put('tests/lemmata/R-3.test.ts', "export const x = 1;\n");
    const st = (id: string) => ({ ...status, rule: { id, target_level: 'L3', criticality: 'money' } }) as RuleStatus;
    const outcome = (id: string) => ({ file: `tests/lemmata/${id}.test.ts`, name: `n [${id}]`, status: 'pass' as const, ruleIds: [id] });
    const runOf = (...ids: string[]): RunResult => ({ ...run, outcomes: ids.map(outcome) });
    const mutant = (file: string, status: Mutant['status'], ids: string[], killedBy: string[] = []): Mutant => ({
      file,
      line: 1,
      status,
      coveredBy: ids.map((i) => `n [${i}]`),
      killedBy: killedBy.map((i) => `n [${i}]`),
    });

    it('one runMutation per live rule, each with only its own direct targets and test files', async () => {
      const calls: { mutate: string[]; testFiles: string[] }[] = [];
      await mutationPhase(
        tmp,
        adapter(async (_r, o) => {
          calls.push({ mutate: o.mutate, testFiles: o.testFiles });
          return [];
        }),
        runOf('R-1', 'R-2'),
        [st('R-1'), st('R-2')],
        config,
      );
      // src/a.ts imports src/deep.ts: the direct target is a.ts only, not the transitive closure.
      expect(calls).toEqual([
        { mutate: ['src/a.ts'], testFiles: ['tests/lemmata/R-1.test.ts'] },
        { mutate: ['src/b.ts'], testFiles: ['tests/lemmata/R-2.test.ts'] },
      ]);
    });
    describe('Timeout re-check', () => {
      // A Timeout under many parallel workers is often a slow test, not a hang (a real repo: 123 of 199 were survivors).
      const at = (m: Mutant, line: number, column = 5, mutator = 'ConditionalExpression', replacement = 'false'): Mutant => ({
        ...m,
        line,
        column,
        mutator,
        replacement,
      });
      const recheckRun = (first: Mutant[], second: Mutant[] | Error) => {
        const calls: Parameters<LanguageAdapter['runMutation']>[1][] = [];
        const a = adapter(async (_r, o) => {
          calls.push(o);
          if (calls.length === 1) return first;
          if (second instanceof Error) throw second;
          return second;
        });
        return { a, calls };
      };
      const t1 = at(mutant('src/a.ts', 'Timeout', ['R-1']), 3);
      const t2 = at(mutant('src/a.ts', 'Timeout', ['R-1']), 7, 2, 'BooleanLiteral', 'true');
      const k = at(mutant('src/a.ts', 'Killed', ['R-1'], ['R-1']), 9);

      it("re-runs only the lines of the rule's own Timeouts, with one worker and a longer per-mutant limit", async () => {
        const { a, calls } = recheckRun([t1, t2, k], [{ ...t1 }, { ...t2 }]);
        await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual({
          mutate: ['src/a.ts:3-3', 'src/a.ts:7-7'],
          testFiles: ['tests/lemmata/R-1.test.ts'],
          vitestConfig: null,
          timeoutMs: 15 * 60_000,
          concurrency: 1,
          timeoutFactor: 3,
        });
      });

      it('a Timeout counts as killed only when it times out again; one that now survives or is killed counts as such', async () => {
        const { a } = recheckRun([t1, t2, k], [{ ...t1, status: 'Survived' }, { ...t2 }]);
        const scores = await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        // t1 survived the re-check, t2 timed out again, k was killed in the first run.
        expect(scores?.get('R-1')).toEqual({ covered: 3, killed: 2, score: 2 / 3, targets: 1, survivors: expect.any(Array), byFunction: expect.any(Object), files: expect.any(Array) });
        const sv = scores?.get('R-1')?.survivors ?? [];
        expect(sv).toHaveLength(1);
        expect(sv[0]).toMatchObject({ line: 3, why: 'survived' });
      });

      it('a re-check kill counts only when a test of the rule killed it', async () => {
        const { a } = recheckRun([t1], [{ ...t1, status: 'Killed', killedBy: ['n [R-1]'] }]);
        expect((await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config))?.get('R-1')?.killed).toBe(1);
      });

      it('a Timeout the re-check did not report again is not counted as killed', async () => {
        const { a } = recheckRun([t1, t2], [{ ...t2 }]);
        const scores = await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        expect(scores?.get('R-1')).toEqual({ covered: 2, killed: 1, score: 0.5, targets: 1, survivors: expect.any(Array), byFunction: expect.any(Object), files: expect.any(Array) });
        const sv = scores?.get('R-1')?.survivors ?? [];
        expect(sv).toHaveLength(1);
        expect(sv[0]).toMatchObject({ line: 3 });
      });

      describe('first-run split', () => {
        const splitRun = (r: FirstRun, first: Mutant[] = [k], second: Mutant[] = []) => {
          const calls: Parameters<LanguageAdapter['runMutation']>[1][] = [];
          const a = adapter(async (_r, o) => {
            calls.push(o);
            o.onFirstRun?.(r);
            return calls.length === 1 ? first : second;
          });
          return { a, calls };
        };
        const heavy: FirstRun = { mutants: 56, tests: 21, netMs: 8100, overheadMs: 8800 };

        it('prints the split with a hint when setup is at least half, before the score line', async () => {
          const lines: string[] = [];
          const { a } = splitRun(heavy);
          await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, { onProgress: (l) => lines.push(l), now: () => 0 });
          expect(lines[0]).toBe(
            'mutation 1/1 R-1: 56 mutants; first run: tests 8.1s, setup 8.8s (52% setup); each mutant pays the setup again; cheaper fixtures or fewer test files for this rule speed it up',
          );
          expect(lines[1]).toMatch(/^mutation 1\/1 R-1: 1\/1/);
        });

        it('no hint below half', async () => {
          const lines: string[] = [];
          const { a } = splitRun({ mutants: 9, tests: 3, netMs: 8800, overheadMs: 1000 });
          await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, { onProgress: (l) => lines.push(l), now: () => 0 });
          expect(lines[0]).toBe('mutation 1/1 R-1: 9 mutants; first run: tests 8.8s, setup 1.0s (10% setup)');
        });

        it('no mutant count when Stryker printed none', async () => {
          const lines: string[] = [];
          const { a } = splitRun({ ...heavy, mutants: null });
          await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, { onProgress: (l) => lines.push(l), now: () => 0 });
          expect(lines[0]).toMatch(/^mutation 1\/1 R-1: first run: tests 8\.1s, setup 8\.8s \(52% setup\)/);
        });

        it('the Timeout re-check run reports no split', async () => {
          const lines: string[] = [];
          const seen: string[] = [];
          const { a, calls } = splitRun(heavy, [t1, k], [{ ...t1 }]);
          await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, {
            onProgress: (l) => lines.push(l),
            onFirstRun: (id) => seen.push(id),
            now: () => 0,
          });
          expect(calls).toHaveLength(2);
          expect(calls[1]!.onFirstRun).toBeUndefined();
          expect(lines.filter((l) => l.includes('first run:'))).toHaveLength(1);
          expect(seen).toEqual(['R-1']);
        });

        it('passes the rule id and the split to onFirstRun', async () => {
          const seen: [string, FirstRun][] = [];
          const { a } = splitRun(heavy);
          await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, { onFirstRun: (id, r) => seen.push([id, r]) });
          expect(seen).toEqual([['R-1', heavy]]);
        });

        it('setupShare is 0 for a run with no time', () => {
          expect(setupShare({ mutants: 0, tests: 0, netMs: 0, overheadMs: 0 })).toBe(0);
          expect(setupShare(heavy)).toBeCloseTo(8800 / 16900);
        });
      });

      it('no re-check when no Timeout would count for the rule (none, or another test covers it too)', async () => {
        const shared = at(mutant('src/a.ts', 'Timeout', ['R-1', 'R-9']), 4);
        const outside = at(mutant('src/deep.ts', 'Timeout', ['R-1']), 2);
        const { a, calls } = recheckRun([k, shared, outside], []);
        await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        expect(calls).toHaveLength(1);
      });

      it('a re-check that hits the time limit makes the rule mutation-unavailable:timeout', async () => {
        const { a } = recheckRun([t1, k], new MutationUnavailableError('timeout', 'stryker timed out'));
        const scores = await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        expect(scores?.get('R-1')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'timeout' });
      });

      const many = (n: number): Mutant[] => Array.from({ length: n }, (_, i) => at(mutant('src/a.ts', 'Timeout', ['R-1']), i + 1));

      it('more counted Timeouts than the re-check can afford: no re-check, the rule is mutation-unavailable:too-many-timeouts', async () => {
        const lines: string[] = [];
        const { a, calls } = recheckRun(many(MAX_RECHECK_TIMEOUTS + 1), []);
        const scores = await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, { onProgress: (l) => lines.push(l) });
        expect(calls).toHaveLength(1);
        expect(scores?.get('R-1')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'too-many-timeouts' });
        expect(lines[0]).toMatch(/^mutation 1\/1 R-1: too-many-timeouts in \d+s$/);
      });

      it('exactly the limit is still re-checked', async () => {
        const { a, calls } = recheckRun(many(MAX_RECHECK_TIMEOUTS), []);
        await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        expect(calls).toHaveLength(2);
      });

      it('the limit counts Timeouts (decided by the user): one Timeout on a long block is still re-checked', async () => {
        // Its range brings back every mutant nested in the block, so the re-check may run out of time and end as timeout.
        const block = { ...at(mutant('src/a.ts', 'Timeout', ['R-1']), 1, 1, 'BlockStatement', '{}'), endLine: MAX_RECHECK_TIMEOUTS + 5 };
        const inside = Array.from({ length: MAX_RECHECK_TIMEOUTS }, (_, i) => at(mutant('src/a.ts', 'Killed', ['R-1'], ['R-1']), i + 2));
        const { a, calls } = recheckRun([block, ...inside], []);
        await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config);
        expect(calls).toHaveLength(2);
        expect(calls[1]!.mutate).toEqual([`src/a.ts:1-${MAX_RECHECK_TIMEOUTS + 5}`]);
      });

      it('too-many-timeouts only costs that rule: the next rule still runs', async () => {
        const two = runOf('R-1', 'R-2');
        let n = 0;
        const a = adapter(async () => (++n === 1 ? many(MAX_RECHECK_TIMEOUTS + 1) : [mutant('src/b.ts', 'Killed', ['R-2'], ['R-2'])]));
        const scores = await mutationPhase(tmp, a, two, [st('R-1'), st('R-2')], config);
        expect(scores?.get('R-2')).toEqual({ covered: 1, killed: 1, score: 1, targets: 1, survivors: [], byFunction: expect.any(Object), files: expect.any(Array) });
      });

      it('progress names how many Timeouts were re-checked and how many held', async () => {
        const lines: string[] = [];
        const { a } = recheckRun([t1, t2, k], [{ ...t1, status: 'Survived' }, { ...t2 }]);
        await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, null, { onProgress: (l) => lines.push(l) });
        // The re-check can take as long as the first run: say so before it starts.
        expect(lines).toHaveLength(2);
        expect(lines[0]).toBe('mutation 1/1 R-1: re-checking 2 Timeouts');
        expect(lines[1]).toMatch(/^mutation 1\/1 R-1: 2\/3 \(0\.67\) in \d+s \(2 Timeouts re-checked, 1 held\)$/);
      });
    });

    it('timeout on one rule leaves the next rule scored', async () => {
      let calls = 0;
      const scores = await mutationPhase(
        tmp,
        adapter(async () => {
          calls++;
          if (calls === 1) throw new MutationUnavailableError('timeout', 'stryker exceeded 15 min');
          return [mutant('src/b.ts', 'Killed', ['R-2'], ['R-2'])];
        }),
        runOf('R-1', 'R-2'),
        [st('R-1'), st('R-2')],
        config,
      );
      expect(calls).toBe(2);
      expect(scores?.get('R-1')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'timeout' });
      expect(scores?.get('R-2')).toEqual({ covered: 1, killed: 1, score: 1, targets: 1, survivors: [], byFunction: expect.any(Object), files: expect.any(Array) });
    });
    it('a repo-wide reason (web-suite) on the first run skips the rest without calling runMutation', async () => {
      let calls = 0;
      const scores = await mutationPhase(
        tmp,
        adapter(async () => {
          calls++;
          throw new MutationUnavailableError('web-suite', 'no');
        }),
        runOf('R-1', 'R-2'),
        [st('R-1'), st('R-2')],
        config,
      );
      expect(calls).toBe(1);
      expect(scores?.get('R-1')?.unavailable).toBe('web-suite');
      expect(scores?.get('R-2')?.unavailable).toBe('web-suite');
    });
    it('mutationTotalMinutes: once the cap is reached, later rules are budget and not started', async () => {
      let t = 0;
      let calls = 0;
      const scores = await mutationPhase(
        tmp,
        adapter(async () => {
          calls++;
          t += 61_000;
          return [mutant('src/a.ts', 'Killed', ['R-1'], ['R-1'])];
        }),
        runOf('R-1', 'R-2'),
        [st('R-1'), st('R-2')],
        { ...config, verify: { ...config.verify, mutationTotalMinutes: 1 } },
        null,
        { now: () => t },
      );
      expect(calls).toBe(1);
      expect(scores?.get('R-1')?.covered).toBe(1);
      expect(scores?.get('R-2')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'budget' });
    });
    it('progress: one line per live rule, none for cached rules', async () => {
      const lines: string[] = [];
      const cache = { get: (id: string) => (id === 'R-1' ? { covered: 1, killed: 1, survivors: [] } : null), set: () => {}, save: async () => {} };
      const run2 = async () => [mutant('src/b.ts', 'Killed', ['R-2'], ['R-2'])];
      await mutationPhase(tmp, adapter(run2), runOf('R-1', 'R-2'), [st('R-1'), st('R-2')], config, cache, {
        onProgress: (l) => lines.push(l),
        now: () => 0,
      });
      expect(lines).toEqual(['mutation 1/1 R-2: 1/1 (1.00) in 0s']);
      lines.length = 0;
      const timeout = async () => {
        throw new MutationUnavailableError('timeout', 'slow');
      };
      await mutationPhase(tmp, adapter(timeout), runOf('R-1'), [st('R-1')], config, null, { onProgress: (l) => lines.push(l), now: () => 0 });
      expect(lines).toEqual(['mutation 1/1 R-1: timeout in 0s']);
    });
    it.skipIf(process.platform !== 'win32')('win32: report file case differs from the target path and still counts', async () => {
      const scores = await mutationPhase(
        tmp,
        adapter(async () => [mutant('SRC/A.ts', 'Killed', ['R-1'], ['R-1'])]),
        runOf('R-1'),
        [st('R-1')],
        config,
      );
      expect(scores?.get('R-1')?.covered).toBe(1);
    });
    it('passes verify.mutationTimeoutMinutes * 60000 as timeoutMs', async () => {
      let seen: number | undefined;
      await mutationPhase(
        tmp,
        adapter(async (_r, o) => {
          seen = o.timeoutMs;
          return [];
        }),
        runOf('R-1'),
        [st('R-1')],
        { ...config, verify: { ...config.verify, mutationTimeoutMinutes: 7 } },
      );
      expect(seen).toBe(420_000);
    });

    it("verify.mutationConcurrency sets the first run's worker count; null leaves Stryker's own; the re-check keeps one", async () => {
      const seen: (number | undefined)[] = [];
      const timeout = { file: 'src/a.ts', line: 3, status: 'Timeout' as const, coveredBy: ['n [R-1]'], killedBy: [] };
      const a = adapter(async (_r, o) => {
        seen.push(o.concurrency);
        return seen.length === 1 ? [timeout] : [];
      });
      await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], { ...config, verify: { ...config.verify, mutationConcurrency: 2 } });
      expect(seen).toEqual([2, 1]);
      const opts: Parameters<LanguageAdapter['runMutation']>[1][] = [];
      await mutationPhase(
        tmp,
        adapter(async (_r, o) => {
          opts.push(o);
          return [];
        }),
        runOf('R-1'),
        [st('R-1')],
        config,
      );
      expect(opts[0]).not.toHaveProperty('concurrency');
    });

    it('verify.mutationIgnore reaches both the first run and the re-check; [] passes nothing', async () => {
      const seen: (string[] | undefined)[] = [];
      const timeout = { file: 'src/a.ts', line: 3, status: 'Timeout' as const, coveredBy: ['n [R-1]'], killedBy: [] };
      const a = adapter(async (_r, o) => {
        seen.push(o.ignore);
        return seen.length === 1 ? [timeout] : [];
      });
      await mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], { ...config, verify: { ...config.verify, mutationIgnore: ['/data'] } });
      expect(seen).toEqual([['/data'], ['/data']]);
      const opts: Parameters<LanguageAdapter['runMutation']>[1][] = [];
      await mutationPhase(
        tmp,
        adapter(async (_r, o) => {
          opts.push(o);
          return [];
        }),
        runOf('R-1'),
        [st('R-1')],
        config,
      );
      expect(opts[0]).not.toHaveProperty('ignore');
    });

    describe('scope', () => {
      put('src/s.ts', 'export function f(x: number) {\n  return x + 1;\n}\nexport function g(x: number) {\n  return x - 1;\n}\n');
      put('tests/lemmata/R-4.test.ts', "import { f } from '../../src/s';\nexport const x = f;\n");
      const at = (m: Mutant, line: number): Mutant => ({ ...m, line });
      const mutants = (): Mutant[] => [
        at(mutant('src/s.ts', 'Killed', ['R-4'], ['R-4']), 2),
        at(mutant('src/s.ts', 'Survived', ['R-4']), 2),
        at(mutant('src/s.ts', 'Killed', ['R-4'], ['R-4']), 5),
        at(mutant('src/s.ts', 'Killed', ['R-4'], ['R-4']), 5),
        at(mutant('src/s.ts', 'Killed', ['R-4'], ['R-4']), 5),
        at(mutant('src/s.ts', 'Survived', ['R-4']), 5),
      ];
      const cacheFile = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'phases-scope-')), 'c.json');
      const key = () => ruleCacheKey(tmp, ['tests/lemmata/R-4.test.ts'], config, ['src/s.ts'])!;

      it("a scoped rule's run mutates only its scope's lines, and its score counts only its functions", async () => {
        const lines: string[] = [];
        const seen: string[][] = [];
        const scores = await mutationPhase(
          tmp,
          adapter(async (_r, o) => {
            seen.push(o.mutate);
            return mutants();
          }),
          runOf('R-4'),
          [st('R-4')],
          config,
          null,
          { scopes: new Map([['R-4', ['src/s.ts#f']]]), onProgress: (l) => lines.push(l), now: () => 0 },
        );
        expect(seen).toEqual([['src/s.ts:1-3']]);
        const s = scores?.get('R-4');
        expect(s).toMatchObject({ covered: 2, killed: 1, score: 0.5, scope: ['src/s.ts#f'], staleScope: [], targets: 1 });
        // A narrowed run has no whole-target numbers.
        expect(s).not.toHaveProperty('whole');
        expect(s?.survivors?.map((r) => r.function)).toEqual(['f']);
        expect(s).not.toHaveProperty('counts');
        expect(lines).toEqual(['mutation 1/1 R-4: 1/2 (0.50) scoped in 0s']);
      });
      it('a scope whose entries all name nothing in the targets runs nothing: every entry is stale', async () => {
        let calls = 0;
        const scores = await mutationPhase(
          tmp,
          adapter(async () => {
            calls++;
            return mutants();
          }),
          runOf('R-4'),
          [st('R-4')],
          config,
          null,
          { scopes: new Map([['R-4', ['src/s.ts#gone']]]) },
        );
        expect(calls).toBe(0);
        expect(scores?.get('R-4')).toMatchObject({ covered: 0, killed: 0, score: 0, staleScope: ['src/s.ts#gone'] });
      });
      it('a scoped run is cached under its own key: a changed scope runs again, an unchanged one does not', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        const seen: string[][] = [];
        const a = adapter(async (_r, o) => {
          seen.push(o.mutate);
          return mutants();
        });
        await mutationPhase(tmp, a, runOf('R-4'), [st('R-4')], config, cache, { scopes: new Map([['R-4', ['src/s.ts#f']]]) });
        const again = await mutationPhase(tmp, a, runOf('R-4'), [st('R-4')], config, cache, { scopes: new Map([['R-4', ['src/s.ts#f']]]) });
        expect(again?.get('R-4')).toMatchObject({ covered: 2, killed: 1, cached: true });
        await mutationPhase(tmp, a, runOf('R-4'), [st('R-4')], config, cache, { scopes: new Map([['R-4', ['src/s.ts#g']]]) });
        expect(seen).toEqual([['src/s.ts:1-3'], ['src/s.ts:4-6']]);
        // One entry per rule: the latest run's, under its scoped key.
        expect(cache.get('R-4', scopedCacheKey(key(), ['src/s.ts:4-6']))).toMatchObject({ counts: { 'src/s.ts#g': { covered: 4, killed: 3 } } });
        expect(cache.get('R-4', scopedCacheKey(key(), ['src/s.ts:1-3']))).toBeNull();
        expect(cache.get('R-4', key())).toBeNull();
      });
      it('a scored whole-target run in the cache serves a scoped rule without a run (its counts hold the scope)', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        let calls = 0;
        const a = adapter(async () => {
          calls++;
          return mutants();
        });
        await mutationPhase(tmp, a, runOf('R-4'), [st('R-4')], config, cache);
        expect(cache.get('R-4', key())).toMatchObject({
          covered: 6,
          killed: 4,
          counts: { 'src/s.ts#f': { covered: 2, killed: 1 }, 'src/s.ts#g': { covered: 4, killed: 3 } },
        });
        const scoped = await mutationPhase(tmp, a, runOf('R-4'), [st('R-4')], config, cache, { scopes: new Map([['R-4', ['src/s.ts#g']]]) });
        expect(calls).toBe(1);
        expect(scoped?.get('R-4')).toMatchObject({ covered: 4, killed: 3, score: 0.75, whole: { covered: 6, killed: 4 }, scope: ['src/s.ts#g'], cached: true });
      });
      it('a whole-target timeout in the cache does not stop a scoped rule from running narrowed', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        cache.set('R-4', key(), { covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 });
        let calls = 0;
        const scores = await mutationPhase(
          tmp,
          adapter(async () => {
            calls++;
            return mutants();
          }),
          runOf('R-4'),
          [st('R-4')],
          config,
          cache,
          { scopes: new Map([['R-4', ['src/s.ts#f']]]) },
        );
        expect(calls).toBe(1);
        expect(scores?.get('R-4')).toMatchObject({ covered: 2, killed: 1 });
      });
      it('a scoped rule reaching no target: every entry is stale; unscoped keeps today\'s zero-target score', async () => {
        const scope = ['src/s.ts#f', 'src/a.ts#a'];
        const scores = await mutationPhase(tmp, adapter(async () => []), runOf('R-3'), [st('R-3')], config, null, {
          scopes: new Map([['R-3', scope]]),
        });
        expect(scores?.get('R-3')).toEqual({
          covered: 0,
          killed: 0,
          score: 0,
          targets: 0,
          whole: { covered: 0, killed: 0, score: 0 },
          scope,
          staleScope: scope,
          survivors: [],
          outOfScope: 0,
        });
        const unscoped = await mutationPhase(tmp, adapter(async () => []), runOf('R-3'), [st('R-3')], config);
        expect(unscoped?.get('R-3')).toEqual({ covered: 0, killed: 0, score: 0, targets: 0 });
      });
      it('unscoped rule unchanged', async () => {
        const scores = await mutationPhase(tmp, adapter(async () => mutants()), runOf('R-4'), [st('R-4')], config, null, {
          scopes: new Map([['R-9', ['src/s.ts#f']]]),
        });
        expect(scores?.get('R-4')).toEqual({ covered: 6, killed: 4, score: 4 / 6, targets: 1, survivors: expect.any(Array), byFunction: expect.any(Object), files: expect.any(Array) });
      });
    });

    describe('cache', () => {
      const cacheFile = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'phases-cache-')), 'c.json');
      const targetsFor: Record<string, string[]> = { 'R-1': ['src/a.ts'], 'R-2': ['src/b.ts'] };
      const keyOf = (id: string) => ruleCacheKey(tmp, [`tests/lemmata/${id}.test.ts`], config, targetsFor[id])!;
      it('all candidates cached: runMutation is not called and scores carry cached: true', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        cache.set('R-1', keyOf('R-1'), { covered: 12, killed: 11, survivors: [], counts: {} });
        cache.set('R-2', keyOf('R-2'), { covered: 10, killed: 5, survivors: [], counts: {} });
        let calls = 0;
        const scores = await mutationPhase(tmp, adapter(async () => { calls++; return []; }), runOf('R-1', 'R-2'), [st('R-1'), st('R-2')], config, cache);
        expect(calls).toBe(0);
        expect(scores?.get('R-1')).toEqual({ covered: 12, killed: 11, score: 11 / 12, targets: 1, cached: true, survivors: [], byFunction: expect.any(Object), files: expect.any(Array) });
        expect(scores?.get('R-2')).toEqual({ covered: 10, killed: 5, score: 0.5, targets: 1, cached: true, survivors: [], byFunction: expect.any(Object), files: expect.any(Array) });
      });
      it('a scored rule carries its survivors on the score and in the cache', async () => {
        const file = cacheFile();
        const cache = openMutationCache(tmp, file);
        const scores = await mutationPhase(
          tmp,
          adapter(async () => [mutant('src/a.ts', 'Survived', ['R-1']), mutant('src/a.ts', 'Killed', ['R-1'], ['R-1'])]),
          runOf('R-1'),
          [st('R-1')],
          config,
          cache,
        );
        const sv = scores?.get('R-1')?.survivors;
        expect(sv).toHaveLength(1);
        expect(sv![0]!.why).toBe('survived');
        expect(sv).toHaveLength(scores!.get('R-1')!.covered - scores!.get('R-1')!.killed);
        expect(cache.get('R-1', keyOf('R-1'))?.survivors).toEqual(sv);
      });
      it('a scored cache entry without a survivor list or counts is run again once', async () => {
        const file = cacheFile();
        const cache = openMutationCache(tmp, file);
        cache.set('R-1', keyOf('R-1'), { covered: 2, killed: 1 });
        let calls = 0;
        await mutationPhase(
          tmp,
          adapter(async () => {
            calls++;
            return [mutant('src/a.ts', 'Survived', ['R-1']), mutant('src/a.ts', 'Killed', ['R-1'], ['R-1'])];
          }),
          runOf('R-1'),
          [st('R-1')],
          config,
          cache,
        );
        expect(calls).toBe(1);
        expect(cache.get('R-1', keyOf('R-1'))?.survivors).toHaveLength(1);
      });
      it('a cached timeout without survivors is still served', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        cache.set('R-1', keyOf('R-1'), { covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 });
        let calls = 0;
        const scores = await mutationPhase(tmp, adapter(async () => { calls++; return []; }), runOf('R-1'), [st('R-1')], config, cache);
        expect(calls).toBe(0);
        expect(scores?.get('R-1')?.unavailable).toBe('timeout');
      });
      it('some cached: mutate and testFiles cover only the uncached rules; their scores are written to the cache', async () => {
        const file = cacheFile();
        const cache = openMutationCache(tmp, file);
        cache.set('R-1', keyOf('R-1'), { covered: 12, killed: 11, survivors: [], counts: {} });
        let seen: { mutate: string[]; testFiles: string[] } | null = null;
        const scores = await mutationPhase(
          tmp,
          adapter(async (_r, o) => {
            seen = { mutate: o.mutate, testFiles: o.testFiles };
            return [mutant('src/b.ts', 'Killed', ['R-2'], ['R-2'])];
          }),
          runOf('R-1', 'R-2'),
          [st('R-1'), st('R-2')],
          config,
          cache,
        );
        expect(seen).toEqual({ mutate: ['src/b.ts'], testFiles: ['tests/lemmata/R-2.test.ts'] });
        expect(scores?.get('R-1')?.cached).toBe(true);
        expect(scores?.get('R-2')).toEqual({ covered: 1, killed: 1, score: 1, targets: 1, survivors: [], byFunction: expect.any(Object), files: expect.any(Array) });
        expect(cache.get('R-2', keyOf('R-2'))).toEqual({ covered: 1, killed: 1, survivors: [], counts: expect.any(Object) });
        await cache.save();
        expect(openMutationCache(tmp, file).get('R-2', keyOf('R-2'))).toEqual({ covered: 1, killed: 1, survivors: [], counts: expect.any(Object) });
      });
      it('a rule reaching a module outside the repo is never served from or written to the cache', async () => {
        const outer = mkdtempSync(path.join(os.tmpdir(), 'phases-outer-'));
        const repo = path.join(outer, 'repo');
        mkdirSync(path.join(repo, 'tests/lemmata'), { recursive: true });
        writeFileSync(path.join(outer, 'ext.ts'), 'export const e = 1;\n');
        mkdirSync(path.join(repo, 'src'), { recursive: true });
        writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n');
        writeFileSync(path.join(repo, 'tests/lemmata/R-9.test.ts'), "import { a } from '../../src/a';\nimport { e } from '../../../ext';\nexport const x = a + e;\n");
        expect(ruleCacheKey(repo, ['tests/lemmata/R-9.test.ts'], config, ['src/a.ts'])).toBeNull();
        const file = cacheFile();
        const cache = openMutationCache(repo, file);
        let calls = 0;
        const runMut = async () => {
          calls++;
          return [{ file: 'src/a.ts', line: 1, status: 'Killed', coveredBy: ['n [R-9]'], killedBy: ['n [R-9]'] } as Mutant];
        };
        await mutationPhase(repo, adapter(runMut), runOf('R-9'), [st('R-9')], config, cache);
        const again = await mutationPhase(repo, adapter(runMut), runOf('R-9'), [st('R-9')], config, cache);
        expect(calls).toBe(2);
        expect(again?.get('R-9')?.cached).toBeUndefined();
        await cache.save();
        // Nothing was written: no entry exists and no cache file was created.
        expect(existsSync(file)).toBe(false);
        expect(openMutationCache(repo, file).get('R-9', 'anything')).toBeNull();
      });
      it('cache null (invert, no --cache, CI): runs Stryker for every candidate and writes nothing', async () => {
        const mutate: string[][] = [];
        await mutationPhase(tmp, adapter(async (_r, o) => { mutate.push(o.mutate); return []; }), runOf('R-1', 'R-2'), [st('R-1'), st('R-2')], config, null);
        expect(mutate).toEqual([['src/a.ts'], ['src/b.ts']]);
      });
      it('a timeout is served from cache only after two in a row; a longer limit runs it again', async () => {
        const file = cacheFile();
        let calls = 0;
        const slow = adapter(async () => {
          calls++;
          throw new MutationUnavailableError('timeout', 'slow');
        });
        const runOnce = (cfg = config) => mutationPhase(tmp, slow, runOf('R-1'), [st('R-1')], cfg, openMutationCache(tmp, file));
        await runOnce();
        // One timeout may be a busy machine: the next run tries again.
        const second = await runOnce();
        expect(calls).toBe(2);
        expect(second?.get('R-1')?.cached).toBeUndefined();
        const lines: string[] = [];
        const third = await mutationPhase(tmp, slow, runOf('R-1'), [st('R-1')], config, openMutationCache(tmp, file), {
          onProgress: (l) => lines.push(l),
        });
        expect(calls).toBe(2);
        expect(third?.get('R-1')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'timeout', cached: true });
        expect(lines).toEqual([]);
        // The key carries the limit: raising it is a miss, so the rule gets another chance.
        await runOnce({ ...config, verify: { ...config.verify, mutationTimeoutMinutes: 30 } });
        expect(calls).toBe(3);
      });
      it('acceptTimeouts: a cached timeout or too-many-timeouts with one strike is served without a run; the entry is left as it is', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        cache.set('R-1', keyOf('R-1'), { covered: 0, killed: 0, unavailable: 'timeout', strikes: 1 });
        cache.set('R-2', keyOf('R-2'), { covered: 0, killed: 0, unavailable: 'too-many-timeouts', strikes: 1 });
        let calls = 0;
        const lines: string[] = [];
        const scores = await mutationPhase(tmp, adapter(async () => { calls++; return []; }), runOf('R-1', 'R-2'), [st('R-1'), st('R-2')], config, cache, {
          acceptTimeouts: true,
          onProgress: (l) => lines.push(l),
        });
        expect(calls).toBe(0);
        expect(lines).toEqual([]);
        expect(scores?.get('R-1')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'timeout', cached: true });
        expect(scores?.get('R-2')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'too-many-timeouts', cached: true });
        // Still one strike: a later run without the flag tries the rule again.
        expect(cache.get('R-1', keyOf('R-1'))?.strikes).toBe(1);
      });
      it('without acceptTimeouts a cached timeout with one strike runs again', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        cache.set('R-1', keyOf('R-1'), { covered: 0, killed: 0, unavailable: 'timeout', strikes: 1 });
        let calls = 0;
        await mutationPhase(tmp, adapter(async () => { calls++; return []; }), runOf('R-1'), [st('R-1')], config, cache, { acceptTimeouts: false });
        expect(calls).toBe(1);
      });
      it('acceptTimeouts does not serve a timeout cached under another key (a longer limit still runs)', async () => {
        const cache = openMutationCache(tmp, cacheFile());
        cache.set('R-1', keyOf('R-1'), { covered: 0, killed: 0, unavailable: 'timeout', strikes: 1 });
        let calls = 0;
        const longer = { ...config, verify: { ...config.verify, mutationTimeoutMinutes: 30 } };
        await mutationPhase(tmp, adapter(async () => { calls++; return []; }), runOf('R-1'), [st('R-1')], longer, cache, { acceptTimeouts: true });
        expect(calls).toBe(1);
      });
      it('too-many-timeouts is cached like a timeout: served from the second in a row', async () => {
        const file = cacheFile();
        let calls = 0;
        const flood = adapter(async () => {
          calls++;
          return Array.from({ length: MAX_RECHECK_TIMEOUTS + 1 }, (_, i) => ({ ...mutant('src/a.ts', 'Timeout', ['R-1']), line: i + 1 }));
        });
        const runOnce = () => mutationPhase(tmp, flood, runOf('R-1'), [st('R-1')], config, openMutationCache(tmp, file));
        await runOnce();
        await runOnce();
        expect(calls).toBe(2);
        const third = await runOnce();
        expect(calls).toBe(2);
        expect(third?.get('R-1')).toEqual({ covered: 0, killed: 0, score: 0, unavailable: 'too-many-timeouts', cached: true });
      });
      it('"in a row" means the same reason: a timeout then too-many-timeouts is one strike of the new reason', async () => {
        const file = cacheFile();
        let calls = 0;
        const a = adapter(async () => {
          calls++;
          if (calls === 1) throw new MutationUnavailableError('timeout', 'slow');
          return Array.from({ length: MAX_RECHECK_TIMEOUTS + 1 }, (_, i) => ({ ...mutant('src/a.ts', 'Timeout', ['R-1']), line: i + 1 }));
        });
        const runOnce = () => mutationPhase(tmp, a, runOf('R-1'), [st('R-1')], config, openMutationCache(tmp, file));
        await runOnce();
        await runOnce();
        // Not served yet: the too-many-timeouts was the first of its kind.
        await runOnce();
        expect(calls).toBe(3);
      });
      it('a score between two timeouts resets the count', async () => {
        const file = cacheFile();
        let calls = 0;
        const outcomes = ['timeout', 'score', 'timeout', 'timeout'];
        const flaky = adapter(async () => {
          const o = outcomes[calls++];
          if (o === 'timeout') throw new MutationUnavailableError('timeout', 'slow');
          return [mutant('src/a.ts', 'Killed', ['R-1'], ['R-1'])];
        });
        const runOnce = () => mutationPhase(tmp, flaky, runOf('R-1'), [st('R-1')], config, openMutationCache(tmp, file));
        await runOnce(); // timeout (1)
        await runOnce(); // scored: the entry is the score now
        const third = await runOnce(); // served from cache (the score), no run
        expect(calls).toBe(2);
        expect(third?.get('R-1')?.cached).toBe(true);
        expect(third?.get('R-1')?.covered).toBe(1);
      });
      it('stryker-failed and budget are never cached', async () => {
        const file = cacheFile();
        const cache = openMutationCache(tmp, file);
        const failing = adapter(async () => {
          throw new StrykerRunError('stryker failed (exit 1)');
        });
        await mutationPhase(tmp, failing, runOf('R-1'), [st('R-1')], config, cache);
        let t = 0;
        await mutationPhase(
          tmp,
          adapter(async () => {
            t += 61_000;
            return [];
          }),
          runOf('R-1', 'R-2'),
          [st('R-1'), st('R-2')],
          { ...config, verify: { ...config.verify, mutationTotalMinutes: 1 } },
          cache,
          { now: () => t },
        );
        // R-1 ran (scored, cached); R-2 was skipped by the budget and must not be cached.
        expect(cache.get('R-2', keyOf('R-2'))).toBeNull();
        expect(openMutationCache(tmp, file).get('R-1', keyOf('R-1'))).toEqual({ covered: 0, killed: 0, survivors: [], counts: {} });
      });
      it('each scored rule is saved right after its run; a throwing save does not stop the loop', async () => {
        const order: string[] = [];
        const cache = {
          get: () => null,
          set: (id: string) => void order.push(`set ${id}`),
          save: async () => {
            order.push('save');
            throw new Error('disk full');
          },
        };
        const scores = await mutationPhase(
          tmp,
          adapter(async (_r, o) => {
            order.push(`run ${o.testFiles[0]}`);
            return [];
          }),
          runOf('R-1', 'R-2'),
          [st('R-1'), st('R-2')],
          config,
          cache,
        );
        expect(order).toEqual([
          'run tests/lemmata/R-1.test.ts', 'set R-1', 'save',
          'run tests/lemmata/R-2.test.ts', 'set R-2', 'save',
        ]);
        expect(scores?.get('R-2')?.covered).toBe(0);
      });
    });
  });
});
