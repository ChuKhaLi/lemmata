import { describe, expect, it } from 'vitest';
import type { Site } from '../../src/config.js';
import { gradeConformance, type CaseFailure } from '../../src/conformance/grade.js';
import { drawnFrom, expandProbes } from '../../src/conformance/probes.js';
import { chooseProbes, disagreements, freshInputs, measureStrength, parseFor, probesLine } from '../../src/conformance/reference.js';
import type { ResultFile } from '../../src/conformance/results.js';
import { otherHistories } from '../../src/conformance/sequence.js';
import { CaseFileSchema, type CaseFile, type Gen } from '../../src/conformance/schema.js';
import { casesHash, handedCases } from '../../src/conformance/store.js';
import { rangeProblem } from '../../src/proof/range.js';
import type { Program } from '../../src/reference/tree.js';

const RULE = 'R-order-001';
const text = (value: string): Gen => ({ type: 'const', value });
const step = (name: string, more: Record<string, Gen> = {}): Gen => ({ type: 'object', fields: { do: text(name), ...more } });
const STEPS: Gen = { type: 'array', maxItems: 5, items: { type: 'oneOf', of: [step('edit', { qty: { type: 'integer', min: 1, max: 9, edge: [0] } }), step('cancel')] } };
const START: Gen = { type: 'object', fields: { open: { type: 'boolean' }, qty: { type: 'integer', min: 1, max: 9 } } };
type Example = CaseFile['examples'][number];
const ex = (id: string, start: unknown, steps: unknown[], said: string[], end: unknown, over: Partial<Example> = {}): Example => ({ id, input: { start, steps }, expect: { value: { steps: said, end } }, ...over });
const OPEN = { open: true, qty: 1 };
const GOOD = [
  ex('edit-then-cancel', OPEN, [{ do: 'edit', qty: 3 }, { do: 'cancel' }], ['accept', 'accept'], { open: false, qty: 3 }),
  ex('cancel-then-edit', OPEN, [{ do: 'cancel' }, { do: 'edit', qty: 3 }], ['accept', 'reject:closed'], { open: false, qty: 1 }),
];
const file = (over: Record<string, unknown> = {}): CaseFile =>
  CaseFileSchema.parse({ protocol: 1, rule: RULE, outcomes: ['value'], stepOutcomes: ['accept', 'reject:closed', 'reject:zero'], examples: GOOD, probes: { seed: 3, count: 40, generators: { start: START, steps: STEPS } }, ...over });
const REFERENCE = `type Order = { open: boolean; qty: number };
type Input = { start: Order; steps: ({ do: "edit"; qty: number } | { do: "cancel" })[] };
type Outcome = { outcome: 'value'; value: { steps: string[]; end: Order } };
export function reference(input: Input): Outcome {
  let order = input.start;
  let said: string[] = [];
  for (const s of input.steps) {
    if (!order.open) {
      said = [...said, 'reject:closed'];
    } else if (s.do === 'edit') {
      if (s.qty < 1) {
        said = [...said, 'reject:zero'];
      } else {
        order = { ...order, qty: s.qty };
        said = [...said, 'accept'];
      }
    } else {
      order = { ...order, open: false };
      said = [...said, 'accept'];
    }
  }
  return { outcome: 'value', value: { steps: said, end: order } };
}
`;
const parse = (source: string): Program => {
  const r = parseFor(RULE, 'draft', source);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.program;
};
const program = parse(REFERENCE);
const sites: Record<string, Site> = { api: { label: 'API', run: 'x' }, web: { label: 'Form', run: 'y', outcomeMap: { 'reject:*': 'reject' } } };

describe('the case file of a sequence set', () => {
  it('takes one, keeps every key in the hash and hands the step outcomes on', () => {
    const f = file();
    expect(f.stepOutcomes).toEqual(['accept', 'reject:closed', 'reject:zero']);
    expect(casesHash(f)).not.toBe(casesHash({ ...f, stepOutcomes: ['accept', 'reject:closed'] }));
    expect(JSON.parse(handedCases(f).bytes.toString('utf8'))).toMatchObject({ stepOutcomes: f.stepOutcomes });
  });
  const probes = (generators: unknown) => ({ probes: { seed: 1, count: 1, generators } });
  it.each<[string, Record<string, unknown>, RegExp]>([
    ['other outcomes', { outcomes: ['value', 'accept'] }, /outcomes must be \["value"\]/],
    ['value as a step outcome', { stepOutcomes: ['accept', 'value'] }, /stepOutcomes/],
    ['no step outcomes', { stepOutcomes: [] }, /stepOutcomes/],
    ['an input without steps', { examples: [{ ...GOOD[0], input: { start: 1 } }] }, /case "edit-then-cancel".*start.*steps/],
    ['another field in the input', { examples: [{ ...GOOD[0], input: { start: 1, steps: [], more: 1 } }] }, /start.*steps/],
    ['a step that says nothing to do', { examples: [ex('a', 1, [{ to: 'x' }], ['accept'], 1)] }, /step 1.*do/],
    ['a step text that is not listed', { examples: [ex('a', 1, [{ do: 'x' }], ['reject:closd'], 1)] }, /step 1.*reject:closd.*stepOutcomes/],
    ['too few step texts', { examples: [ex('a', 1, [{ do: 'x' }, { do: 'y' }], ['accept'], 1)] }, /1 answers? for 2 steps/],
    ['no end', { examples: [{ id: 'a', input: { start: 1, steps: [] }, expect: { value: { steps: [] } } }] }, /steps.*end/],
    ['generators without steps', probes({ start: START }), /generators.*start.*steps/],
    ['steps that are no list', probes({ start: START, steps: START }), /generators.*steps.*array/],
    ['a step generator without do', probes({ start: START, steps: { type: 'array', items: { type: 'oneOf', of: [step('a'), { type: 'object', fields: {} }] } } }), /generators.*do/],
  ])('refuses %s', (_name, over, why) => {
    const r = CaseFileSchema.safeParse({ ...file(), ...over });
    expect(r.success).toBe(false);
    expect(r.success ? '' : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n')).toMatch(why);
  });
  it('an empty list of steps is a sequence', () => {
    expect(file({ examples: [ex('none', OPEN, [], [], OPEN)] }).examples).toHaveLength(1);
  });
  it('cannot be proved', () => {
    expect(rangeProblem(file())).toMatch(/sequences.*cannot be proved yet/);
  });
});

describe('a reference for sequences', () => {
  it('is held against the examples step by step, and a coarser code is a disagreement', () => {
    expect(disagreements(program, file())).toEqual([]);
    const coarse = file({ stepOutcomes: ['accept', 'reject', 'reject:closed', 'reject:zero'], examples: [ex('a', OPEN, [{ do: 'cancel' }, { do: 'cancel' }], ['accept', 'reject'], { open: false, qty: 1 })] });
    expect(disagreements(program, coarse).map((d) => d.caseId)).toEqual(['a']);
  });
  it.each<[string, string, string, RegExp]>([
    ['a text that is not listed', "'reject:closed'", "'reject:shut'", /step 1 answers "reject:shut", which is not in stepOutcomes/],
    ['too many texts', 'steps: said', "steps: [...said, 'accept']", /2 answers for 1 step/],
    ['another shape', 'steps: said, end: order', 'steps: said, last: order, end: order', /steps and end/],
  ])('that gives %s has no answer', (_name, from, to, why) => {
    const bad = parse(REFERENCE.replace(from, to).replace('value: { steps: string[]; end: Order }', 'value: { steps: string[]; end: Order; last?: Order }'));
    const [d] = disagreements(bad, file({ examples: [ex('a', { open: false, qty: 1 }, [{ do: 'cancel' }], ['reject:closed'], { open: false, qty: 1 })] }));
    expect(d!.reference).toMatchObject({ error: expect.stringMatching(why) });
  });
  it('probes are shared out by what a step does and gets, and the rare pairs are reached', () => {
    const f = chooseProbes(program, file({ probes: { seed: 3, count: 12, generators: { start: START, steps: STEPS } } }));
    if ('problems' in f) throw new Error(f.problems.join('\n'));
    const line = probesLine(f.file)!;
    expect(line).toMatch(/^probes by step: /);
    const n = Object.fromEntries([...line.matchAll(/(\w+ → [\w:]+) (\d+)/g)].map((m) => [m[1], Number(m[2])]));
    expect(Object.keys(n).sort()).toEqual(['cancel → accept', 'cancel → reject:closed', 'edit → accept', 'edit → reject:closed', 'edit → reject:zero']);
    expect(Math.min(...Object.values(n))).toBeGreaterThanOrEqual(3);
  });
  it('says which step outcome no probe reaches', () => {
    const f = chooseProbes(program, file({ stepOutcomes: ['accept', 'reject', 'reject:closed', 'reject:zero', 'reject:odd'] }));
    expect('file' in f && probesLine(f.file)).toMatch(/; none reaches reject:odd$/);
  });
  it('fresh inputs carry whole answers', () => {
    const { inputs } = freshInputs(program, file(), 99, 5);
    expect(inputs).toHaveLength(5);
    for (const i of inputs) expect((i.expect as { value: { steps: string[] } }).value.steps).toHaveLength((i.input as { steps: unknown[] }).steps.length);
  });
  it('mistakes about texts and state are planted, and examples in one order only miss some', () => {
    const f = file();
    const s = measureStrength(program, f, { sites, siteIds: ['api', 'web'] }, { suggest: true });
    const planted = [...s.missed, ...s.same].map((m) => `${m.from} → ${m.to}`);
    expect(s.total).toBeGreaterThan(12);
    const missedBy = (e: Example): string[] => measureStrength(program, file({ examples: [e] }), { sites, siteIds: ['api', 'web'] }, { suggest: true }).missed.map((m) => `${m.from} → ${m.to}`);
    expect(missedBy(GOOD[0]!)).toContain("'reject:closed' → \"reject:zero\"");
    expect(missedBy(GOOD[1]!)).toContain('{ ...order, qty: s.qty } → { ...order }');
    expect(planted).not.toContain('{ ...order, qty: s.qty } → { ...order }');
    // A site that only says `reject` cannot tell one code from another.
    expect(s.sites.find((x) => x.site === 'web')!.of).toBeLessThan(s.sites.find((x) => x.site === 'api')!.of);
  });
});

type Line = ResultFile['results'][number];
const NOW = Date.parse('2026-12-26T12:00:00Z');
function grade(f: CaseFile, answers: Record<string, Line[]>, map: Record<string, Site> = sites) {
  const ids = Object.keys(answers);
  const results = ids.map((site) => ({ site, via: 'ran' as const, result: { protocol: 1 as const, site, casesHash: 'h', ranAt: new Date(NOW).toISOString(), results: answers[site]! } }));
  return gradeConformance({ cases: f, casesHash: 'h', sites: map, siteIds: ids, results, now: NOW, maxReportAgeDays: 14 });
}
const said = (id: string, steps: unknown, end: unknown, more: object = {}): Line => ({ case: id, outcome: 'value', value: { steps, end, ...more } }) as Line;
const one = file({ examples: [GOOD[1]!], probes: undefined });
const ID = 'cancel-then-edit';
const END = { open: false, qty: 1 };
const failure = (line: Line, site = 'api', f = one): CaseFailure | undefined => grade(f, { [site]: [line] }).status.failures[0];

describe('grading sequences', () => {
  it('right in every step and at the end is fine, also after a site’s outcomeMap', () => {
    expect(grade(one, { api: [said(ID, ['accept', 'reject:closed'], END)], web: [said(ID, ['accept', 'reject'], END)] }).reasons).toEqual([]);
  });
  it.each<[string, Line]>([
    ['another text', said(ID, ['accept', 'reject:zero'], END)],
    ['a coarser text without a map', said(ID, ['accept', 'reject'], END)],
    ['a prefix', said(ID, ['accept', 'reject:close'], END)],
    ['too few texts', said(ID, ['accept'], END)],
    ['too many texts', said(ID, ['accept', 'reject:closed', 'accept'], END)],
    ['no texts', said(ID, undefined, END)],
    ['texts that are no list', said(ID, { 0: 'accept', 1: 'reject:closed', length: 2 }, END)],
    ['a text that is no text', said(ID, ['accept', null], END)],
    ['another end', said(ID, ['accept', 'reject:closed'], { open: false, qty: 3 })],
    ['no end', said(ID, ['accept', 'reject:closed'], undefined)],
    ['more than was asked', said(ID, ['accept', 'reject:closed'], END, { note: 1 })],
    ['a bare outcome', { case: ID, outcome: 'accept' } as Line],
    ['a value that is null', { case: ID, outcome: 'value', value: null } as Line],
    ['an error', { case: ID, error: 'step 2: boom' } as Line],
  ])('%s is wrong', (_name, line) => {
    expect(grade(one, { api: [line] }).reasons).toEqual([`conformance-wrong:api:${ID}`]);
  });
  it('the end is never mapped, and tolerance is for the end', () => {
    const f = file({ probes: undefined, examples: [{ ...ex('a', 1, [{ do: 'x' }], ['reject:closed'], { why: 'reject:closed', sum: 1 }), expect: { value: { steps: ['reject:closed'], end: { why: 'reject:closed', sum: 1 } }, tolerance: 0.1 } }] });
    expect(grade(f, { web: [said('a', ['reject'], { why: 'reject:closed', sum: 1.05 })] }).reasons).toEqual([]);
    expect(grade(f, { web: [said('a', ['reject'], { why: 'reject', sum: 1 })] }).reasons).toHaveLength(1);
  });
  it('without a reference, sites must agree step by step after either map', () => {
    const f: CaseFile = { ...file(), probeInputs: [{ id: 'p1', input: GOOD[1]!.input }] };
    const ok = [said('edit-then-cancel', ['accept', 'accept'], { open: false, qty: 3 }), said(ID, ['accept', 'reject:closed'], END)];
    const okWeb = [said('edit-then-cancel', ['accept', 'accept'], { open: false, qty: 3 }), said(ID, ['accept', 'reject'], END)];
    const go = (web: Line) => grade(f, { api: [...ok, said('p1', ['accept', 'reject:closed'], END)], web: [...okWeb, web] }).reasons;
    expect(go(said('p1', ['accept', 'reject'], END))).toEqual([]);
    expect(go(said('p1', ['accept', 'accept'], END))).toEqual(['conformance-diverge:api/web:p1']);
    expect(go(said('p1', ['accept', 'reject'], { ...END, qty: 2 }))).toEqual(['conformance-diverge:api/web:p1']);
    expect(go(said('p1', ['accept'], END))).toEqual(['conformance-wrong:web:p1']);
  });
  it('names the first step that differs, or the fields of the end', () => {
    expect(failure(said(ID, ['reject:zero', 'accept'], END))!.sequence).toEqual({ step: 0, end: [], broken: {} });
    expect(failure(said(ID, ['accept', 'accept'], { open: true, qty: 9 }))!.sequence).toEqual({ step: 1, end: [], broken: {} });
    expect(failure(said(ID, ['accept'], END))!.sequence).toEqual({ step: 1, end: [], broken: {} });
    expect(failure(said(ID, ['accept', 'reject:closed'], { open: false, qty: 3, by: 'x' }))!.sequence).toEqual({ step: null, end: ['qty', 'by'], broken: {} });
    expect(failure(said(ID, ['accept', 'reject:closed'], 7))!.sequence).toEqual({ step: null, end: ['end'], broken: {} });
    const two = grade(one, { api: [said(ID, ['accept', 'accept'], END)], web: [said(ID, ['reject', 'reject'], END)] }).status.failures[0]!;
    expect(two.sequence).toEqual({ step: 0, end: [], broken: {} });
  });
  it('a site with no answer to compare is told apart from those that have one', () => {
    const none = { step: null, end: [] };
    expect(failure({ case: ID, error: 'step 2: boom' } as Line)!.sequence).toEqual({ ...none, broken: { api: 'error step 2: boom' } });
    expect(failure({ case: ID, outcome: 'accept' } as Line)!.sequence).toEqual({ ...none, broken: { api: 'answered accept, not a value with steps and end' } });
    for (const line of [said(ID, ['accept', 'reject:closed'], END, { note: 1 }), said(ID, 3, END), said(ID, ['accept', 'reject:closed'], undefined)]) {
      expect(failure(line)!.sequence).toEqual({ ...none, broken: { api: 'the value is not exactly a list steps and an end' } });
    }
    const both = grade(one, { api: [{ case: ID, error: 'boom' } as Line], web: [said(ID, ['accept', 'accept'], END)] }).status.failures[0]!;
    expect(both.sequence).toEqual({ step: 1, end: [], broken: { api: 'error boom' } });
    expect(grade(one, { api: [], web: [said(ID, ['accept', 'reject'], END)] }).status.failures[0]!.sequence).toEqual({ ...none, broken: { api: 'no result' } });
  });
  describe('probes without a reference', () => {
    const f: CaseFile = { ...one, probeInputs: [{ id: 'p1', input: GOOD[1]!.input }] };
    const go = (answers: Record<string, Line>, map: Record<string, Site> = { ...sites, ios: sites.api! }) =>
      grade(f, Object.fromEntries(Object.entries(answers).map(([s, l]) => [s, [said(ID, ['accept', s === 'web' ? 'reject' : 'reject:closed'], END), l]])), map);
    it.each<[string, Line, string]>([
      ['no texts', said('p1', [], null), '0 answers for 2 steps'], ['too many texts', said('p1', ['accept', 'accept', 'accept'], END), '3 answers for 2 steps'], ['an unknown text', said('p1', ['banana', 'accept'], END), 'step 1 answers "banana", which is not in stepOutcomes'],
      ['no list', said('p1', null, END), 'the value is not exactly a list steps and an end'], ['no end', said('p1', ['accept', 'accept'], undefined), 'the value is not exactly a list steps and an end'], ['a bare outcome', { case: 'p1', outcome: 'accept' } as Line, 'answered accept, not a value with steps and end'],
    ])('two sites that agree on %s are both wrong, and so is one alone', (_name, line, why) => {
      expect(go({ api: line }).status.failures[0]!.sequence).toEqual({ step: null, end: [], broken: { api: why } });
      expect(go({ api: line, ios: line }).reasons).toEqual(['conformance-wrong:api:p1', 'conformance-wrong:ios:p1']);
      expect(go({ api: line }).reasons).toEqual(['conformance-wrong:api:p1']);
    });
    it('a coarser text is fine only for a site that says so', () => {
      expect(go({ api: said('p1', ['accept', 'reject:closed'], END), web: said('p1', ['accept', 'reject'], END) }).reasons).toEqual([]);
      expect(go({ api: said('p1', ['accept', 'reject'], END) }).reasons).toEqual(['conformance-wrong:api:p1']);
    });
    it('of three sites that part in several places, the earliest is told', () => {
      const r = go({ api: said('p1', ['accept', 'reject:closed'], END), ios: said('p1', ['accept', 'reject:closed'], { ...END, qty: 5 }), web: said('p1', ['reject', 'reject'], END) });
      expect(r.status.failures[0]!.sequence).toEqual({ step: 0, end: [], broken: {} });
    });
    it('two errors still agree', () => {
      expect(go({ api: { case: 'p1', error: 'a' } as Line, ios: { case: 'p1', error: 'b' } as Line }).reasons).toEqual([]);
    });
  });
});

describe('edges of the start', () => {
  const edges = (n: number): Gen => ({ type: 'object', fields: Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { type: 'integer', min: 0, max: 99, edge: [0, 1, 98, 99] }])) }) as Gen;
  it('come with steps, and leave half of the probes to chance', () => {
    const f = file({ probes: { seed: 4, count: 20, generators: { start: edges(5), steps: STEPS } } });
    const r = chooseProbes(null, f);
    if ('problems' in r) throw new Error('no probes');
    const inputs = r.file.probeInputs!.map((p) => p.input as { start: Record<string, number>; steps: unknown[] });
    expect(inputs).toHaveLength(20);
    expect(inputs.slice(0, 10).every((x) => x.steps.length > 0)).toBe(true);
    expect(inputs[0]!.start.f0).toBe(0);
    expect(inputs.slice(10).filter((x) => Object.values(x.start).some((v) => ![0, 1, 98, 99].includes(v)))).toHaveLength(10);
  });
  it('edges of steps come up without a oneOf too', () => {
    const steps: Gen = { type: 'array', maxItems: 5, items: { type: 'object', fields: { do: { type: 'enum', values: ['edit', 'set'] }, qty: { type: 'integer', min: 1, max: 9, edge: [0, 10] } } } };
    const r = chooseProbes(null, file({ probes: { seed: 4, count: 60, generators: { start: START, steps } } }));
    const all = 'file' in r ? r.file.probeInputs!.flatMap((p) => (p.input as { steps: { qty: number }[] }).steps) : [];
    const share = all.filter((s) => s.qty === 0 || s.qty === 10).length / all.length;
    expect(share).toBeGreaterThan(0.12);
    expect(share).toBeLessThan(0.4);
  });
  it('are never more than half', () => {
    const starts = (count: number): number => expandProbes({ ...drawnFrom(file({ probes: { seed: 4, count, generators: { start: edges(5), steps: STEPS } } }))! }).filter((p) => [0, 1, 98, 99].includes((p.input as { start: { f0: number; f1: number } }).start.f0) && (p.input as { start: { f1: number } }).start.f1 === 0).length;
    expect([starts(1), starts(3), starts(8)]).toEqual([0, 1, 4]);
  });
  it('a list of steps that is always empty still ends', () => {
    const f = file({ probes: { seed: 4, count: 6, generators: { start: edges(1), steps: { ...STEPS, maxItems: 0 } } } });
    const r = chooseProbes(null, f);
    expect('file' in r && r.file.probeInputs).toHaveLength(6);
  });
});

it('otherHistories: every way to leave out, repeat or swap one step, each once', () => {
  const [a, b] = [{ do: 'a' }, { do: 'b' }];
  const told = (steps: unknown[]) => [...otherHistories({ start: 0, steps })].map((x) => (x as { steps: { do: string }[] }).steps.map((s) => s.do).join(''));
  expect(told([a, b])).toEqual(['b', 'aab', 'a', 'abb', 'ba']);
  expect(told([a, a])).toEqual(['a', 'aaa']);
  expect(told([])).toEqual([]);
  expect([...otherHistories({ steps: 1 })]).toEqual([]);
});
it('probes of a set without a reference are drawn as always', () => {
  const f = file();
  const r = chooseProbes(null, f);
  expect('file' in r && r.file.probeInputs).toEqual(expandProbes(drawnFrom(f)!));
});
