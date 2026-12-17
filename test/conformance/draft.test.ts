import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { draftCases } from '../../src/conformance/draft.js';
import { expandProbes } from '../../src/conformance/probes.js';
import { CaseFileSchema } from '../../src/conformance/schema.js';
import { CostMeter } from '../../src/llm/meter.js';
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
  return { llm: fakeLlm(script, { meter }), meter };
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
