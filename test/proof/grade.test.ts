import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { applyConformance } from '../../src/conformance/grade.js';
import { gradeRules, type GradeInput, type RuleStatus } from '../../src/grade/grade.js';
import type { ProofStatus } from '../../src/proof/verify.js';
import { reliesOn } from '../../src/report/relies.js';
import { renderMarkdown, renderSummary } from '../../src/report/render.js';
import type { Rule } from '../../src/rules/schema.js';

const config = { blockOn: ['money'], maxPropertySkipRatio: 0.5, mutationThreshold: 0.8, verify: { mutationMinMutants: 1 } } as unknown as Config;
const rule = (over: Partial<Rule> = {}): Rule => ({ id: 'R-a-001', statement: 'Pay at most what was paid', source: { file: 'spec.md', line: 1 }, kind: 'limit', criticality: 'money', pinned: {}, target_level: 'L4', witness: null, ...over });
const FN = { file: 'src/refund.ts', name: 'refund' };
const base = { fn: FN, range: ['paid: whole numbers 0 to 1,000,000', 'asked: whole numbers -1,000 to 1,000,000'], missingFields: [], missingNulls: [], example: null, followed: ['src/refund.ts#refund'], casts: [], twice: [] };
const proved: ProofStatus = { ...base, state: 'proved', proof: { result: 'proved', paths: 5, outcomes: ['value', 'reject:negative'], samples: [], failedCases: [] } };
const wrong: ProofStatus = {
  ...base, state: 'wrong', example: { id: 'proof-1', input: { paid: 0, asked: 0 }, expect: { value: 0 } },
  proof: { result: 'wrong', input: { paid: 0, asked: 0 }, code: { outcome: 'reject:negative' }, reference: { outcome: 'value', value: 0 }, failedCases: [] },
};
const unproved: ProofStatus = { ...base, state: 'unproved', why: 'src/refund.ts:3 uses .filter(...)', proof: null };
const unavailable: ProofStatus = { ...base, state: 'unavailable', why: 'install z3-solver to run proofs', proof: null };
const failedCase: ProofStatus = { ...base, state: 'wrong', proof: { ...proved.proof!, failedCases: [{ id: 'far', input: { paid: -5 }, got: { outcome: 'value', value: 1 }, expect: 'reject:negative' }] } };
const FILE = 'tests/a.test.ts';

function grade(r: Rule, l3: boolean | 'no mutation', proofs: Map<string, ProofStatus> | undefined, more: Partial<GradeInput> = {}): RuleStatus {
  return gradeRules({
    rules: [r], cheats: [], lock: [], config, broken: [], proofs,
    run: { outcomes: [{ file: FILE, name: 'n', status: 'pass', ruleIds: [r.id] }], witnessed: new Map([[r.id, new Set([FILE])]]), runErrors: [], loadFailures: [], properties: new Map([[r.id, new Map([[FILE, { numRuns: 100, numSkips: 0 }]])]]) },
    mutation: l3 === 'no mutation' ? null : new Map([[r.id, { covered: 10, killed: l3 ? 10 : 1, score: l3 ? 1 : 0.1 }]]) as GradeInput['mutation'],
    ...more,
  })[0]!;
}
const with_ = (p: ProofStatus | null): Map<string, ProofStatus> => new Map(p ? [['R-a-001', p]] : []);

describe('grading a proof', () => {
  it.each<[string, Partial<Rule>, boolean | 'no mutation', ProofStatus | null, string, string, string[]]>([
    ['proved', {}, true, proved, 'L4', 'green', []],
    ['proved below L3', {}, false, proved, 'L2', 'red', ['mutation-below-threshold:0.10']],
    ['proved without mutation', {}, 'no mutation', proved, 'L2', 'red', ['mutation-not-run']],
    ['wrong', {}, true, wrong, 'L3', 'red', ['proof-wrong:{"paid":0,"asked":0}']],
    ['a failing example', {}, true, failedCase, 'L3', 'red', ['proof-wrong:far']],
    ['unproved', {}, true, unproved, 'L3', 'red', ['proof-unproved:src/refund.ts:3 uses .filter(...)']],
    ['no link', {}, true, null, 'L3', 'red', ['proof-missing']],
    ['no Z3', {}, true, unavailable, 'L3', 'red', ['proof-unavailable:install z3-solver to run proofs']],
    ['L3 proved', { target_level: 'L3' }, true, proved, 'L4', 'green', []],
    ['L3 wrong', { target_level: 'L3' }, true, wrong, 'L3', 'red', ['proof-wrong:{"paid":0,"asked":0}']],
    ['L3 wrong, not blocking', { target_level: 'L3', criticality: 'normal' }, true, wrong, 'L3', 'yellow', ['proof-wrong:{"paid":0,"asked":0}']],
    ['L3 unproved', { target_level: 'L3' }, true, unproved, 'L3', 'green', []],
    ['L3 no Z3', { target_level: 'L3' }, true, unavailable, 'L3', 'green', []],
    ['L2 proved', { target_level: 'L2' }, 'no mutation', proved, 'L2', 'green', []],
    ['L2 wrong', { target_level: 'L2' }, 'no mutation', wrong, 'L2', 'red', ['proof-wrong:{"paid":0,"asked":0}']],
  ])('%s', (_name, over, l3, proof, achieved, color, reasons) => {
    expect(grade(rule(over), l3, with_(proof))).toMatchObject({ achieved, color, reasons });
  });
  const few = (covered: number, killed: number, more: object = {}): GradeInput['mutation'] =>
    new Map([['R-a-001', { covered, killed, score: covered ? killed / covered : 0, byFunction: { 'src/refund.ts#refund': { covered, killed } }, files: ['src/refund.ts'], ...more }]]) as GradeInput['mutation'];
  const TEN = { ...config, verify: { ...config.verify, mutationMinMutants: 10 } } as Config;
  it.each<[string, Partial<Rule>, number, number, ProofStatus | null, string, string, string[]]>([
    ['proved, all killed', {}, 5, 5, proved, 'L4', 'green', []],
    ['proved, the only one killed', {}, 1, 1, proved, 'L4', 'green', []],
    ['target L3, proved', { target_level: 'L3' }, 5, 5, proved, 'L4', 'green', []],
    ['proved, one survived though above the threshold', {}, 9, 8, proved, 'L2', 'red', ['mutation-too-few-mutants:9']],
    ['proved, none covered', {}, 0, 0, proved, 'L2', 'red', ['mutation-no-covered-mutants']],
    ['unproved', {}, 5, 5, unproved, 'L2', 'red', ['mutation-too-few-mutants:5', 'proof-unproved:src/refund.ts:3 uses .filter(...)']],
    ['no Z3', {}, 5, 5, unavailable, 'L2', 'red', ['mutation-too-few-mutants:5', 'proof-unavailable:install z3-solver to run proofs']],
    ['wrong', {}, 5, 5, wrong, 'L2', 'red', ['mutation-too-few-mutants:5', 'proof-wrong:{"paid":0,"asked":0}']],
    ['a failing example', {}, 5, 5, failedCase, 'L2', 'red', ['mutation-too-few-mutants:5', 'proof-wrong:far']],
    ['no link', { target_level: 'L3' }, 5, 5, null, 'L2', 'red', ['mutation-too-few-mutants:5']],
    ['proved, enough mutants, one survived', {}, 10, 9, proved, 'L4', 'green', []],
  ])('fewer mutants than the minimum: %s', (_name, over, covered, killed, proof, achieved, color, reasons) => {
    expect(grade(rule(over), true, with_(proof), { config: TEN, mutation: few(covered, killed) })).toMatchObject({ achieved, color, reasons });
  });
  const five = { covered: 5, killed: 5 };
  const NONE = (f: string): string => `no mutant inside ${f} counts: this rule's tests reach none, or it has none`;
  const HELPED = { followed: ['src/refund.ts#refund', 'src/fee.ts#fee'] };
  const TWO = ['src/fee.ts', 'src/refund.ts'];
  it.each<[string, object, Partial<ProofStatus>, string]>([
    ['the killed mutants are all in another function', { byFunction: { 'src/refund.ts#label': five } }, {}, NONE('refund')],
    ['the same name in another file', { byFunction: { 'src/other.ts#refund': five } }, {}, NONE('refund')],
    ['only an inner function of the same name was reached', { byFunction: { 'src/refund.ts#label/refund': five } }, {}, NONE('refund')],
    ['nothing is known of the functions', { byFunction: undefined }, {}, NONE('refund')],
    ['a mutant inside it survived where the scope does not count it', { byFunction: { 'src/refund.ts#label': five, 'src/refund.ts#refund': { covered: 3, killed: 1 } } }, {}, "2 mutants inside refund were not killed by this rule's tests"],
    ['a mutant in a function inside it survived', { byFunction: { 'src/refund.ts#refund': { covered: 4, killed: 4 }, 'src/refund.ts#refund/fee': { covered: 1, killed: 0 } } }, {}, "1 mutant inside refund was not killed by this rule's tests"],
    ['the scope leaves it out', { scope: ['src/refund.ts#label'] }, {}, "refund is outside the rule's scope"],
    ['mutants are switched off', { disabled: ['src/refund.ts'] }, {}, 'src/refund.ts switches mutants off with a Stryker disable comment'],
    ['code stands inside a type assertion', {}, { casts: ['src/refund.ts:2'] }, 'src/refund.ts:2 has code inside a type assertion, where no faults are planted'],
    ['a function it calls is in a file without mutants', {}, HELPED, "fee is in src/fee.ts, which gets no mutants for this rule: only files its tests import do"],
    ['a function it calls was not reached', { files: TWO }, HELPED, NONE('fee')],
    ['a mutant in a function it calls survived', { files: TWO, byFunction: { 'src/refund.ts#refund': five, 'src/fee.ts#fee': { covered: 2, killed: 1 } } }, HELPED, "1 mutant inside fee was not killed by this rule's tests"],
    ['the function has no name', {}, { fn: { file: 'src/refund.ts', name: 'default' }, followed: ['src/refund.ts#default'] }, 'the default export of src/refund.ts has no name, so its mutants cannot be told from others'],
    ['another function of the file has its name', {}, { twice: ['src/refund.ts#refund'] }, 'src/refund.ts has more than one refund, so their mutants cannot be told apart'],
  ])('fewer mutants: no waiver when %s, and the report says why', (_name, more, proof, why) => {
    const s = grade(rule(), true, with_({ ...proved, ...proof }), { config: TEN, mutation: few(5, 5, more) });
    expect(s).toMatchObject({ achieved: 'L2', color: 'red', reasons: ['mutation-too-few-mutants:5'] });
    const text = renderMarkdown({ spec: 'spec.md', specId: 'pay', rules: [rule()] }, [s]);
    expect(text).toContain(`The proof does not make up for having 5 mutants (the minimum is 10): ${why}`);
    expect(text).not.toContain('which the proof makes up for');
  });
  it.each<[string, object, Partial<ProofStatus>]>([
    ['a scope that holds it', { scope: ['src/refund.ts#refund'] }, {}],
    ['mutants in a function inside it', { byFunction: { 'src/refund.ts#refund/fee': five } }, {}],
    ['a function it calls, checked as well', { files: TWO, byFunction: { 'src/refund.ts#refund': { covered: 3, killed: 3 }, 'src/fee.ts#fee': { covered: 2, killed: 2 } } }, HELPED],
  ])('fewer mutants: %s is fine', (_name, more, proof) => {
    expect(grade(rule(), true, with_({ ...proved, ...proof }), { config: TEN, mutation: few(5, 5, more) })).toMatchObject({ achieved: 'L4', color: 'green' });
  });
  it('fewer mutants: a survivor is named as the reason', () => {
    const text = renderMarkdown({ spec: 'spec.md', specId: 'pay', rules: [rule()] }, [grade(rule(), true, with_(proved), { config: TEN, mutation: few(9, 8) })]);
    expect(text).toContain("The proof does not make up for having 9 mutants (the minimum is 10): 1 of them was not killed by this rule's tests");
  });
  it('fewer mutants: a proof makes up for nothing else', () => {
    const run = (properties: Map<string, never>) => ({ outcomes: [{ file: FILE, name: 'n', status: 'pass' as const, ruleIds: ['R-a-001'] }], witnessed: new Map([['R-a-001', new Set([FILE])]]), runErrors: [], loadFailures: [], properties });
    expect(grade(rule(), true, with_(proved), { config: TEN, mutation: few(5, 5), run: run(new Map()) })).toMatchObject({ achieved: 'L2', color: 'red', reasons: ['no-property'] });
    const stale = new Map([['R-a-001', { covered: 5, killed: 5, score: 1, staleScope: ['src/a.ts#f'] }]]) as unknown as GradeInput['mutation'];
    expect(grade(rule(), true, with_(proved), { config: TEN, mutation: stale })).toMatchObject({ achieved: 'L2', reasons: ['mutation-scope-stale:src/a.ts#f'] });
    const off = new Map([['R-a-001', { covered: 5, killed: 5, score: 1, unavailable: 'timeout' }]]) as unknown as GradeInput['mutation'];
    expect(grade(rule(), true, with_(proved), { config: TEN, mutation: off })).toMatchObject({ achieved: 'L2', reasons: ['mutation-unavailable:timeout'] });
  });
  it('fewer mutants: the report says what the proof makes up for, and only then', () => {
    const text = (covered: number): string => renderMarkdown({ spec: 'spec.md', specId: 'pay', rules: [rule()] }, [grade(rule(), true, with_(proved), { config: TEN, mutation: few(covered, covered) })]);
    expect(text(5)).toContain('5 mutants, all killed: fewer than 10, which the proof makes up for');
    expect(text(1)).toContain('1 mutant, killed: fewer than 10, which the proof makes up for');
    expect(text(10)).not.toContain('makes up for');
  });
  it('a broken lock stays red whatever is proved', () => {
    expect(grade(rule(), true, with_(proved), { lock: [{ path: 'x', change: 'modified' }] })).toMatchObject({ color: 'red', reasons: ['lock:modified:x'] });
  });
  it('without proofs (invert) nothing is said of them', () => {
    expect(grade(rule(), true, undefined)).toMatchObject({ achieved: 'L3', color: 'red', reasons: [] });
  });
  it('a linked rule is no assumption', () => {
    const none = { run: { outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() } };
    expect(grade(rule({ kind: 'global' }), true, with_(proved), none)).toMatchObject({ color: 'red', reasons: ['no-evidence'] });
    expect(grade(rule({ kind: 'global' }), true, with_(null), none)).toMatchObject({ color: 'assumed' });
  });
  it('a rule graded by its sites alone cannot reach L4, but a wrong answer counts', () => {
    const none = { run: { outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() } };
    const sites = { reasons: [], status: { sites: [], failures: [] } };
    expect(applyConformance(grade(rule(), true, with_(proved), none), sites, config)).toMatchObject({ color: 'red', reasons: ['target-unreachable:L4'] });
    expect(applyConformance(grade(rule(), true, with_(unproved), none), sites, config)).toMatchObject({ color: 'red', reasons: ['target-unreachable:L4'] });
    expect(applyConformance(grade(rule({ target_level: 'L3' }), true, with_(unproved), none), sites, config)).toMatchObject({ color: 'green', reasons: [] });
    expect(applyConformance(grade(rule({ target_level: 'L3' }), true, with_(wrong), none), sites, config)).toMatchObject({ color: 'red', reasons: ['proof-wrong:{"paid":0,"asked":0}'] });
  });
});

describe('reporting a proof', () => {
  const set = { spec: 'spec.md', specId: 'pay', rules: [rule()] };
  const report = (p: ProofStatus | null, over: Partial<Rule> = {}, l3: boolean | 'no mutation' = true): string => renderMarkdown(set, [grade(rule(over), l3, with_(p))]);
  it('proved: what, for which inputs, how far', () => {
    const text = report(proved);
    expect(text).toContain('| L4 / L4 |');
    expect(text).toContain([
      '### R-a-001 — Pay at most what was paid', '',
      'Proof: refund (src/refund.ts) = the reference, for every input with:', '',
      '- paid: whole numbers 0 to 1,000,000',
      '- asked: whole numbers -1,000 to 1,000,000', '',
      'Outcomes reached: value, reject:negative · 5 paths', '',
    ].join('\n'));
  });
  it('proved below L4 says so beside the level', () => {
    expect(report(proved, { target_level: 'L2' }, 'no mutation')).toContain('| L2 / L2 · proved |');
  });
  it('a field that may be missing is not covered', () => {
    expect(report({ ...proved, missingFields: ['note'] })).toContain('- a missing field is not covered: note');
  });
  it('a null of the examples that the range does not hold is said', () => {
    expect(report({ ...proved, missingNulls: ['prev', 'xs[].note'] })).toContain('- null is not covered: prev, xs[].note');
  });
  it('wrong: the input, both answers and the example to add', () => {
    expect(report(wrong)).toContain([
      'Proof: refund (src/refund.ts) differs from the reference', '',
      '- input {"paid":0,"asked":0} · code: reject:negative · reference: value 0 (confirmed by running the code)',
      '- check the expected outcome against the spec, then add to .lemmata/conformance/R-a-001.cases.json:', '',
      '```json', '{ "id": "proof-1", "input": {"paid":0,"asked":0}, "expect": {"value":0} }', '```', '',
    ].join('\n'));
  });
  it('an error the link does not name points at the link', () => {
    const thrown: ProofStatus = { ...wrong, proof: { ...wrong.proof!, code: { error: 'RefundRefused: too late' } } as never };
    const text = report(thrown);
    expect(text).toContain('- the code threw RefundRefused, which the link hands on: if that is the right answer here, name the error in .lemmata/conformance/R-a-001.link.ts');
    const crash: ProofStatus = { ...wrong, proof: { ...wrong.proof!, code: { error: 'TypeError: reads a field of null' } } as never };
    expect(report(crash)).not.toContain('which the link hands on');
  });
  it('a locked case the code fails', () => {
    expect(report(failedCase)).toContain('- far — {"paid":-5} — expected reject:negative — code: value 1');
  });
  it('not proved and not run', () => {
    expect(report(unproved, { target_level: 'L3' })).toContain('Not proved: src/refund.ts:3 uses .filter(...)');
    expect(report(unavailable, { target_level: 'L3' })).toContain('Proof not run: install z3-solver to run proofs');
    expect(report(null)).not.toContain('roof:');
  });
  const summary = (...list: ProofStatus[]): string => renderSummary([{ set, statuses: list.map((p) => grade(rule({ target_level: 'L3' }), true, with_(p))) }]);
  it('the summary counts them, only when there are any', () => {
    expect(summary(proved, proved, unproved)).toContain('\nproofs: 2 proved, 1 not proved\n');
    expect(summary(proved, wrong)).toContain('\nproofs: 1 proved, 1 wrong\n');
    expect(summary(unavailable)).toContain('\nproofs: 1 not run (install z3-solver to run proofs)\n');
    expect(renderSummary([{ set, statuses: [grade(rule(), true, with_(null))] }])).not.toContain('proofs');
  });
  it('says what a proof rests on', () => {
    const facts = { approvedFindings: 0, buildOutputs: [], allowBuiltins: [], unrestricted: false, metaSuites: [], unguardedSuites: [], mutationSkipped: false };
    expect(reliesOn({ ...facts, statuses: [grade(rule(), true, with_(proved)), grade(rule(), true, with_(proved)), grade(rule(), true, with_(wrong))] })).toContain('proofs by Z3 of code read by lemmata: 2 rules');
  });
});
