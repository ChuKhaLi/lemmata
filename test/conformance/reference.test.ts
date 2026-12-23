import { describe, expect, it } from 'vitest';
import type { Site } from '../../src/config.js';
import { expandProbes } from '../../src/conformance/probes.js';
import { chooseProbes, disagreements, exampleOutcomes, freshInputs, meantToDiffer, measureStrength, parseFor, probesLine, strengthLine, withProbeOutcomes } from '../../src/conformance/reference.js';
import { CaseFileSchema, caseSiteProblems, type CaseFile } from '../../src/conformance/schema.js';
import type { Program } from '../../src/reference/tree.js';

const RULE = 'R-money-001';
const REFUND = `type Input = { paid: number; asked: number };
type Outcome = { outcome: 'reject:negative' } | { outcome: 'value'; value: number };
export function reference(input: Input): Outcome {
  if (input.asked < 0) return { outcome: 'reject:negative' };
  return { outcome: 'value', value: Math.min(input.asked, input.paid) };
}
`;
const parse = (source: string): Program => {
  const r = parseFor(RULE, 'draft', source);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.program;
};
const program = parse(REFUND);
type Example = CaseFile['examples'][number];
const ex = (id: string, input: unknown, expected: Example['expect'], over: Partial<Example> = {}): Example => ({ id, input, expect: expected, ...over });
const file = (examples: Example[], probes?: CaseFile['probes']): CaseFile => ({
  protocol: 1, rule: RULE, outcomes: ['value', 'reject', 'reject:negative'], examples,
  ...(probes ? { probes, probeInputs: expandProbes(probes) } : {}),
});
const int = (min: number, max: number, edge: number[] = []) => ({ type: 'integer' as const, min, max, edge });
const PROBES = { seed: 7, count: 30, generators: { paid: int(0, 100), asked: int(-5, 200) } };
const filled = (f: CaseFile, p: Program | null = program): CaseFile => {
  const r = withProbeOutcomes(p, f);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.file;
};
const sites: Record<string, Site> = { api: { label: 'API', run: 'x' }, web: { label: 'Form', run: 'y', outcomeMap: { 'reject:*': 'reject' } } };
const both = { sites, siteIds: ['api', 'web'] };
const GOOD = [ex('over', { paid: 100, asked: 250 }, { value: 100 }), ex('under', { paid: 100, asked: 40 }, { value: 40 }), ex('zero', { paid: 100, asked: 0 }, { value: 0 }), ex('neg', { paid: 100, asked: -1 }, 'reject:negative')];

describe('disagreements', () => {
  it('finds none when the examples say what the reference says, a coarser outcome included', () => {
    expect(disagreements(program, file([...GOOD, ex('form', { paid: 1, asked: -2 }, 'reject')]))).toEqual([]);
  });
  it('reports each example the reference answers differently, or not at all', () => {
    const found = disagreements(program, file([ex('zero', { paid: 5, asked: 0 }, 'reject:negative'), ex('half', { paid: 5, asked: 1.5 }, { value: 1.5 })]));
    expect(found.map((d) => d.caseId)).toEqual(['zero', 'half']);
    expect(found[0]!.reference).toEqual({ outcome: 'value', value: 0 });
    expect(found[1]!.reference).toMatchObject({ error: expect.stringContaining('1.5 is not an integer') });
  });
  it('a finer expected outcome is not met by a coarser answer', () => {
    const coarse = parse(REFUND.replaceAll("'reject:negative'", "'reject'"));
    expect(disagreements(coarse, file(GOOD)).map((d) => d.caseId)).toEqual(['neg']);
  });
  it('leaves out an example that is meant to differ', () => {
    expect(disagreements(program, file([ex('six', { paid: 9, asked: 5 }, 'reject', { sites: ['web'], offReference: 'the form takes less' })]))).toEqual([]);
  });
  it('reports an outcome the case file does not list', () => {
    const f = { ...file([ex('neg', { paid: 1, asked: -1 }, 'reject')]), outcomes: ['value', 'reject'] };
    expect(disagreements(program, f)[0]!.reference).toEqual({ error: 'the outcome reject:negative is not in outcomes' });
  });
});

describe('withProbeOutcomes', () => {
  it('gives every probe the outcome of the reference, and the file still loads', () => {
    const f = filled(file(GOOD, PROBES));
    for (const p of f.probeInputs!) {
      const { paid, asked } = p.input as { paid: number; asked: number };
      expect(p.expect).toEqual(asked < 0 ? 'reject:negative' : { value: Math.min(paid, asked) });
    }
    expect(CaseFileSchema.safeParse(JSON.parse(JSON.stringify(f))).success).toBe(true);
  });
  it('takes the outcomes away again without a reference, and gives the file it started from', () => {
    const f = file(GOOD, PROBES);
    expect(filled(filled(f), null)).toEqual(f);
  });
  it('names a probe the reference cannot answer', () => {
    const r = withProbeOutcomes(program, file(GOOD, { ...PROBES, generators: { paid: int(0, 1) } }));
    expect('problems' in r && r.problems[0]).toMatch(/no outcome for probe p1 \{"paid":[01]\}: .*cannot order undefined and number/);
  });
});

describe('exampleOutcomes', () => {
  it('gives the reference its say on coarse examples only, never on one meant to differ', () => {
    const f = file([ex('c', { paid: 1, asked: -1 }, 'reject'), ex('exact', { paid: 1, asked: -1 }, 'reject:negative'), ex('off', { paid: 1, asked: -1 }, 'reject', { sites: ['web'], offReference: 'x' }), ex('v', { paid: 1, asked: 1 }, { value: 1 })]);
    expect([...exampleOutcomes(program, f)]).toEqual([['c', 'reject:negative']]);
  });
});

describe('chooseProbes', () => {
  /** Most random days are too late, so few plain probes get past the first check. */
  const late = parse(`export function reference(input: { days: number; cents: number }): { outcome: 'reject:late' } | { outcome: 'reject:none' } | { outcome: 'value'; value: number } {
  if (input.days > 30) return { outcome: 'reject:late' };
  if (input.cents < 1) return { outcome: 'reject:none' };
  return { outcome: 'value', value: input.cents };
}`);
  const f = (o: Partial<CaseFile> = {}): CaseFile => {
    const probes = { seed: 5, count: 60, generators: { days: int(0, 400, [30, 31]), cents: int(0, 100_000) } };
    return { protocol: 1, rule: RULE, outcomes: ['value', 'reject', 'reject:late', 'reject:none', 'reject:odd'], examples: [], probes, probeInputs: expandProbes(probes), ...o };
  };
  const chosen = (c: CaseFile, p: Program | null = late): CaseFile => {
    const r = chooseProbes(p, c);
    if ('problems' in r) throw new Error(r.problems.join('\n'));
    return r.file;
  };
  const counts = (c: CaseFile) => {
    const n: Record<string, number> = {};
    for (const p of c.probeInputs!) n[typeof p.expect === 'string' ? p.expect : 'value'] = (n[typeof p.expect === 'string' ? p.expect : 'value'] ?? 0) + 1;
    return n;
  };
  it('shares the probes out by outcome, in the same number and the same each time', () => {
    const c = chosen(f());
    expect(c.probeInputs).toHaveLength(60);
    const n = counts(c);
    // cents 0 is rare: it gives what it has, the others share the rest
    expect(Math.abs(n['reject:late']! - n.value!)).toBeLessThanOrEqual(1);
    expect(n.value).toBeGreaterThanOrEqual(20);
    expect(n['reject:none']).toBeGreaterThan(0);
    expect(c.probeInputs!.map((p) => p.id)).toEqual(c.probeInputs!.map((_, i) => `p${i + 1}`));
    expect(chosen(f())).toEqual(c);
    expect(new Set(c.probeInputs!.map((p) => JSON.stringify(p.input))).size).toBe(60);
  });
  it('says how many reach each outcome, and names one none reaches, but not the coarse name of others', () => {
    expect(probesLine(chosen(f()))).toMatch(/^probes by outcome: value \d+, reject:late \d+, reject:none \d+; none reaches reject:odd$/);
  });
  it('keeps the plain probes without a reference, and a case set without probes as it is', () => {
    expect(chosen(f(), null).probeInputs).toEqual(expandProbes(f().probes!));
    const { probes: _p, probeInputs: _i, ...none } = f();
    expect(chosen(none)).toEqual(none);
    expect(probesLine(none)).toBeNull();
  });
  it('makes do when there are fewer different inputs than probes', () => {
    const probes = { seed: 1, count: 10, generators: { days: int(30, 31), cents: int(1, 1) } };
    expect(chosen(f({ probes })).probeInputs).toHaveLength(10);
  });
  it('keeps every edge input, then evens out the rest', () => {
    const probes = { seed: 2, count: 24, generators: { days: int(0, 400, [29, 30, 31, 32]), cents: int(0, 100_000, [0, 1, 2, 99_999]) } };
    const edges = expandProbes({ ...probes, count: 8 }).map((p) => JSON.stringify(p.input));
    const c = chosen(f({ probes }));
    const have = c.probeInputs!.map((p) => JSON.stringify(p.input));
    for (const e of edges) expect(have).toContain(e);
    expect(have).toHaveLength(24);
    expect(counts(c).value).toBeGreaterThanOrEqual(8);
  });
  it('does not build thousands of long inputs to choose from', () => {
    const long = parse(`export function reference(input: { s: string }): { outcome: 'value'; value: number } { return { outcome: 'value', value: input.s.length }; }`);
    const start = Date.now();
    const c = chosen(f({ outcomes: ['value'], probes: { seed: 1, count: 50, generators: { s: { type: 'string', minLength: 40_000, maxLength: 50_000 } } } }), long);
    expect(c.probeInputs).toHaveLength(50);
    expect(Date.now() - start).toBeLessThan(3000);
  });
  it('names a generated input the reference cannot answer', () => {
    const r = chooseProbes(late, f({ probes: { seed: 1, count: 5, generators: { days: int(0, 9) } } }));
    expect('problems' in r && r.problems[0]).toMatch(/no outcome for the generated input \{"days":\d\}: /);
  });
});

describe('caseSiteProblems', () => {
  it('refuses an offReference that covers every site of the rule', () => {
    const f = file([...GOOD, ex('x', { paid: 1, asked: 1 }, 'reject', { sites: ['api', 'web'], offReference: 'why' })]);
    expect(caseSiteProblems(f, ['api', 'web'])).toEqual(['case "x" has offReference for every site of the rule; change the reference instead']);
    expect(caseSiteProblems(f, ['api', 'web', 'ios'])).toEqual([]);
  });
});

describe('case schema', () => {
  it('offReference must name its sites; a probe outcome must be a listed one', () => {
    const bad = CaseFileSchema.safeParse(file([ex('a', {}, 'reject', { offReference: 'why' })]));
    expect(bad.success ? '' : bad.error.issues[0]!.message).toMatch(/must name its sites/);
    const probe = CaseFileSchema.safeParse({ ...file(GOOD), probeInputs: [{ id: 'p1', input: {}, expect: 'accept' }] });
    expect(probe.success ? '' : probe.error.issues[0]!.message).toMatch(/expects "accept", which is not in outcomes/);
  });
});

describe('measureStrength', () => {
  it('counts what the examples pin down', () => {
    const s = measureStrength(program, file(GOOD), both);
    expect(s).toMatchObject({ byExamples: s.total, caught: s.total, untried: 0, missed: [] });
    expect(s.total).toBeGreaterThan(5);
  });
  it('shows an input for each mistake the examples miss, one part away from an example', () => {
    const s = measureStrength(program, file(GOOD.filter((e) => e.id !== 'zero')), both, { suggest: true });
    const boundary = s.missed.find((m) => m.from === '<')!;
    expect(boundary).toMatchObject({ line: 4, to: '<=', input: { asked: 0 }, reference: { outcome: 'value', value: 0 }, mistake: { outcome: 'reject:negative' }, caughtByProbes: false });
    expect(s.byExamples).toBeLessThan(s.total);
  });
  it('counts what probes add, and lists their catches only when asked', () => {
    const f = filled(file([GOOD[0]!], { ...PROBES, generators: { paid: int(1, 100), asked: int(-5, 200, [0, -1]) } }));
    const s = measureStrength(program, f, both);
    expect(s.caught).toBeGreaterThan(s.byExamples);
    expect(s.missed.every((m) => !m.caughtByProbes)).toBe(true);
    expect(measureStrength(program, f, both, { suggest: true }).missed.some((m) => m.caughtByProbes)).toBe(true);
  });
  it('a range that is too narrow does not hide a mistake: the search goes beyond it and says so', () => {
    const f = filled(file([ex('mid', { paid: 100, asked: 50 }, { value: 50 })], { ...PROBES, generators: { paid: int(60, 100), asked: int(10, 50) } }));
    const s = measureStrength(program, f, both);
    expect(s.missed.find((m) => m.from === '<')).toMatchObject({ outside: true, caughtByProbes: false });
    expect(s.caught).toBeLessThan(s.total);
  });
  it('a mistake no input shows is named, not counted', () => {
    const p = parse(REFUND.replace('Math.min(input.asked, input.paid)', 'Math.min(input.asked, input.asked)'));
    const s = measureStrength(p, file([ex('a', { paid: 1, asked: 0 }, { value: 0 }), ex('n', { paid: 1, asked: -1 }, 'reject')]), both);
    expect(s.same).toEqual([{ line: 5, from: 'Math.min', to: 'Math.max' }]);
    expect(strengthLine(s)).toContain('1 more showed no difference');
  });
  it('coarse and offReference examples do not count for more than they check', () => {
    const src = `type O = { outcome: 'reject:a' } | { outcome: 'reject:b' };\nexport function reference(input: { n: number }): O {\n  return input.n > 0 ? { outcome: 'reject:a' } : { outcome: 'reject:b' };\n}`;
    const f = (o: Partial<Example>, expected: string): CaseFile => ({ protocol: 1, rule: RULE, outcomes: ['reject', 'reject:a', 'reject:b'], examples: [ex('one', { n: 1 }, expected, o), ex('two', { n: 0 }, expected === 'reject' ? 'reject' : 'reject:b', o)] });
    const p = parse(src);
    expect(measureStrength(p, f({}, 'reject:a'), both).byExamples).toBeGreaterThan(0);
    expect(measureStrength(p, f({}, 'reject'), both)).toMatchObject({ byExamples: 0, caught: 0 });
    expect(measureStrength(p, f({ sites: ['api'], offReference: 'x' }, 'reject:a'), both)).toMatchObject({ byExamples: 0, caught: 0 });
  });
  it('gives a site its own number when its cases catch less', () => {
    const f = file([...GOOD.map((e) => ({ ...e, sites: ['api'] })), ex('form', { paid: 1, asked: 1 }, { value: 1 }, { sites: ['web'] })]);
    const s = measureStrength(program, f, both);
    expect(s.sites.find((x) => x.site === 'api')!.caught).toBe(s.caught);
    expect(strengthLine(s)).toMatch(/^cases catch (\d+)\/\1 planted mistakes \(examples alone \1\/\1\); web's cases catch \d+\/\1$/);
  });
  it('more examples never make a mistake disappear from the score', () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const wide = parse(`const A = 100; const B = 200; const C = 300; const D = 400; const E = 500; const F = 600;
type O = { outcome: 'accept' } | { outcome: 'reject:x' } | { outcome: 'reject:y' } | { outcome: 'reject:z' };
export function reference(input: { ${names.map((n) => n + ': number').join('; ')} }): O {
  if (input.a > A && input.b > B) return { outcome: 'reject:x' };
  if (input.c > C && input.d > D) return { outcome: 'reject:y' };
  if (input.e > E && input.f > F) return { outcome: 'reject:z' };
  return { outcome: 'accept' };
}`);
    const probes = { seed: 1, count: 60, generators: Object.fromEntries(names.map((n) => [n, int(0, 1000)])) };
    const at = (n: number) => measureStrength(wide, filled({
      protocol: 1, rule: RULE, outcomes: ['accept', 'reject:x', 'reject:y', 'reject:z'], probes, probeInputs: expandProbes(probes),
      examples: Array.from({ length: n }, (_, i) => ex(`e${i}`, { a: i, b: i + 30, c: 2 * i, d: 3 * i + 1, e: i * 4 + 2, f: i + 7 }, 'accept')),
    }, wide), both, { suggest: true });
    const [few, many] = [at(3), at(24)];
    expect(many.total).toBeGreaterThanOrEqual(few.total);
    // every mistake the examples miss comes with an input
    expect(many.missed).toHaveLength(many.total - many.byExamples);
  });
  it('looks at the inputs of the examples themselves', () => {
    const p = parse(`export function reference(input: { a: number }): { outcome: 'accept' } | { outcome: 'reject:late' } {
  if (input.a === 5) return { outcome: 'reject:late' };
  return { outcome: 'accept' };
}`);
    const f: CaseFile = { protocol: 1, rule: RULE, outcomes: ['accept', 'reject', 'reject:late', 'reject:early'], examples: [ex('five', { a: 5 }, 'reject')] };
    const s = measureStrength(p, f, both);
    expect(s.missed.find((m) => m.to.includes('reject:early'))).toMatchObject({ input: { a: 5 } });
    expect(s.same).toEqual([]);
  });
  it('does not hold against a site what its outcomeMap cannot tell apart', () => {
    const p = parse(`export function reference(input: { a: number }): { outcome: 'accept' } | { outcome: 'reject:late' } {
  return input.a > 5 ? { outcome: 'reject:late' } : { outcome: 'accept' };
}`);
    const f: CaseFile = { protocol: 1, rule: RULE, outcomes: ['accept', 'reject:late', 'reject:early'], examples: [ex('in', { a: 5 }, 'accept'), ex('out', { a: 6 }, 'reject:late')] };
    const line = strengthLine(measureStrength(p, f, both));
    expect(line).not.toContain("web's");
  });
  it('counts the size of long answers, so a slow comparison cannot run on', () => {
    const p = parse(`export function reference(input: { l: number[]; n: number }): { outcome: 'value'; value: number[] } {
  if (input.n > 900 && input.n < 0 || input.n > 800 && input.n < 0 || input.n > 700 && input.n < 0) return { outcome: 'value', value: [] };
  return { outcome: 'value', value: input.l };
}`);
    const probes = { seed: 1, count: 1000, generators: { l: { type: 'array' as const, items: int(0, 9), minItems: 150, maxItems: 200 }, n: int(0, 500) } };
    const f = filled({ protocol: 1, rule: RULE, outcomes: ['value'], examples: [], probes, probeInputs: expandProbes(probes) }, p);
    const start = Date.now();
    measureStrength(p, f, both);
    // about two seconds alone; minutes before answers counted
    expect(Date.now() - start).toBeLessThan(20_000);
  });
  it('gives the same numbers each time, and stops on a reference too slow to try', () => {
    const f = filled(file(GOOD, PROBES));
    expect(measureStrength(program, f, both)).toEqual(measureStrength(program, f, both));
    const slow = parse(`export function reference(input: { l: number[] }): { outcome: 'value'; value: number } {
  let n = 0;
  for (const a of input.l) for (const b of input.l) { if (a >= b) n += 1; }
  return { outcome: 'value', value: n > 1000000 ? 1 : 0 };
}`);
    const l = Array.from({ length: 80 }, () => 1);
    const many: CaseFile = { protocol: 1, rule: RULE, outcomes: ['value'], examples: Array.from({ length: 300 }, (_, i) => ex(`e${i}`, { l: [...l, i] }, { value: 0 })) };
    expect(measureStrength(slow, many, both).untried).toBeGreaterThan(0);
  });
});

describe('freshInputs', () => {
  const f = filled(file(GOOD, PROBES));
  it('draws new inputs with the answers of the reference, the same ones for the same seed', () => {
    const { inputs, dropped } = freshInputs(program, f, 99, 20);
    expect(inputs).toHaveLength(20);
    expect(dropped).toEqual([]);
    for (const x of inputs) {
      const { paid, asked } = x.input as { paid: number; asked: number };
      expect(x.expect).toEqual(asked < 0 ? 'reject:negative' : { value: Math.min(paid, asked) });
    }
    const known = new Set([...f.examples, ...f.probeInputs!].map((c) => JSON.stringify(c.input)));
    expect(inputs.some((x) => known.has(JSON.stringify(x.input)))).toBe(false);
    expect(freshInputs(program, f, 99, 20).inputs).toEqual(inputs);
    expect(freshInputs(program, f, 100, 20).inputs).not.toEqual(inputs);
  });
  it('never takes an id that is in use', () => {
    const { inputs } = freshInputs(program, { ...f, examples: [...f.examples, ex('fresh-1', { paid: 0, asked: 0 }, { value: 0 })] }, 1, 3);
    expect(inputs.map((x) => x.id)).toEqual(['xfresh-1', 'xfresh-2', 'xfresh-3']);
  });
  it('gives what there is when the generators know few inputs, and nothing without generators', () => {
    const few = filled(file(GOOD, { seed: 1, count: 2, generators: { paid: int(1, 1), asked: int(1, 4) } }));
    expect(freshInputs(program, few, 5, 20).inputs.length).toBeLessThanOrEqual(3);
    expect(freshInputs(program, file(GOOD), 5, 20)).toEqual({ inputs: [], dropped: [] });
  });
  it('drops an input the reference has no answer for, and says which', () => {
    const picky = parse(`export function reference(input: { a: number; b: number }): { outcome: 'value'; value: number } { return { outcome: 'value', value: Math.floor(input.a / input.b) }; }`);
    const c: CaseFile = { protocol: 1, rule: RULE, outcomes: ['value'], examples: [], probes: { seed: 1, count: 5, generators: { a: int(0, 99), b: int(0, 3) } } };
    const { inputs, dropped } = freshInputs(picky, c, 3, 10);
    expect(inputs).toHaveLength(10);
    expect(dropped[0]).toMatch(/no outcome for the generated input .*division by zero/);
  });
  it('knows the sites that are meant to differ', () => {
    const c = file([ex('a', {}, 'reject', { sites: ['web'], offReference: 'x' }), ex('b', {}, 'reject', { notApplicable: { ios: 'y' } }), ex('c', {}, 'reject', { sites: ['api'] })]);
    expect([...meantToDiffer(c)].sort()).toEqual(['ios', 'web']);
  });
});
