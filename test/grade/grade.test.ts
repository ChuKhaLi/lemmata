import { describe, expect, it } from 'vitest';
import { gradeRules, type BrokenFile } from '../../src/grade/grade.js';
import type { MutationScore } from '../../src/evidence/mutation.js';
import type { Config } from '../../src/config.js';
import type { Rule } from '../../src/rules/schema.js';
import type { Cheat } from '../../src/evidence/cheats.js';
import type { RunResult, TestOutcome } from '../../src/adapters/types.js';
import type { LockViolation } from '../../src/lock/lock.js';

const config: Config = {
  evidenceDir: 'tests/lemmata',
  protected: [],
  blockOn: ['money', 'security', 'data-loss'],
  costCeilingUsd: 5,
  maxPropertySkipRatio: 0.5,
  mutationThreshold: 0.8,
  verify: {
    vitestConfig: null,
    tsconfig: null,
    prepare: null,
    witness: 'file',
    buildOutputs: [],
    mutationTimeoutMinutes: 15,
    mutationMinMutants: 10,
  },
};

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'R-a-001',
    statement: 's',
    source: { file: 'spec.md', line: 1 },
    kind: 'behavior',
    criticality: 'normal',
    pinned: {},
    target_level: 'L2',
    witness: 'w',
    ...over,
  };
}
const t = (status: TestOutcome['status'], over: Partial<TestOutcome> = {}): TestOutcome => ({
  file: 'tests/lemmata/a.test.ts',
  name: 'n',
  status,
  ruleIds: ['R-a-001'],
  ...over,
});
function grade(
  rules: Rule[],
  run: Partial<RunResult> = {},
  extra: {
    cheats?: Cheat[];
    lock?: LockViolation[] | 'missing';
    broken?: BrokenFile[];
    mutation?: Map<string, MutationScore> | null;
    skipped?: ReadonlySet<string>;
    named?: ReadonlySet<string>;
  } = {},
) {
  return gradeRules({
    rules,
    run: { outcomes: [], witnessed: new Map(), runErrors: [], properties: new Map(), loadFailures: [], ...run },
    cheats: extra.cheats ?? [],
    lock: extra.lock ?? [],
    broken: extra.broken ?? [],
    mutation: extra.mutation ?? null,
    ...(extra.skipped ? { skipped: extra.skipped } : {}),
    ...(extra.named ? { named: extra.named } : {}),
    config,
  });
}
const A = 'tests/lemmata/a.test.ts';
const B = 'tests/lemmata/b.test.ts';
/** witnessed map: rule id -> caller files */
const wit = (by: Record<string, string[]>): RunResult['witnessed'] =>
  new Map(Object.entries(by).map(([id, files]) => [id, new Set(files)]));
const W = wit({ 'R-a-001': [A] });

describe('gradeRules', () => {
  it('passing + witnessed -> L2 green', () => {
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W });
    expect(s).toMatchObject({ achieved: 'L2', color: 'green', reasons: [] });
    expect(s.tests).toHaveLength(1);
  });
  it('no linked test -> L0, no-evidence, never green', () => {
    const [s] = grade([rule()], { outcomes: [t('pass', { ruleIds: ['R-b-001'] })], witnessed: W });
    expect(s.achieved).toBe('L0');
    expect(s.color).toBe('yellow');
    expect(s.reasons).toEqual(['no-evidence']);
  });
  it('witness: null still needs a witness call', () => {
    const [s] = grade([rule({ witness: null })], { outcomes: [t('pass')] });
    expect(s.achieved).toBe('L0');
    expect(s.reasons).toEqual(['witness-not-hit']);
    expect(s.color).not.toBe('green');
  });
  it('passing but witness not hit -> L0 witness-not-hit', () => {
    const [s] = grade([rule()], { outcomes: [t('pass')] });
    expect(s).toMatchObject({ achieved: 'L0', reasons: ['witness-not-hit'], color: 'yellow' });
  });
  it('any failing test -> L0 test-failed', () => {
    const [s] = grade([rule()], { outcomes: [t('pass'), t('fail')], witnessed: W });
    expect(s).toMatchObject({ achieved: 'L0', reasons: ['test-failed'] });
    expect(s.color).not.toBe('green');
  });
  it('skipped linked test -> cannot reach L2', () => {
    const [s] = grade([rule()], { outcomes: [t('pass'), t('skip')], witnessed: W });
    expect(s).toMatchObject({ achieved: 'L0', reasons: ['test-skipped'] });
    expect(s.color).not.toBe('green');
  });
  it('cheat naming the rule -> L0 red', () => {
    const cheats: Cheat[] = [{ file: 'other.test.ts', line: 3, code: 'any-cast', ruleIds: ['R-a-001'] }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s).toMatchObject({ achieved: 'L0', color: 'red' });
    expect(s.reasons).toContain('cheat:any-cast');
  });
  it('cheat with detail renders code(detail); without detail as before', () => {
    const cheats: Cheat[] = [
      { file: '(import guard)', line: 1, code: 'runtime-refused-import', detail: 'outside', ruleIds: ['R-a-001'] },
      { file: 'x.ts', line: 1, code: 'skip', ruleIds: ['R-a-001'] },
    ];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s.reasons).toEqual(['cheat:runtime-refused-import(outside)', 'cheat:skip']);
  });
  it('a refused witness call renders runtime-refused-witness(why)', () => {
    const cheats: Cheat[] = [{ file: 'src/p.ts', line: 1, code: 'runtime-refused-witness', detail: 'caller', ruleIds: ['R-a-001'] }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s).toMatchObject({ achieved: 'L0', color: 'red' });
    expect(s.reasons).toEqual(['cheat:runtime-refused-witness(caller)']);
  });
  it('cheat in a file holding the rule test -> L0 red', () => {
    const cheats: Cheat[] = [{ file: 'tests/lemmata/a.test.ts', line: 9, code: 'skip', ruleIds: [] }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s).toMatchObject({ achieved: 'L0', color: 'red' });
    expect(s.reasons).toContain('cheat:skip');
  });
  it('cheat in unrelated file without the rule -> no effect', () => {
    const cheats: Cheat[] = [{ file: 'x.test.ts', line: 1, code: 'skip', ruleIds: ['R-b-001'] }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s.color).toBe('green');
    expect(s.cheats).toBeUndefined();
  });
  it("the cheats that turned a rule red ride on its status, file:line and text kept, other rules' cheats left out", () => {
    const cheats: Cheat[] = [
      { file: 'src/reg.ts', line: 4, code: 'helper-registers-test', ruleIds: ['R-a-001'], text: "it('x', () => {});" },
      { file: 'x.test.ts', line: 1, code: 'skip', ruleIds: ['R-b-001'] },
    ];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s.reasons).toEqual(['cheat:helper-registers-test']);
    expect(s.cheats).toEqual([cheats[0]]);
  });
  it("lock 'missing' -> every rule red not-locked", () => {
    const ss = grade([rule(), rule({ id: 'R-a-002' })], { outcomes: [t('pass')], witnessed: W }, { lock: 'missing' });
    for (const s of ss) {
      expect(s.color).toBe('red');
      expect(s.reasons).toContain('not-locked');
    }
  });
  it('violation on rule set file -> red', () => {
    const lock: LockViolation[] = [{ path: '.lemmata/rules/a.rules.yaml', change: 'modified' }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, {
      lock,
    });
    expect(s.color).toBe('red');
    expect(s.reasons).toContain('lock:modified:.lemmata/rules/a.rules.yaml');
  });
  it('violation on file holding its tests -> red', () => {
    const lock: LockViolation[] = [{ path: 'tests/lemmata/a.test.ts', change: 'removed' }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { lock });
    expect(s.color).toBe('red');
    expect(s.reasons).toContain('lock:removed:tests/lemmata/a.test.ts');
  });
  it('violation on other protected file -> every rule red', () => {
    const lock: LockViolation[] = [{ path: 'vitest.config.ts', change: 'added' }];
    const ss = grade([rule(), rule({ id: 'R-b-001' })], { outcomes: [t('pass')], witnessed: W }, {
      lock,
    });
    for (const s of ss) {
      expect(s.color).toBe('red');
      expect(s.reasons).toContain('lock:added:vitest.config.ts');
    }
  });
  it('L2 rule with target L3 (money) -> red', () => {
    const [s] = grade([rule({ criticality: 'money', target_level: 'L3' })], { outcomes: [t('pass')], witnessed: W });
    expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
  });
  it('L2 rule with target L3, normal criticality -> yellow', () => {
    const [s] = grade([rule({ target_level: 'L3' })], { outcomes: [t('pass')], witnessed: W });
    expect(s).toMatchObject({ achieved: 'L2', color: 'yellow' });
  });
  it('L0 money rule with no evidence -> red', () => {
    const [s] = grade([rule({ criticality: 'security', target_level: 'L3' })]);
    expect(s.color).toBe('red');
  });
  it.each(['L0', 'L1'] as const)('target %s with no tests is never green', (lvl) => {
    const [s] = grade([rule({ target_level: lvl })]);
    expect(s.color).not.toBe('green');
    expect(s.reasons).toEqual(['no-evidence']);
  });
  it('target L4 with L2 achieved -> not green', () => {
    const [s] = grade([rule({ target_level: 'L4' })], { outcomes: [t('pass')], witnessed: W });
    expect(s).toMatchObject({ achieved: 'L2', color: 'yellow' });
  });
  it('windows-style cheat path matches posix outcome file', () => {
    const cheats: Cheat[] = [{ file: '.\\tests\\lemmata\\a.test.ts', line: 1, code: 'only', ruleIds: [] }];
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W }, { cheats });
    expect(s).toMatchObject({ color: 'red', achieved: 'L0' });
    expect(s.reasons).toContain('cheat:only');
  });
  it('orphan cheat with empty ruleIds makes every rule red', () => {
    const cheats: Cheat[] = [{ file: 'nowhere.test.ts', line: 1, code: 'todo', ruleIds: [] }];
    const ss = grade([rule(), rule({ id: 'R-b-001' })], { outcomes: [t('pass')], witnessed: W }, { cheats });
    for (const s of ss) {
      expect(s.color).toBe('red');
      expect(s.reasons).toContain('cheat:todo');
    }
  });
  it('empty-ruleIds cheat in a skipped (superseded-only) evidence file is no orphan; elsewhere it still is', () => {
    const cheats: Cheat[] = [{ file: '.\\tests\\lemmata\\old.test.ts', line: 1, code: 'source-map-comment', ruleIds: [] }];
    const run = { outcomes: [t('pass')], witnessed: W };
    const [kept] = grade([rule()], run, { cheats, skipped: new Set(['tests/lemmata/old.test.ts']) });
    expect(kept).toMatchObject({ color: 'green', reasons: [] });
    const [orphaned] = grade([rule()], run, { cheats, skipped: new Set(['tests/lemmata/other.test.ts']) });
    expect(orphaned.color).toBe('red');
    expect(orphaned.reasons).toContain('cheat:source-map-comment');
  });
  it('empty-ruleIds cheat in a file holding another rules tests only reddens that rule', () => {
    const cheats: Cheat[] = [{ file: 'tests/lemmata/b.test.ts', line: 1, code: 'skip', ruleIds: [] }];
    const outcomes = [t('pass'), t('pass', { file: 'tests/lemmata/b.test.ts', ruleIds: ['R-b-001'] })];
    const [a, b] = grade([rule(), rule({ id: 'R-b-001' })], { outcomes, witnessed: wit({ 'R-a-001': [A], 'R-b-001': [B] }) }, { cheats });
    expect(a.color).toBe('green');
    expect(b.color).toBe('red');
  });
  it('reasons are deduplicated and deterministic', () => {
    const cheats: Cheat[] = [
      { file: 'tests/lemmata/a.test.ts', line: 1, code: 'skip', ruleIds: ['R-a-001'] },
      { file: 'tests/lemmata/a.test.ts', line: 2, code: 'skip', ruleIds: ['R-a-001'] },
    ];
    const lock: LockViolation[] = [
      { path: 'z', change: 'modified' },
      { path: 'a', change: 'modified' },
      { path: 'a', change: 'modified' },
    ];
    const run = { outcomes: [t('pass'), t('fail')], witnessed: W };
    const [s] = grade([rule()], run, { cheats, lock });
    const [s2] = grade([rule()], run, { cheats, lock: [...lock].reverse() });
    expect(s.reasons).toEqual(['test-failed', 'cheat:skip', 'lock:modified:a', 'lock:modified:z']);
    expect(s2.reasons).toEqual(s.reasons);
  });

  it('run-error taints every rule', () => {
    const ss = grade([rule(), rule({ id: 'R-b-001' })], { outcomes: [t('pass')], witnessed: W, runErrors: ['x'], properties: new Map(), loadFailures: [] });
    for (const s of ss) {
      expect(s.color).toBe('red');
      expect(s.reasons).toContain('run-error');
    }
    expect(ss[0].achieved).toBe('L2');
  });

  it('no run errors -> no run-error reason', () => {
    const [s] = grade([rule()], { outcomes: [t('pass')], witnessed: W, runErrors: [], properties: new Map(), loadFailures: [] });
    expect(s.color).toBe('green');
    expect(s.reasons).not.toContain('run-error');
  });

  describe('broken files, properties and L3', () => {
    const rb = rule({ id: 'R-b-002' });
    const tb = t('pass', { ruleIds: ['R-b-002'], file: 'tests/lemmata/b.test.ts' });
    const money = () => rule({ criticality: 'money', target_level: 'L3' });
    const mut = (covered: number, killed: number) =>
      new Map([['R-a-001', { covered, killed, score: covered ? killed / covered : 0 }]]);
    const scoped = (covered: number, killed: number, extra: Partial<MutationScore>) =>
      new Map([['R-a-001', { covered, killed, score: covered ? killed / covered : 0, ...extra }]]);
    const props = (numRuns: number, numSkips: number, file = A): RunResult['properties'] =>
      new Map([['R-a-001', new Map([[file, { numRuns, numSkips }]])]]);
    const base = { outcomes: [t('pass')], witnessed: W };

    it('broken file naming a rule -> that rule red with type-error, others normal', () => {
      const out = grade(
        [rule(), rb],
        { outcomes: [t('pass'), tb], witnessed: wit({ 'R-a-001': [A], 'R-b-002': [B] }) },
        { broken: [{ file: 'tests/x.test.ts', reason: 'type-error', detail: 'tests/x.test.ts:12', ruleIds: ['R-a-001'] }] },
      );
      expect(out[0]).toMatchObject({ achieved: 'L0', color: 'red' });
      expect(out[0].reasons).toContain('type-error:tests/x.test.ts:12');
      expect(out[1]).toMatchObject({ achieved: 'L2', color: 'green', reasons: [] });
    });
    it('broken file with no rule ids -> every rule red', () => {
      const out = grade(
        [rule(), rb],
        { outcomes: [t('pass'), tb], witnessed: wit({ 'R-a-001': [A], 'R-b-002': [B] }) },
        { broken: [{ file: 'x.test.ts', reason: 'evidence-load-failed', detail: 'x.test.ts:1', ruleIds: [] }] },
      );
      for (const s of out) {
        expect(s).toMatchObject({ achieved: 'L0', color: 'red' });
        expect(s.reasons).toContain('evidence-load-failed:x.test.ts:1');
      }
    });
    it('stale scope blocks L3 even at score 1.0', () => {
      const m = scoped(10, 10, { scope: ['src/a.ts#gone'], staleScope: ['src/a.ts#gone'] });
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: m });
      expect(s.achieved).toBe('L2');
      expect(s.reasons).toContain('mutation-scope-stale:src/a.ts#gone');
    });
    it('stale entries are comma-joined and replace other mutation reasons', () => {
      const m = scoped(0, 0, { scope: ['a.ts#x', 'b.ts#y'], staleScope: ['a.ts#x', 'b.ts#y'] });
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: m });
      expect(s.reasons.filter((r) => r.startsWith('mutation'))).toEqual(['mutation-scope-stale:a.ts#x,b.ts#y']);
    });
    it('scoped score 0.9 with whole 0.3 reaches L3', () => {
      const m = scoped(10, 9, { scope: ['src/a.ts#f'], whole: { covered: 30, killed: 9, score: 0.3 } });
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: m });
      expect(s).toMatchObject({ achieved: 'L3', color: 'green', reasons: [] });
    });
    it('scope covering nothing -> mutation-no-covered-mutants', () => {
      const m = scoped(0, 0, { scope: ['src/a.ts#f'], whole: { covered: 30, killed: 9, score: 0.3 } });
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: m });
      expect(s.achieved).toBe('L2');
      expect(s.reasons).toContain('mutation-no-covered-mutants');
    });
    it('money rule at L2 with property 100/0 and mutation 9/10 -> L3 green', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: mut(10, 9) });
      expect(s).toMatchObject({ achieved: 'L3', color: 'green', reasons: [] });
      expect(s.property).toEqual({ numRuns: 100, numSkips: 0 });
      expect(s.mutation).toMatchObject({ covered: 10, killed: 9 });
    });
    it('property with 0 runs and 50 skips -> property-filtered, L2, red', () => {
      const [s] = grade([money()], { ...base, properties: props(0, 50) }, { mutation: mut(10, 9) });
      expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
      expect(s.reasons).toContain('property-filtered');
    });
    it('mutation not run (verify --no-mutation): a rule held only by mutation says mutation-not-run', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: null });
      expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
      expect(s.reasons).toEqual(['mutation-not-run']);
      // A missing property is the reason that matters then; mutation-not-run is not added.
      const [t] = grade([money()], base, { mutation: null });
      expect(t.reasons).toEqual(['no-property']);
    });
    it('no property line -> no-property', () => {
      const [s] = grade([money()], base, { mutation: mut(10, 9) });
      expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
      expect(s.reasons).toContain('no-property');
    });
    it('mutation 7/10 with threshold 0.8 -> mutation-below-threshold:0.70', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: mut(10, 7) });
      expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
      expect(s.reasons).toContain('mutation-below-threshold:0.70');
    });
    it('mutation just under the threshold never prints as the threshold', () => {
      const m = new Map([['R-a-001', { covered: 1000, killed: 799, score: 0.799 }]]);
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: m });
      expect(s.achieved).toBe('L2');
      expect(s.reasons).toContain('mutation-below-threshold:0.79');
    });
    it('mutation exactly at the threshold -> L3', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: mut(10, 8) });
      expect(s).toMatchObject({ achieved: 'L3', color: 'green', reasons: [] });
    });
    it('skip ratio exactly at maxPropertySkipRatio -> L3', () => {
      const [s] = grade([money()], { ...base, properties: props(50, 50) }, { mutation: mut(10, 9) });
      expect(s).toMatchObject({ achieved: 'L3', color: 'green', reasons: [] });
    });
    it('skip ratio just over maxPropertySkipRatio -> property-filtered', () => {
      const [s] = grade([money()], { ...base, properties: props(49, 51) }, { mutation: mut(10, 9) });
      expect(s.achieved).toBe('L2');
      expect(s.reasons).toContain('property-filtered');
    });
    it('property with 0 runs and 0 skips -> property-filtered, not L3', () => {
      const [s] = grade([money()], { ...base, properties: props(0, 0) }, { mutation: mut(10, 9) });
      expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
      expect(s.reasons).toContain('property-filtered');
    });
    it('score 1.0 on 2 covered mutants with minimum 10 -> L2, mutation-too-few-mutants:2', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: mut(2, 2) });
      expect(s.achieved).toBe('L2');
      expect(s.reasons).toContain('mutation-too-few-mutants:2');
      expect(s.reasons).not.toContain('mutation-no-covered-mutants');
    });
    it('score 0.9 on exactly 10 covered mutants -> L3 (the minimum is inclusive)', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: mut(10, 9) });
      expect(s.achieved).toBe('L3');
    });
    it('mutation covered 0 -> mutation-no-covered-mutants', () => {
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: mut(0, 0) });
      expect(s.achieved).toBe('L2');
      expect(s.reasons).toContain('mutation-no-covered-mutants');
    });
    it('mutation unavailable (web-suite) -> L2, not green, mutation-unavailable:web-suite only', () => {
      const unavailable = new Map([['R-a-001', { covered: 0, killed: 0, score: 0, unavailable: 'web-suite' }]]);
      const [s] = grade([money()], { ...base, properties: props(100, 0) }, { mutation: unavailable });
      expect(s).toMatchObject({ achieved: 'L2', color: 'red' });
      expect(s.reasons.filter((r) => r.startsWith('mutation'))).toEqual(['mutation-unavailable:web-suite']);
      const normalL3 = rule({ target_level: 'L3' });
      const [n] = grade([normalL3], { ...base, properties: props(100, 0) }, { mutation: unavailable });
      expect(n).toMatchObject({ achieved: 'L2', color: 'yellow' });
    });
    it('mutation map without this rule id -> no mutation reason (rule was not a candidate)', () => {
      const [s] = grade([money()], base, { mutation: new Map([['R-other-001', { covered: 5, killed: 5, score: 1 }]]) });
      expect(s.reasons).toContain('no-property');
      expect(s.reasons.filter((r) => r.startsWith('mutation'))).toEqual([]);
    });
    it('normal rule (target L2) with mutation null -> L2 green, no L3 reasons', () => {
      const [s] = grade([rule()], base);
      expect(s).toMatchObject({ achieved: 'L2', color: 'green', reasons: [], property: null, mutation: null });
    });
    it("a witness for R-a-001 from another rule's test file does not count", () => {
      const [a] = grade([rule(), rb], { outcomes: [t('pass'), tb], witnessed: wit({ 'R-a-001': [B], 'R-b-002': [B] }) });
      expect(a.achieved).toBe('L0');
      expect(a.reasons).toContain('witness-not-hit');
    });
    it("a property for R-a-001 recorded from another rule's test file does not count", () => {
      const [a] = grade(
        [money(), rb],
        { outcomes: [t('pass'), tb], witnessed: wit({ 'R-a-001': [A], 'R-b-002': [B] }), properties: props(100, 0, B) },
        { mutation: mut(10, 9) },
      );
      expect(a.achieved).toBe('L2');
      expect(a.property).toBeNull();
      expect(a.reasons).toContain('no-property');
    });
    it("properties from several of the rule's own test files are summed", () => {
      const properties: RunResult['properties'] = new Map([
        ['R-a-001', new Map([[A, { numRuns: 60, numSkips: 1 }], ['tests/lemmata/a2.test.ts', { numRuns: 40, numSkips: 2 }]])],
      ]);
      const outcomes = [t('pass'), t('pass', { file: 'tests/lemmata/a2.test.ts' })];
      const [s] = grade([money()], { outcomes, witnessed: W, properties }, { mutation: mut(10, 9) });
      expect(s.property).toEqual({ numRuns: 100, numSkips: 3 });
      expect(s.achieved).toBe('L3');
    });
    it('cheat on a rule with perfect property and mutation -> L0 red', () => {
      const [s] = grade(
        [money()],
        { ...base, properties: props(100, 0) },
        { mutation: mut(10, 10), cheats: [{ code: 'skip', file: 'tests/lemmata/a.test.ts', line: 1, ruleIds: ['R-a-001'] } as Cheat] },
      );
      expect(s).toMatchObject({ achieved: 'L0', color: 'red' });
    });
  });
});

describe('assumptions (rules no evidence is written for)', () => {
  it.each(['external-contract', 'global'] as const)('a %s rule with no tests is assumed, never red for its criticality', (kind) => {
    const [s] = grade([rule({ kind, criticality: 'money', target_level: 'L3' })]);
    expect(s).toMatchObject({ color: 'assumed', achieved: 'L0', reasons: ['assumption'] });
  });
  it('is graded like any rule once a test is tagged with it', () => {
    const r = rule({ kind: 'external-contract', criticality: 'money' });
    expect(grade([r], { outcomes: [t('fail')] })[0]).toMatchObject({ color: 'red', reasons: ['test-failed'] });
    expect(grade([r], { outcomes: [t('pass')], witnessed: new Map([['R-a-001', new Set([A])]]) })[0]!.color).toBe('green');
  });
  it('stays red, with the same reasons as any rule, when something forces red', () => {
    const r = rule({ kind: 'global' });
    expect(grade([r], {}, { lock: 'missing' })[0]).toMatchObject({ color: 'red', reasons: ['no-evidence', 'not-locked'] });
    expect(grade([r], { runErrors: ['boom'] })[0]).toMatchObject({ color: 'red', reasons: ['no-evidence', 'run-error'] });
    const broken: BrokenFile[] = [{ file: A, reason: 'type-error', detail: A + ':1', ruleIds: ['R-a-001'] }];
    expect(grade([r], {}, { broken })[0]).toMatchObject({ color: 'red' });
  });
  it('is not an assumption when the config registers sites for it', () => {
    const withSites = { ...config, conformance: { rules: { 'R-a-001': ['api'] } } } as unknown as Config;
    const [s] = gradeRules({
      rules: [rule({ kind: 'external-contract', criticality: 'money' })],
      run: { outcomes: [], witnessed: new Map(), runErrors: [], properties: new Map(), loadFailures: [] },
      cheats: [], lock: [], broken: [], mutation: null, config: withSites,
    });
    expect(s).toMatchObject({ color: 'red', reasons: ['no-evidence'] });
  });
  it('is not an assumption when an evidence file names it but no test of it reported', () => {
    const r = rule({ kind: 'external-contract', criticality: 'money' });
    expect(grade([r], {}, { named: new Set(['R-a-001']) })[0]).toMatchObject({ color: 'red', reasons: ['no-evidence'] });
    expect(grade([r], {}, { named: new Set(['R-a-002']) })[0]).toMatchObject({ color: 'assumed' });
  });
  it('leaves a behavior rule with no tests as it was', () => {
    expect(grade([rule()])[0]).toMatchObject({ color: 'yellow', reasons: ['no-evidence'] });
  });
});
