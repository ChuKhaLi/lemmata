import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { CasesAnswerSchema, draftCases } from '../../src/conformance/draft.js';
import { drawnFrom, expandProbes } from '../../src/conformance/probes.js';
import { CaseFileSchema } from '../../src/conformance/schema.js';
import { CostMeter } from '../../src/llm/meter.js';
import { LlmError } from '../../src/llm/types.js';
import type { Rule } from '../../src/rules/schema.js';
import { saveRuleSet } from '../../src/rules/store.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const SPEC = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const NL = String.fromCharCode(10);
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-cdraft-'));
  cpSync(join(__dirname, '../fixtures/sp-repo'), root, { recursive: true, filter: skipTempFiles });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rule = (n: number, o: Partial<Rule> = {}): Rule => ({
  id: `R-cover-cap-00${n}`,
  statement: 'A call creates at most 36 covers',
  source: { file: SPEC, line: 18 },
  kind: 'limit',
  criticality: 'money',
  pinned: { 'covers per call': 36 },
  target_level: 'L3',
  witness: null,
  ...o,
});

async function setup(rules: Rule[] = [rule(1)], map: Record<string, string[]> = { 'R-cover-cap-001': ['api', 'web'] }) {
  await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules });
  const lines = [
    'conformance:',
    '  sites:',
    '    api:',
    '      label: Kotlin API',
    '      run: ./gradlew conformanceSecret',
    '    web:',
    '      label: Angular form',
    '      report: reports/web-{rule}-*.json',
    '  rules:',
    ...Object.entries(map).map(([id, sites]) => `    ${id}: [${sites.join(', ')}]`),
    '',
  ];
  writeFileSync(join(root, '.lemmata/config.yaml'), lines.join(NL));
}

const generators = { count: { type: 'integer', min: 0, max: 100, edge: [36, 37] } };
const answer = (o: Record<string, unknown> = {}) => ({
  outcomes: ['accept', 'reject', 'reject:too-many'],
  valueMeaning: null,
  examples: [
    { id: 'at-limit', inputJson: '{"count":36}', expect: 'accept', tolerance: null, sites: [], notApplicable: [] },
    { id: 'over', inputJson: '{"count":37}', expect: 'reject:too-many', tolerance: null, sites: ['api'], notApplicable: [] },
    { id: 'over-web', inputJson: '{"count":37}', expect: 'reject', tolerance: null, sites: [], notApplicable: [{ site: 'api', reason: 'api gives the code' }] },
  ],
  probes: { count: 12, generatorsJson: JSON.stringify(generators) },
  ...o,
});
const deps = (script: Record<string, unknown>, ceiling = 100) => {
  const meter = new CostMeter(root, ceiling);
  // A refused case set is asked for once more; unless a test says otherwise, the model answers the same again.
  const again = Object.fromEntries(Object.entries(script).filter(([l]) => l.startsWith('conformance:')).map(([l, v]) => [`${l}:retry`, v]));
  return { llm: fakeLlm({ ...again, ...script }, { meter }), meter };
};
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const DRAFT = '.lemmata/drafts/R-cover-cap-001.cases.json';
const REVIEW = '.lemmata/drafts/R-cover-cap-001.cases.review.md';

describe('draftCases', () => {
  it('writes a valid draft and a review listing every example and the first probe inputs', async () => {
    await setup();
    const d = deps({ 'conformance:R-cover-cap-001': answer() });
    const r = await draftCases(root, d, ['R-cover-cap-001']);
    expect(r.exitCode).toBe(0);
    const file = CaseFileSchema.parse(JSON.parse(read(DRAFT)));
    expect(file.rule).toBe('R-cover-cap-001');
    expect(file.probeInputs).toBeUndefined();
    expect(file.examples).toEqual([
      { id: 'at-limit', input: { count: 36 }, expect: 'accept' },
      { id: 'over', input: { count: 37 }, expect: 'reject:too-many', sites: ['api'] },
      { id: 'over-web', input: { count: 37 }, expect: 'reject', notApplicable: { api: 'api gives the code' } },
    ]);
    expect(file.probes).toMatchObject({ count: 12, generators });
    const md = read(REVIEW);
    expect(md).toContain('at-limit: {"count":36} → accept');
    expect(md).toContain('over: {"count":37} → reject:too-many (sites: api)');
    expect(md).toContain('not applicable: api - api gives the code');
    for (const p of expandProbes(file.probes!).slice(0, 5)) expect(md).toContain(`${p.id}: ${JSON.stringify(p.input)}`);
    expect(md).not.toContain('p6:');
    expect(r.summary).toContain('R-cover-cap-001: 3 examples, 12 probes -> .lemmata/drafts/R-cover-cap-001.cases.json');
    expect(r.summary).toMatch(/cost: \$0\.01\n$/);
  });

  const priced = (valueMeaning: string | null) => answer({
    outcomes: ['value'], valueMeaning,
    examples: [{ id: 'one', inputJson: '{"count":1}', expect: 'value:3', tolerance: null, sites: [], notApplicable: [] }],
  });
  it('keeps what a value is, on one line, and shows it in the review', async () => {
    await setup();
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': priced('  the price\n of all covers ') }), ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(CaseFileSchema.parse(JSON.parse(read(DRAFT))).valueMeaning).toBe('the price of all covers');
    expect(read(REVIEW)).toContain('A value is: the price of all covers');
  });
  it.each([null, ' '])('without a meaning (%j) the draft is still written, and the review warns', async (meaning) => {
    await setup();
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': priced(meaning) }), ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(JSON.parse(read(DRAFT))).not.toHaveProperty('valueMeaning');
    expect(read(REVIEW)).toMatch(/Nothing says what a value is: .*"valueMeaning"/);
  });
  it('an answer that leaves the key out is still used, though the model is told to give it', async () => {
    await setup();
    const { valueMeaning: _left, ...rest } = priced(null);
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': rest }), ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(read(REVIEW)).toContain('Nothing says what a value is');
    expect((z.toJSONSchema(CasesAnswerSchema) as { required: string[] }).required).toContain('valueMeaning');
  });
  it('drops a meaning no outcome needs, and shortens one that is too long', async () => {
    await setup();
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': answer({ valueMeaning: 'unused' }) }), ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(JSON.parse(read(DRAFT))).not.toHaveProperty('valueMeaning');
    expect(read(REVIEW)).not.toMatch(/value is/);
    rmSync(join(root, DRAFT));
    await draftCases(root, deps({ 'conformance:R-cover-cap-001': priced('x'.repeat(400)) }), ['R-cover-cap-001']);
    expect(CaseFileSchema.parse(JSON.parse(read(DRAFT))).valueMeaning).toMatch(/^x{297}\.\.\.$/);
  });

  const STEPS = { type: 'array', maxItems: 4, items: { type: 'oneOf', of: [{ type: 'object', fields: { do: { type: 'const', value: 'add' }, n: { type: 'integer', min: 1, max: 5 } } }, { type: 'object', fields: { do: { type: 'const', value: 'close' } } }] } };
  const story = (o: Record<string, unknown> = {}) => answer({
    outcomes: ['value', 'accept'], stepOutcomes: ['accept', 'reject:closed'], valueMeaning: 'how many covers the call has and whether it is open',
    examples: [{ id: 'closed-first', inputJson: '{"start":{"n":0,"open":true},"steps":[{"do":"close"},{"do":"add","n":2}]}', expect: 'value:{"steps":["accept","reject:closed"],"end":{"n":0,"open":false}}', tolerance: null, sites: [], notApplicable: [] }],
    probes: { count: 12, generatorsJson: JSON.stringify({ start: { type: 'object', fields: { n: { type: 'integer', min: 0, max: 9 }, open: { type: 'boolean' } } }, steps: STEPS }) }, ...o,
  });
  const TALLY = `type Call = { n: number; open: boolean };
type Input = { start: Call; steps: ({ do: "add"; n: number } | { do: "close" })[] };
export function reference(input: Input): { outcome: 'value'; value: { steps: string[]; end: Call } } {
  let call = input.start;
  let said: string[] = [];
  for (const s of input.steps) {
    if (!call.open) said = [...said, 'reject:closed'];
    else {
      call = s.do === 'add' ? { ...call, n: call.n + s.n } : { ...call, open: false };
      said = [...said, 'accept'];
    }
  }
  return { outcome: 'value', value: { steps: said, end: call } };
}
`;
  it('drafts a sequence set: steps one per line in the review, and the reference call sees step outcomes and the type of the end', async () => {
    await setup();
    const d = deps({ 'conformance:R-cover-cap-001': story(), 'reference:R-cover-cap-001': { source: TALLY } });
    const r = await draftCases(root, d, ['R-cover-cap-001'], { reference: true, sequence: true });
    expect(r.exitCode, r.summary).toBe(0);
    const file = CaseFileSchema.parse(JSON.parse(read(DRAFT)));
    expect(file).toMatchObject({ outcomes: ['value'], stepOutcomes: ['accept', 'reject:closed'] });
    expect(d.llm.calls[0]!.user).toContain('This rule is about a history: draft a set of sequences');
    const asked = d.llm.calls[1]!;
    expect(asked.user).toContain('Each step answers one of: accept, reject:closed');
    expect(asked.user).toContain('type End = { n: number; open: boolean };');
    expect(asked.user).toContain('({ do: "add"; n: number } | { do: "close" })[]');
    expect(asked.user).not.toContain('closed-first');
    const md = read(REVIEW);
    expect(md).toContain(['- closed-first: start {"n":0,"open":true}', '  1. {"do":"close"} → accept', '  2. {"do":"add","n":2} → reject:closed', '  - end {"n":0,"open":false}'].join(NL));
    expect(md).toMatch(/Probes by step: /);
    // The sample is the beginning of what is locked, though edges of the start take a share that depends on the count.
    const many = { ...file, probes: { ...file.probes!, count: 40, generators: { ...file.probes!.generators, start: { type: 'object' as const, fields: { n: { type: 'integer' as const, min: 0, max: 50, edge: [0, 1, 49, 50] }, open: { type: 'boolean' as const } } } } } };
    writeFileSync(join(root, DRAFT), JSON.stringify(many));
    await draftCases(root, deps({}), ['R-cover-cap-001'], { reference: true });
    for (const p of expandProbes(drawnFrom(many)!).slice(0, 5)) expect(read(REVIEW)).toContain(`${p.id}: ${JSON.stringify(p.input)}`);
    expect(md).toContain('An end is: how many covers the call has and whether it is open');
  });
  it('a meaning that ends in a full stop gets no second one', async () => {
    await setup();
    await draftCases(root, deps({ 'conformance:R-cover-cap-001': priced('the price of all covers.') }), ['R-cover-cap-001']);
    expect(read(REVIEW)).toContain('A value is: the price of all covers. Check that');
  });
  it('a site that gets no generated inputs: kept in the draft, and said with its reason in the review', async () => {
    await setup();
    const probes = { count: 12, generatorsJson: JSON.stringify(generators), notApplicable: [{ site: 'web', reason: 'the form has two digits' }] };
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': answer({ probes }) }), ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(JSON.parse(read(DRAFT)).probes.notApplicable).toEqual({ web: 'the form has two digits' });
    expect(read(REVIEW)).toContain('web gets no generated inputs, only the examples that apply to it (2 of 3): the form has two digits');
  });
  it('a reason over several lines becomes one, and two reasons for one site are both kept', async () => {
    await setup();
    const probes = { count: 12, generatorsJson: JSON.stringify(generators), notApplicable: [{ site: 'web', reason: ' two\n\u001b digits ' }, { site: 'web', reason: 'no field' }] };
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': answer({ probes }) }), ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(JSON.parse(read(DRAFT)).probes.notApplicable).toEqual({ web: 'two digits; no field' });
    expect(read(REVIEW)).toContain('api gets the generated inputs, but without a reference function no other site is left to compare them with');
  });
  it('a site left out of examples that still gets the generated inputs is pointed out', async () => {
    await setup();
    await draftCases(root, deps({ 'conformance:R-cover-cap-001': answer() }), ['R-cover-cap-001']);
    expect(read(REVIEW)).toContain('api is left out of 1 example(s) (api gives the code), yet gets every generated input. If it cannot take them, add `"notApplicable": { "api": "<reason>" }` to `probes`');
    expect(read(REVIEW)).not.toMatch(/web is left out/);
  });
  it('without --sequence the model decides; asked for one and given single calls, the draft says so', async () => {
    await setup();
    const own = deps({ 'conformance:R-cover-cap-001': story() });
    expect((await draftCases(root, own, ['R-cover-cap-001'])).exitCode).toBe(0);
    expect(own.llm.calls[0]!.user).not.toContain('This rule is about a history');
    expect(JSON.parse(read(DRAFT))).toHaveProperty('stepOutcomes');
    rmSync(join(root, DRAFT));
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': answer({ stepOutcomes: null }) }), ['R-cover-cap-001'], { sequence: true });
    expect(r.exitCode, r.summary).toBe(0);
    expect(r.summary).toContain('R-cover-cap-001: the model drafted single calls, not sequences');
    expect(JSON.parse(read(DRAFT))).not.toHaveProperty('stepOutcomes');
  });

  it('the prompt carries the rule, its spec and the site labels, never a site command or path', async () => {
    await setup();
    const d = deps({ 'conformance:R-cover-cap-001': answer() });
    await draftCases(root, d, ['R-cover-cap-001']);
    const call = d.llm.calls[0]!;
    expect(call.user).toContain('A call creates at most 36 covers');
    expect(call.user).toContain('covers per call=36');
    expect(call.user).toContain('money');
    expect(call.user).toContain('creates at most 36 covers per call');
    expect(call.user).toContain('api: Kotlin API');
    expect(call.user).toContain('web: Angular form');
    expect(call.user + call.system).not.toContain('gradlew');
    expect(call.user + call.system).not.toContain('reports/web');
  });

  it('an expected outcome not in outcomes -> not drafted, no case file, the review says why, exit 1', async () => {
    await setup();
    const bad = answer({
      examples: [{ id: 'e1', inputJson: '{}', expect: 'reject:nope', tolerance: null, sites: [], notApplicable: [] }],
    });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, DRAFT))).toBe(false);
    expect(r.summary).toContain('R-cover-cap-001: not drafted');
    expect(read(REVIEW)).toContain('not in outcomes');
  });

  it('a case naming a site the rule does not have -> not drafted', async () => {
    await setup();
    const bad = answer({
      examples: [
        { id: 'e1', inputJson: '{}', expect: 'accept', tolerance: null, sites: ['api', 'ios'], notApplicable: [] },
        { id: 'e2', inputJson: '{}', expect: 'accept', tolerance: null, sites: [], notApplicable: [] },
      ],
    });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, DRAFT))).toBe(false);
    expect(read(REVIEW)).toContain('"ios"');
  });

  it('a site no example reaches -> not drafted, the review names the site', async () => {
    await setup();
    const bad = answer({
      examples: [{ id: 'e1', inputJson: '{}', expect: 'accept', tolerance: null, sites: ['api'], notApplicable: [] }],
    });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, DRAFT))).toBe(false);
    expect(read(REVIEW)).toContain('no example applies to site web');
  });

  it('an input that is not JSON -> not drafted', async () => {
    await setup();
    const bad = answer({ examples: [{ id: 'e1', inputJson: '{count:', expect: 'accept', tolerance: null, sites: [], notApplicable: [] }] });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(read(REVIEW)).toContain('e1');
  });

  it('a tolerance on a non-value expectation -> not drafted, the review says so', async () => {
    await setup();
    const bad = answer({ examples: [{ id: 'e1', inputJson: '{}', expect: 'accept', tolerance: 0.1, sites: [], notApplicable: [] }] });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, DRAFT))).toBe(false);
    expect(read(REVIEW)).toContain('case "e1" gives a tolerance but expects "accept"');
  });

  it('a refused case set is asked for once more, with the last answer and what was wrong with it', async () => {
    await setup();
    const bad = answer({ probes: { count: 1001, generatorsJson: JSON.stringify(generators) } });
    const d = deps({ 'conformance:R-cover-cap-001': bad, 'conformance:R-cover-cap-001:retry': answer() });
    const r = await draftCases(root, d, ['R-cover-cap-001']);
    expect(r.exitCode, r.summary).toBe(0);
    expect(existsSync(join(root, DRAFT))).toBe(true);
    expect(read(REVIEW)).toContain('cost $0.02');
    expect(d.llm.calls.map((c) => c.label)).toEqual(['conformance:R-cover-cap-001', 'conformance:R-cover-cap-001:retry']);
    expect(d.llm.calls[1]!.user).toContain(d.llm.calls[0]!.user);
    expect(d.llm.calls[1]!.user).toContain('at most 1000');
    expect(d.llm.calls[1]!.user).toContain('"id":"at-limit"');
  });
  it('refused twice, or no second answer: not drafted, and the review still says why', async () => {
    await setup();
    const bad = answer({ probes: { count: 1001, generatorsJson: JSON.stringify(generators) } });
    const twice = deps({ 'conformance:R-cover-cap-001': bad });
    expect((await draftCases(root, twice, ['R-cover-cap-001'])).exitCode).toBe(1);
    expect(twice.llm.calls).toHaveLength(2);
    rmSync(join(root, REVIEW));
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad, 'conformance:R-cover-cap-001:retry': new LlmError('no answer') }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('asking again failed (no answer)');
    expect(read(REVIEW)).toContain('at most 1000');
    expect(existsSync(join(root, DRAFT))).toBe(false);
  });
  it('a probe count above 1000 -> not drafted', async () => {
    await setup();
    const bad = answer({ probes: { count: 1001, generatorsJson: JSON.stringify(generators) } });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': bad }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(1);
    expect(read(REVIEW)).toContain('at most 1000');
  });

  it('an abort keeps the lines of the rules before it (not drafted, draft kept)', async () => {
    await setup([rule(1), rule(2), rule(3)], { 'R-cover-cap-001': ['api', 'web'], 'R-cover-cap-002': ['api', 'web'], 'R-cover-cap-003': ['api', 'web'] });
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, DRAFT), 'mine');
    const bad = answer({ examples: [{ id: 'e1', inputJson: '{}', expect: 'nope', tolerance: null, sites: [], notApplicable: [] }] });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-002': bad }), ['R-cover-cap-001', 'R-cover-cap-002', 'R-cover-cap-003']);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('draft kept: .lemmata/drafts/R-cover-cap-001.cases.json');
    expect(r.summary).toContain('R-cover-cap-002: not drafted');
    expect(r.summary).toContain('not done (nothing written for them): R-cover-cap-003');
  });

  it('a value outcome is written in the object form with its tolerance', async () => {
    await setup();
    const a = answer({
      outcomes: ['value'],
      examples: [{ id: 'v', inputJson: '{"count":2}', expect: 'value:{"total":0.5}', tolerance: 0.001, sites: [], notApplicable: [] }],
      probes: null,
    });
    const r = await draftCases(root, deps({ 'conformance:R-cover-cap-001': a }), ['R-cover-cap-001']);
    expect(r.exitCode).toBe(0);
    const file = CaseFileSchema.parse(JSON.parse(read(DRAFT)));
    expect(file.examples[0]!.expect).toEqual({ value: { total: 0.5 }, tolerance: 0.001 });
    expect(file.probes).toBeUndefined();
  });

  it('a rule without sites in conformance.rules -> exit 2, no model call', async () => {
    await setup([rule(1), rule(2)]);
    const d = deps({});
    const r = await draftCases(root, d, ['R-cover-cap-002']);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-002 has no sites in conformance.rules');
    expect(d.llm.calls).toHaveLength(0);
  });

  it('an unknown or superseded rule -> exit 2, no model call', async () => {
    await setup([rule(1), rule(2, { supersededBy: { rules: ['R-cover-cap-001'], reason: 'r' } })], {
      'R-cover-cap-001': ['api'],
      'R-cover-cap-002': ['api'],
    });
    const d = deps({});
    const unknown = await draftCases(root, d, ['R-cover-cap-009']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.summary).toContain('R-cover-cap-009');
    const sup = await draftCases(root, d, ['R-cover-cap-002']);
    expect(sup.exitCode).toBe(2);
    expect(sup.summary).toContain('superseded');
    expect(d.llm.calls).toHaveLength(0);
  });

  it('an existing draft is kept', async () => {
    await setup();
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, DRAFT), 'mine');
    const d = deps({ 'conformance:R-cover-cap-001': answer() });
    const r = await draftCases(root, d, ['R-cover-cap-001']);
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('draft kept');
    expect(read(DRAFT)).toBe('mine');
    expect(d.llm.calls).toHaveLength(0);
  });

  it('the cost ceiling stops the run: exit 2, what was written and what was not, cost so far', async () => {
    await setup([rule(1), rule(2)], { 'R-cover-cap-001': ['api', 'web'], 'R-cover-cap-002': ['api', 'web'] });
    const d = deps({ 'conformance:R-cover-cap-001': answer(), 'conformance:R-cover-cap-002': answer({}) }, 0.01);
    const r = await draftCases(root, d, ['R-cover-cap-001', 'R-cover-cap-002']);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('cost ceiling');
    expect(r.summary).toContain('R-cover-cap-001: 3 examples, 12 probes -> .lemmata/drafts/R-cover-cap-001.cases.json');
    expect(r.summary).toContain('not done (nothing written for them): R-cover-cap-002');
    expect(r.summary).toContain('cost so far: $0.01');
    expect(existsSync(join(root, '.lemmata/drafts/R-cover-cap-002.cases.json'))).toBe(false);
  });
});

describe('draftCases with a reference function', () => {
  const ID = 'R-cover-cap-001';
  const REF = `.lemmata/drafts/${ID}.reference.ts`;
  const source = (op = '>') => `type Input = { count: number };
type Outcome = { outcome: 'accept' } | { outcome: 'reject:too-many' };
export function reference(input: Input): Outcome {
  if (input.count ${op} 36) return { outcome: 'reject:too-many' };
  return { outcome: 'accept' };
}`;
  const both = (op?: string) => ({ [`conformance:${ID}`]: answer(), [`reference:${ID}`]: { source: source(op) } });
  const draft = (d: ReturnType<typeof deps>) => draftCases(root, d, [ID], { reference: true });

  it('writes both from two calls; the second sees the rule and the input type, no example, edge or limit', async () => {
    await setup();
    const d = deps({ ...both(), [`conformance:${ID}`]: answer({ probes: { count: 12, generatorsJson: '{"count":{"type":"integer","min":0,"max":987,"edge":[654]}}' } }) });
    const r = await draft(d);
    expect(r.exitCode).toBe(0);
    expect(read(REF)).toBe(source() + NL);
    expect(existsSync(join(root, DRAFT))).toBe(true);
    const call = d.llm.calls[1]!;
    expect(call.user).toContain('A call creates at most 36 covers');
    expect(call.user).toContain('type Input = { count: number };');
    expect(call.user).toContain('Outcomes: accept, reject, reject:too-many');
    for (const hidden of ['at-limit', '987', '654', 'Kotlin', 'gradlew']) expect(call.user + call.system).not.toContain(hidden);
  });

  it('the review leads with what the spec leaves open, as the reference read it', async () => {
    await setup();
    const open = source().replace('  return { outcome: \'accept\' };', '  // Open: the spec does not say what 0 covers are; taken as accepted.\n  // plain comment\n  return { outcome: \'accept\' };');
    const d = deps({ ...both(), [`reference:${ID}`]: { source: open } });
    await draft(d);
    const md = read(REVIEW);
    expect(d.llm.calls[1]!.system).toContain('// Open:');
    expect(md).toContain('## The spec leaves this open (1): decide each');
    expect(md).toContain('- line 5: the spec does not say what 0 covers are; taken as accepted.');
    expect(md).not.toContain('- line 6');
    expect(md.indexOf('leaves this open')).toBeLessThan(md.indexOf('## Mistakes the examples would miss'));
  });
  const unsure = source().replace('  return { outcome: \'accept\' };', '  // Open: whether 0 covers are accepted; read as accepted.\n  return { outcome: \'accept\' };');
  const asks = 'whether 0 covers are accepted; read as accepted.';
  const point = (o = {}) => ({ comment: 1, inputJson: '{"count":0}', otherExpect: 'reject:too-many', ...o });
  it('an input on which two readings part goes into the case set, and the review shows both', async () => {
    await setup();
    const r = await draft(deps({ ...both(), [`reference:${ID}`]: { source: unsure, open: [point()] } }));
    expect(r.exitCode, r.summary).toBe(0);
    expect(JSON.parse(read(DRAFT)).openPoints).toEqual([{ asks, input: { count: 0 }, other: 'reject:too-many' }]);
    const shown = `- open-1, ${asks}: {"count":0} — the reference says accept, the other reading reject:too-many`;
    expect(read(REVIEW)).toContain(shown);
    expect(read(REVIEW)).not.toContain('this result says nothing');
    await draft(deps({}));
    expect(read(REVIEW)).toContain(shown);
    // another reference with another open point: the old input stays, and does not count for the new point
    rmSync(join(root, REF));
    const other = source().replace('  return { outcome: \'accept\' };', '  // Open: what a negative number is.\n  return { outcome: \'accept\' };');
    await draft(deps({ [`reference:${ID}`]: { source: other, open: [point()] } }));
    expect(read(REVIEW)).toContain('what a negative number is.: left out, another point has the same input');
    expect(read(REVIEW)).toContain('The spec leaves 1 point open (see the reference function), of which 0 are tried: for the rest this result says nothing');
  });
  it('an input that shows no difference is left out, and the review says that nothing tries the open point', async () => {
    await setup();
    const r = await draft(deps({ ...both(), [`reference:${ID}`]: { source: unsure, open: [point({ otherExpect: 'accept' })] } }));
    expect(r.exitCode, r.summary).toBe(0);
    expect(JSON.parse(read(DRAFT))).not.toHaveProperty('openPoints');
    expect(read(REVIEW)).toContain(`${asks}: left out, both readings give the same`);
    expect(read(REVIEW)).toContain('of which 0 are tried');
  });
  it('a mistake only an input beyond the generators shows is not offered as an example to add', async () => {
    await setup();
    const probes = { count: 12, generatorsJson: '{"count":{"type":"integer","min":0,"max":40}}' };
    const examples = answer().examples as unknown[];
    const far = source().replace('  if (input.count', '  if (input.count > 90) return { outcome: \'accept\' };\n  if (input.count');
    await draft(deps({ [`conformance:${ID}`]: answer({ probes, examples }), [`reference:${ID}`]: { source: far } }));
    const md = read(REVIEW);
    expect(md).toMatch(/Only an input that the generators do not make shows these\. If it cannot happen, leave them; if it can, widen the generators:\n\n- line 4: /);
    expect(md).not.toContain('beyond what the probes generate');
  });
  it('the review leads with what to decide, then the missed mistakes with inputs, and shows the function', async () => {
    await setup();
    await draft(deps(both('>=')));
    const md = read(REVIEW);
    expect(md).toContain('## Reference and examples disagree (1): decide each');
    expect(md).toContain('- at-limit: {"count":36} — example: accept — reference: reject:too-many');
    expect(md).toContain('export function reference(input: Input)');
    expect(md).toMatch(/Probes by outcome: accept \d+, reject:too-many \d+\./);
    expect(md.indexOf('disagree (1)')).toBeLessThan(md.indexOf('## Mistakes the examples would miss'));
    expect(md.indexOf('## Mistakes')).toBeLessThan(md.indexOf('## Examples'));
  });

  it('run again it calls no model and rebuilds the review from the edited files', async () => {
    await setup();
    await draft(deps(both('>=')));
    writeFileSync(join(root, REF), source());
    const d = deps({});
    const r = await draft(d);
    expect(r.exitCode).toBe(0);
    expect(d.llm.calls).toHaveLength(0);
    expect(r.summary).toContain(`reference kept: ${REF}`);
    expect(read(REVIEW)).not.toContain('disagree');
    expect(read(REVIEW)).toMatch(/None of the \d+ planted mistakes|Mistakes the examples would miss \(\d+ of \d+\)/);
    writeFileSync(join(root, REF), 'export const x = 1;');
    await draft(d);
    expect(read(REVIEW)).toContain('## The reference cannot be used');
  });

  it('locked cases are used as they are: only the reference is drafted', async () => {
    await setup();
    await draftCases(root, deps(both()), [ID]);
    mkdirSync(join(root, '.lemmata/conformance'), { recursive: true });
    writeFileSync(join(root, `.lemmata/conformance/${ID}.cases.json`), read(DRAFT));
    rmSync(join(root, '.lemmata/drafts'), { recursive: true });
    const d = deps(both());
    expect((await draft(d)).exitCode).toBe(0);
    expect(d.llm.calls.map((c) => c.label)).toEqual([`reference:${ID}`]);
    expect(existsSync(join(root, DRAFT))).toBe(false);
    expect(existsSync(join(root, REF))).toBe(true);
  });

  it('a refused file goes back once with its problems; refused again, the cases stay and the review says why', async () => {
    await setup();
    const bad = { source: source().replace('input.count > 36', 'input.count / 2 > 18') };
    const fixed = deps({ ...both(), [`reference:${ID}`]: bad, [`reference:${ID}:retry`]: { source: source() } });
    expect((await draft(fixed)).exitCode).toBe(0);
    expect(fixed.llm.calls[2]!.user).toContain('a division must be rounded');
    rmSync(join(root, '.lemmata/drafts'), { recursive: true });
    const r = await draft(deps({ ...both(), [`reference:${ID}`]: bad, [`reference:${ID}:retry`]: bad }));
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, DRAFT))).toBe(true);
    expect(existsSync(join(root, REF))).toBe(false);
    expect(read(REVIEW)).toMatch(/## The reference cannot be used[\s\S]*a division must be rounded[\s\S]*input\.count \/ 2/);
  });

  it('an input with fractions is not sent to the model', async () => {
    await setup();
    const d = deps({ ...both(), [`conformance:${ID}`]: answer({ probes: { count: 5, generatorsJson: '{"count":{"type":"number","min":0,"max":1}}' } }) });
    const r = await draft(d);
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('count can be a fraction');
    expect(d.llm.calls).toHaveLength(1);
    expect(existsSync(join(root, DRAFT))).toBe(true);
  });

  it('a failed second call keeps the cases and says there is no reference', async () => {
    await setup();
    const r = await draft(deps({ [`conformance:${ID}`]: answer() }));
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(`${ID}: no reference drafted`);
    expect(existsSync(join(root, DRAFT))).toBe(true);
  });
});
