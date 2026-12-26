import { describe, expect, it } from 'vitest';
import type { SiteResult } from '../../src/conformance/collect.js';
import { gradeConformance } from '../../src/conformance/grade.js';
import { checkOpenPoint, chooseProbes, freshInputs, openComments, openStatus, parseFor } from '../../src/conformance/reference.js';
import { CaseFileSchema, caseSiteProblems, oneLine, openCases, withOpenCases, type CaseFile } from '../../src/conformance/schema.js';
import { handedCases } from '../../src/conformance/store.js';

/** `openPoints`: inputs on which two readings of the spec part. Every site gets them, though random inputs hardly ever would. */
const RULE = 'R-money-001';
const SOURCE = `type Input = { paid: number; asked: number };
export function reference(input: Input): { outcome: 'value'; value: number } {
  // Open: the spec does not say what asking for nothing gives; read as nothing.
  if (input.asked === 0) return { outcome: 'value', value: 0 };
  return { outcome: 'value', value: Math.min(input.asked, input.paid) };
}
`;
const parsed = parseFor(RULE, 'draft', SOURCE);
if ('problems' in parsed) throw new Error(parsed.problems.join('\n'));
const { program } = parsed;
const int = { type: 'integer', min: 1, max: 1000 };
const ASKS = 'the spec does not say what asking for nothing gives; read as nothing.';
const POINT = { asks: ASKS, input: { paid: 7, asked: 0 }, other: { value: 7 } };
const base = (o: Record<string, unknown> = {}): CaseFile => CaseFileSchema.parse({
  protocol: 1, rule: RULE, outcomes: ['value'],
  examples: [{ id: 'over', input: { paid: 1, asked: 2 }, expect: { value: 1 } }],
  probes: { seed: 7, count: 10, generators: { paid: int, asked: int } }, ...o,
});
const fill = (f: CaseFile, withReference = true): CaseFile => {
  const r = chooseProbes(withReference ? program : null, f);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.file;
};

describe('oneLine', () => {
  it('cuts between characters and drops what a terminal obeys', () => {
    expect(oneLine(`${'a'.repeat(296)}😀${'b'.repeat(9)}`)).toBe(`${'a'.repeat(296)}...`);
    expect(oneLine(' a\n\u001b[2K\u202eb ')).toBe('a [2K b');
  });
});

describe('openStatus', () => {
  const api = { sites: { api: { label: 'A', run: 'x' } }, siteIds: ['api'] };
  const status = (o: Record<string, unknown>, conf: Parameters<typeof openStatus>[3] = api, source = SOURCE) => openStatus(program, source, base(o), conf);
  it('counts a point that has an input of its own on which the readings part', () => {
    expect(status({ openPoints: [POINT] })).toEqual({ points: 1, tried: 1 });
    expect(status({ openPoints: [POINT] }, { sites: {}, siteIds: [] })).toEqual({ points: 1, tried: 1 });
    expect(status({})).toEqual({ points: 1, tried: 0 });
  });
  it('not the input of another point, or one kept from an earlier reference', () => {
    expect(status({ openPoints: [{ ...POINT, asks: 'something else' }] })).toEqual({ points: 1, tried: 0 });
    expect(status({ openPoints: [POINT, { ...POINT, input: { paid: 8, asked: 0 } }] }, api, `${SOURCE}// Open: another thing.\n`)).toEqual({ points: 2, tried: 1 });
  });
  it('not once the reference itself gives the other answer', () => {
    expect(status({ openPoints: [{ ...POINT, other: { value: 0 } }] })).toEqual({ points: 1, tried: 0 });
  });
  it('not when no site gets the input', () => {
    const probes = { seed: 7, count: 10, generators: { paid: int, asked: int }, notApplicable: { api: 'why' } };
    expect(status({ openPoints: [POINT], probes })).toEqual({ points: 1, tried: 0 });
    expect(status({ openPoints: [{ ...POINT, sites: ['web'] }] })).toEqual({ points: 1, tried: 0 });
  });
  it('not when a coarse site could not show the other reading', () => {
    const source = "export function reference(input: { n: number }): { outcome: 'reject:a' } | { outcome: 'reject:b' } {\n  // Open: which code.\n  if (input.n > 1) return { outcome: 'reject:a' };\n  return { outcome: 'reject:b' };\n}\n";
    const p = parseFor(RULE, 'draft', source);
    if ('problems' in p) throw new Error(p.problems.join());
    const file = CaseFileSchema.parse({ protocol: 1, rule: RULE, outcomes: ['reject:a', 'reject:b'], examples: [], openPoints: [{ asks: 'which code.', input: { n: 2 }, other: 'reject:b' }] });
    const at = (outcomeMap?: Record<string, string>) => openStatus(p.program, source, file, { sites: { api: { label: 'A', run: 'x', ...(outcomeMap ? { outcomeMap } : {}) } }, siteIds: ['api'] }).tried;
    expect([at(), at({ 'reject:*': 'reject' })]).toEqual([1, 0]);
  });
});

describe('openComments', () => {
  it('finds the comments that start with Open:, with their line', () => {
    expect(openComments(SOURCE)).toEqual([{ line: 3, text: 'the spec does not say what asking for nothing gives; read as nothing.' }]);
    expect(openComments('// opened: x\n// Open:\nconst a = 1; // open: b')).toEqual([{ line: 3, text: 'b' }]);
  });
});

describe('openPoints', () => {
  it('become inputs of every site, after the generated ones, with the answer of the reference', () => {
    const plain = fill(base());
    const file = fill(base({ openPoints: [POINT] }));
    expect(file.probeInputs!.slice(0, -1)).toEqual(plain.probeInputs);
    expect(file.probeInputs!.at(-1)).toEqual({ id: 'open-1', input: POINT.input, open: true, expect: { value: 0 } });
    expect(fill(base({ openPoints: [POINT], probes: undefined })).probeInputs).toHaveLength(1);
    expect(fill(base({ openPoints: [POINT] }), false).probeInputs!.at(-1)).toEqual({ id: 'open-1', input: POINT.input, open: true });
    expect(fill(base({ probes: undefined })).probeInputs).toBeUndefined();
  });
  it('choosing again changes nothing, and no fresh input repeats one', () => {
    const file = fill(base({ openPoints: [POINT] }));
    expect(fill(file)).toEqual(file);
    const few = fill(base({ openPoints: [{ asks: 'x', input: { paid: 1, asked: 1 }, other: { value: 0 } }], probes: { seed: 1, count: 1, generators: { paid: { ...int, max: 1 }, asked: { ...int, max: 2 } } } }));
    expect(freshInputs(program, few, 5, 20).inputs.map((i) => i.input)).not.toContainEqual({ paid: 1, asked: 1 });
  });
  it('cases written by hand stay, and the case of a point that was taken out goes', () => {
    const mine = { id: 'mine', input: { paid: 3, asked: 3 } };
    const file = fill(base({ probes: undefined, probeInputs: [mine], openPoints: [POINT] }));
    expect(file.probeInputs!.map((p) => p.id)).toEqual(['mine', 'open-1']);
    const { openPoints: _gone, ...without } = file;
    expect(withOpenCases(without).probeInputs!.map((p) => p.id)).toEqual(['mine']);
  });
  it('sites limits who gets it, to sites of the rule', () => {
    const file = base({ openPoints: [{ ...POINT, sites: ['api'] }] });
    expect(fill(file).probeInputs!.at(-1)).toMatchObject({ id: 'open-1', sites: ['api'] });
    expect(caseSiteProblems(file, ['web'])[0]).toContain('open point 1');
  });
  it('an id an example already has is left to the example', () => {
    const examples = [{ id: 'open-1', input: { paid: 1, asked: 2 }, expect: { value: 1 } }];
    expect(openCases(base({ examples, openPoints: [POINT] })).map((c) => c.id)).toEqual(['xopen-1']);
  });
  it('a harness gets the input, not the question', () => {
    const got = JSON.parse(handedCases(fill(base({ openPoints: [POINT] }))).bytes.toString('utf8')) as CaseFile;
    expect(got).not.toHaveProperty('openPoints');
    expect(got.probeInputs!.at(-1)).toEqual({ id: 'open-1', input: POINT.input });
  });
  it('a site that reads the spec the other way is wrong there, and the failure says what is open', () => {
    const file = fill(base({ openPoints: [POINT] }));
    const results = [...file.examples, ...file.probeInputs!].map((c) => {
      const i = c.input as { paid: number; asked: number };
      return { case: c.id, outcome: 'value', value: i.asked === 0 ? i.paid : Math.min(i.asked, i.paid) };
    });
    const site: SiteResult = { site: 'api', via: 'ran', file: 'x', mtimeMs: 0, result: { protocol: 1, site: 'api', casesHash: 'h', ranAt: '2026-12-26T00:00:00Z', results } };
    const g = gradeConformance({ cases: file, casesHash: 'h', sites: { api: { label: 'A', run: 'x' } }, siteIds: ['api'], results: [site], now: 0, maxReportAgeDays: 1 });
    expect(g.reasons).toEqual(['conformance-wrong:api:open-1']);
    expect(g.status.failures[0]!.asks).toBe(POINT.asks);
  });
  it.each([[' '], ['a\nb'], ['a\u001b[2K']])('the question %j is refused', (asks) => {
    expect(() => base({ openPoints: [{ ...POINT, asks }] })).toThrow();
  });
});

describe('checkOpenPoint', () => {
  const check = (inputJson: string, otherExpect: string, f = base()) => checkOpenPoint(program, f, { inputJson, otherExpect });
  it('takes an input on which the readings part', () => {
    expect(check('{"paid":7,"asked":0}', 'value:7')).toEqual({ input: { paid: 7, asked: 0 }, other: { value: 7 } });
  });
  it.each([
    ['the readings agree', '{"paid":7,"asked":0}', 'value:0', /both readings give the same/],
    ['not JSON', '{paid', 'value:7', /not JSON/],
    ['the other answer is not JSON', '{"paid":7,"asked":0}', 'value:{', /not JSON/],
    ['an outcome the rule does not have', '{"paid":7,"asked":0}', 'reject:odd', /not in outcomes/],
    ['a field too many', '{"paid":7,"asked":0,"x":1}', 'value:7', /shape/],
    ['a number JSON cannot hold', '{"paid":7,"asked":1e999}', 'value:7', /shape/],
    ['a field of another type', '{"paid":"7","asked":0}', 'value:7', /shape/],
  ])('refuses: %s', (_n, input, other, why) => {
    expect((check(input, other) as { problem: string }).problem).toMatch(why);
  });
  it('without generators the shape is that of an example', () => {
    expect(check('{"paid":7,"asked":0}', 'value:7', base({ probes: undefined }))).toHaveProperty('input');
    for (const bad of ['{"paid":7}', '{"paid":"7","asked":0}', '{"paid":[7],"asked":0}']) expect(check(bad, 'value:7', base({ probes: undefined })), bad).toHaveProperty('problem');
  });
});
