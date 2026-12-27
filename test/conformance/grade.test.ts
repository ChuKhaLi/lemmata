import { describe, expect, it } from 'vitest';
import { applyConformance, gradeConformance } from '../../src/conformance/grade.js';
import type { CaseFile } from '../../src/conformance/schema.js';
import type { SiteResult } from '../../src/conformance/collect.js';
import type { ResultFile } from '../../src/conformance/results.js';
import type { Config, Site } from '../../src/config.js';
import type { RuleStatus } from '../../src/grade/grade.js';
import type { Rule } from '../../src/rules/schema.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-17T12:00:00Z');
const HASH = 'h1';

const cases: CaseFile = {
  protocol: 1,
  rule: 'R-a-001',
  outcomes: ['accept', 'reject:too-long', 'value'],
  examples: [
    { id: 'e1', input: 'ok', expect: 'accept' },
    { id: 'e2', input: 'x'.repeat(300), expect: 'reject:too-long' },
  ],
  probeInputs: [{ id: 'p1', input: 'probe' }],
};

const sites: Record<string, Site> = {
  api: { label: 'API', run: 'node api.js' },
  web: { label: 'Web', report: 'web/*.json' },
};

type Line = ResultFile['results'][number];
const good: Line[] = [
  { case: 'e1', outcome: 'accept' },
  { case: 'e2', outcome: 'reject:too-long' },
  { case: 'p1', outcome: 'accept' },
];

function res(site: string, results: Line[], over: Partial<ResultFile> = {}, via: 'ran' | 'reported' = 'ran'): SiteResult {
  return {
    site,
    via,
    file: `/tmp/${site}.json`,
    mtimeMs: NOW,
    result: { protocol: 1, site, casesHash: HASH, ranAt: '2026-12-17T11:00:00Z', results, ...over },
  };
}

function grade(over: Partial<Parameters<typeof gradeConformance>[0]> = {}) {
  return gradeConformance({
    cases,
    casesHash: HASH,
    sites,
    siteIds: ['api', 'web'],
    results: [res('api', good), res('web', good, {}, 'reported')],
    now: NOW,
    maxReportAgeDays: 14,
    ...over,
  });
}

const replace = (lines: Line[], line: Line): Line[] => lines.map((l) => (l.case === line.case ? line : l));

describe('gradeConformance', () => {
  it('gives no reasons when every site matches', () => {
    const g = grade();
    expect(g.reasons).toEqual([]);
    expect(g.status.failures).toEqual([]);
    expect(g.status.sites.map((s) => [s.site, s.state, s.via])).toEqual([
      ['api', 'ok', 'ran'],
      ['web', 'ok', 'reported'],
    ]);
  });

  it('counts generated inputs without an expected outcome apart: alike, unlike another site, unanswered, or compared with nothing', () => {
    const line = (outcome: string): Line[] => [...good.slice(0, 2), { case: 'p1', outcome }];
    const crash: Line[] = [...good.slice(0, 2), { case: 'p1', error: 'boom' }];
    const none = { asked: 2, wrong: 0, alike: 0, unlike: 0, unanswered: 0, alone: 0 };
    const three = { ...sites, form: { label: 'Form', run: 'node form.js' } };
    const at = (...r: [string, Line[]][]) => grade({ sites: three, siteIds: r.map(([s]) => s), results: r.map(([s, l]) => res(s, l)) }).tally;
    expect(at(['api', line('accept')], ['web', line('accept')])).toEqual({ api: { ...none, alike: 1 }, web: { ...none, alike: 1 } });
    expect(at(['api', line('accept')])).toEqual({ api: { ...none, alone: 1 } });
    expect(at(['api', crash], ['web', crash])).toEqual({ api: { ...none, unanswered: 1 }, web: { ...none, unanswered: 1 } });
    // every site that disagrees with another, not only the first pair the reasons name
    expect(at(['api', line('accept')], ['form', line('reject')], ['web', line('reject:too-long')])).toEqual({ api: { ...none, unlike: 1 }, form: { ...none, unlike: 1 }, web: { ...none, unlike: 1 } });
  });

  it('counts per site what it was asked and what it got wrong, past the number of failures it lists', () => {
    const many: CaseFile = { ...cases, probeInputs: Array.from({ length: 80 }, (_, i) => ({ id: `p${i}`, input: i, expect: 'accept' })) };
    const lines = (outcome: string): Line[] => [...good.slice(0, 2), ...many.probeInputs!.map((p) => ({ case: p.id, outcome }))];
    const g = grade({ cases: many, results: [res('api', lines('accept')), res('web', lines('reject'), {}, 'reported')] });
    expect(g.tally).toMatchObject({ api: { asked: 82, wrong: 0 }, web: { asked: 82, wrong: 80 } });
    expect(g.status.failures).toHaveLength(50);
  });

  it('names the site and case an example is wrong at, with what each site returned', () => {
    const g = grade({ results: [res('api', good), res('web', replace(good, { case: 'e2', outcome: 'accept' }), {}, 'reported')] });
    expect(g.reasons).toEqual(['conformance-wrong:web:e2']);
    expect(g.status.sites.find((s) => s.site === 'web')?.state).toBe('failing');
    expect(g.status.sites.find((s) => s.site === 'api')?.state).toBe('ok');
    expect(g.status.failures).toEqual([
      { caseId: 'e2', input: 'x'.repeat(300), expected: 'reject:too-long', bySite: { api: { outcome: 'reject:too-long' }, web: { outcome: 'accept' } } },
    ]);
  });

  it('counts a missing result line and a harness error as wrong', () => {
    const lines = good.filter((l) => l.case !== 'e1');
    const g = grade({ results: [res('api', lines), res('web', replace(good, { case: 'e2', error: 'boom' }), {}, 'reported')] });
    expect(g.reasons).toEqual(['conformance-wrong:api:e1', 'conformance-wrong:web:e2']);
    expect(g.status.failures.find((f) => f.caseId === 'e1')?.bySite.api).toBeNull();
  });

  it('applies the site outcomeMap, so a coarse reject matches reject:too-long', () => {
    const coarse = { ...sites, web: { ...sites.web!, outcomeMap: { 'reject:*': 'reject' } } };
    const g = grade({ sites: coarse, results: [res('api', good), res('web', replace(good, { case: 'e2', outcome: 'reject' }), {}, 'reported')] });
    expect(g.reasons).toEqual([]);
  });

  it('reports the first diverging pair for a probe', () => {
    const g = grade({ results: [res('api', good), res('web', replace(good, { case: 'p1', outcome: 'reject:too-long' }), {}, 'reported')] });
    expect(g.reasons).toEqual(['conformance-diverge:api/web:p1']);
    expect(g.status.failures).toEqual([
      { caseId: 'p1', input: 'probe', bySite: { api: { outcome: 'accept' }, web: { outcome: 'reject:too-long' } } },
    ]);
  });

  it('compares probes through outcome maps and treats two errors as equal', () => {
    const coarse = { ...sites, web: { ...sites.web!, outcomeMap: { 'reject:*': 'reject' } } };
    const a = replace(good, { case: 'p1', outcome: 'reject:too-long' });
    expect(grade({ sites: coarse, results: [res('api', a), res('web', replace(good, { case: 'p1', outcome: 'reject' }), {}, 'reported')] }).reasons).toEqual([]);
    const e1 = replace(good, { case: 'p1', error: 'one' });
    const e2 = replace(good, { case: 'p1', error: 'two' });
    expect(grade({ results: [res('api', e1), res('web', e2, {}, 'reported')] }).reasons).toEqual([]);
    expect(grade({ results: [res('api', e1), res('web', good, {}, 'reported')] }).reasons).toEqual(['conformance-diverge:api/web:p1']);
  });

  it('never compares a probe that applies to one site', () => {
    const one = { ...cases, probeInputs: [{ id: 'p1', input: 'probe', sites: ['api'] }] };
    const g = grade({ cases: one, results: [res('api', good), res('web', replace(good, { case: 'p1', outcome: 'reject:too-long' }), {}, 'reported')] });
    expect(g.reasons).toEqual([]);
  });

  it('skips sites a case does not apply to', () => {
    const scoped: CaseFile = {
      ...cases,
      examples: [
        { id: 'e1', input: 'ok', expect: 'accept', sites: ['api'] },
        { id: 'e2', input: 'x', expect: 'reject:too-long', notApplicable: { web: 'web truncates' } },
        { id: 'e3', input: 'web', expect: 'accept', sites: ['web'] },
      ],
    };
    const web: Line[] = [{ case: 'e3', outcome: 'accept' }, { case: 'p1', outcome: 'accept' }];
    const g = grade({ cases: scoped, results: [res('api', good), res('web', web, {}, 'reported')] });
    expect(g.reasons).toEqual([]);
  });

  it('says no-cases when a site has no example that applies to it, whatever its result', () => {
    const scoped: CaseFile = { ...cases, examples: [{ id: 'e1', input: 'ok', expect: 'accept', notApplicable: { web: 'n/a' } }] };
    const g = grade({ cases: scoped, results: [res('api', good), res('web', [], { casesHash: 'old' }, 'reported')] });
    expect(g.reasons).toEqual(['conformance-stale:web', 'conformance-no-cases']);
    const fresh = grade({ cases: scoped });
    expect(fresh.reasons).toEqual(['conformance-no-cases']);
    expect(fresh.status.sites.find((s) => s.site === 'web')).toMatchObject({ state: 'no-cases', detail: 'no example applies to this site' });
    expect(fresh.status.sites.find((s) => s.site === 'api')?.state).toBe('ok');
  });

  it('a site named after an Object.prototype key (constructor) is not taken as not applicable', () => {
    const named: Record<string, Site> = { constructor: { label: 'C', run: 'node c.js' }, web: sites.web! };
    const scoped: CaseFile = {
      ...cases,
      examples: [
        { id: 'e1', input: 'ok', expect: 'accept', notApplicable: { web: 'n/a' } },
        { id: 'e2', input: 'ok', expect: 'accept', sites: ['web'] },
      ],
      probeInputs: [],
    };
    const g = grade({
      cases: scoped,
      sites: named,
      siteIds: ['constructor', 'web'],
      results: [res('constructor', [{ case: 'e1', outcome: 'reject:too-long' }]), res('web', [{ case: 'e2', outcome: 'accept' }], {}, 'reported')],
    });
    expect(g.reasons).toEqual(['conformance-wrong:constructor:e1']);
  });

  it('says no-cases for probes only: they have no oracle, even when every site errors alike', () => {
    const probesOnly: CaseFile = { ...cases, outcomes: ['accept'], examples: [] };
    const errs = [{ case: 'p1', error: 'boom' }];
    expect(grade({ cases: probesOnly, results: [res('api', errs), res('web', errs, {}, 'reported')] }).reasons).toEqual(['conformance-no-cases']);
  });

  it('says no-cases for a rule with no sites', () => {
    expect(grade({ siteIds: [], results: [] }).reasons).toEqual(['conformance-no-cases']);
  });

  it('names a site a case points at that the rule does not have', () => {
    const typo: CaseFile = {
      ...cases,
      examples: [...cases.examples, { id: 'e3', input: 1, expect: 'accept', notApplicable: { wbe: 'typo' } }],
      probeInputs: [{ id: 'p1', input: 'probe', sites: ['api', 'ios'] }],
    };
    const g = grade({ cases: typo, results: [res('api', [...good, { case: 'e3', outcome: 'accept' }]), res('web', [...good, { case: 'e3', outcome: 'accept' }], {}, 'reported')] });
    expect(g.reasons).toEqual(['conformance-error:wbe', 'conformance-error:ios']);
    expect(g.status.sites.find((s) => s.site === 'wbe')).toEqual({ site: 'wbe', state: 'error', detail: 'case e3 names unknown site wbe' });
  });

  it('refuses a self-reported ranAt more than a day ahead, and never shows a negative age', () => {
    const future = grade({ results: [res('api', good), res('web', good, { ranAt: new Date(NOW + 2 * DAY).toISOString() }, 'reported')] });
    expect(future.reasons).toEqual(['conformance-error:web']);
    expect(future.status.sites.find((s) => s.site === 'web')).toMatchObject({ state: 'error', detail: 'ranAt is in the future', ageDays: 0 });
    const skew = grade({ results: [res('api', good), res('web', good, { ranAt: new Date(NOW + DAY / 2).toISOString() }, 'reported')] });
    expect(skew.reasons).toEqual([]);
    expect(skew.status.sites.find((s) => s.site === 'web')?.ageDays).toBe(0);
  });

  it('never matches or agrees on a value outcome that gives no value', () => {
    const nullable: CaseFile = { ...cases, examples: [{ id: 'v1', input: 2, expect: { value: null } }], probeInputs: [{ id: 'p1', input: 3 }] };
    const lines: Line[] = [{ case: 'v1', outcome: 'value' }, { case: 'p1', outcome: 'value' }];
    const g = grade({ cases: nullable, results: [res('api', lines), res('web', lines, {}, 'reported')] });
    expect(g.reasons).toEqual(['conformance-wrong:api:v1', 'conformance-wrong:web:v1', 'conformance-diverge:api/web:p1']);
  });

  it('caps the failures list at 50', () => {
    const many: CaseFile = { ...cases, examples: Array.from({ length: 60 }, (_, i) => ({ id: `e${i}`, input: i, expect: 'accept' })), probeInputs: [] };
    const g = grade({ cases: many, results: [res('api', []), res('web', [], {}, 'reported')] });
    expect(g.status.failures).toHaveLength(50);
    expect(g.status.failures[49]?.caseId).toBe('e49');
  });

  it('marks a site with another case hash stale and does not check its cases', () => {
    const g = grade({ results: [res('api', good), res('web', [], { casesHash: 'old' }, 'reported')] });
    expect(g.reasons).toEqual(['conformance-stale:web']);
    expect(g.status.sites.find((s) => s.site === 'web')?.state).toBe('stale');
  });

  it('a stale site names the locked hash, which a report site has to put in its result', () => {
    const g = grade({ results: [res('api', good), res('web', [], { casesHash: 'old' }, 'reported')] });
    expect(g.status.sites.find((s) => s.site === 'web')?.detail).toBe('ran cases old; the locked cases are h1');
  });

  it('marks a self-reported result older than the limit old', () => {
    const ranAt = new Date(NOW - 15 * DAY).toISOString();
    const g = grade({ results: [res('api', good), res('web', good, { ranAt, commit: 'abc123' }, 'reported')] });
    expect(g.reasons).toEqual(['conformance-old:web']);
    expect(g.status.sites.find((s) => s.site === 'web')).toMatchObject({ state: 'old', ageDays: 15, commit: 'abc123', via: 'reported' });
  });

  it('never marks a result lemmata ran old', () => {
    const ranAt = new Date(NOW - 30 * DAY).toISOString();
    expect(grade({ results: [res('api', good, { ranAt }), res('web', good, {}, 'reported')] }).reasons).toEqual([]);
  });

  it('turns missing, errored and absent results into reasons', () => {
    const g = grade({
      siteIds: ['api', 'web', 'ios', 'cli'],
      sites: { ...sites, ios: { label: 'iOS', report: 'ios.json' }, cli: { label: 'CLI', run: 'x' } },
      results: [
        { site: 'api', problem: 'error', detail: 'exit 1' },
        { site: 'web', problem: 'missing', detail: 'no file matches web/*.json' },
        res('ios', good, { site: 'android' }, 'reported'),
      ],
    });
    expect(g.reasons).toEqual(['conformance-error:api', 'conformance-missing:web', 'conformance-error:ios', 'conformance-missing:cli']);
    expect(g.status.sites.find((s) => s.site === 'ios')).toMatchObject({ state: 'error', detail: 'result is for site android' });
  });

  it('accepts a value within the tolerance and rejects one outside it', () => {
    const valued: CaseFile = { ...cases, examples: [{ id: 'v1', input: 2, expect: { value: { total: 1.5 }, tolerance: 0.01 } }], probeInputs: [] };
    const at = (v: number) => grade({ cases: valued, results: [res('api', [{ case: 'v1', outcome: 'value', value: { total: v } }]), res('web', [{ case: 'v1', outcome: 'value', value: { total: 1.5 } }], {}, 'reported')] });
    expect(at(1.505).reasons).toEqual([]);
    expect(at(1.6).reasons).toEqual(['conformance-wrong:api:v1']);
  });

  it('compares values exactly after canonical JSON without a tolerance', () => {
    const valued: CaseFile = { ...cases, examples: [{ id: 'v1', input: 2, expect: { value: { a: 1, b: 2 } } }], probeInputs: [] };
    const g = grade({ cases: valued, results: [res('api', [{ case: 'v1', outcome: 'value', value: { b: 2, a: 1 } }]), res('web', [{ case: 'v1', outcome: 'value', value: { a: 1, b: 3 } }], {}, 'reported')] });
    expect(g.reasons).toEqual(['conformance-wrong:web:v1']);
  });

  it('caps the case reasons and says how many more there are', () => {
    const many: CaseFile = { ...cases, examples: Array.from({ length: 30 }, (_, i) => ({ id: `e${i}`, input: i, expect: 'accept' })), probeInputs: [] };
    const g = grade({ cases: many, results: [res('api', []), res('web', [], {}, 'reported')] });
    expect(g.reasons).toHaveLength(21);
    expect(g.reasons[20]).toBe('conformance-more:40');
    expect(g.status.failures).toHaveLength(30);
  });

  it('says when the rule has no locked cases', () => {
    const g = grade({ cases: null, casesHash: null });
    expect(g.reasons).toEqual(['conformance-no-cases']);
    expect(g.status.sites.map((s) => [s.site, s.state, s.detail])).toEqual([
      ['api', 'no-cases', 'no locked cases'],
      ['web', 'no-cases', 'no locked cases'],
    ]);
  });
});

const config = { blockOn: ['money', 'security', 'data-loss'] } as Config;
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
function status(over: Partial<RuleStatus> = {}): RuleStatus {
  return {
    rule: rule(),
    achieved: 'L2',
    color: 'green',
    reasons: [],
    tests: [{ file: 'tests/lemmata/a.test.ts', name: 'n', status: 'pass', ruleIds: ['R-a-001'] }],
    property: null,
    mutation: null,
    ...over,
  };
}
const ok = { reasons: [], status: { sites: [{ site: 'api', state: 'ok' as const, via: 'ran' as const }], failures: [] } };
const wrong = { reasons: ['conformance-wrong:web:e2'], status: { sites: [], failures: [] } };

describe('applyConformance', () => {
  it('turns a green rule with tests red when a site is wrong and the criticality blocks', () => {
    const s = applyConformance(status({ rule: rule({ criticality: 'money' }) }), wrong, config);
    expect(s.color).toBe('red');
    expect(s.reasons).toEqual(['conformance-wrong:web:e2']);
    expect(s.conformance?.conformanceOnly).toBe(false);
  });

  it('turns it yellow otherwise, and never lowers a red', () => {
    expect(applyConformance(status(), wrong, config).color).toBe('yellow');
    expect(applyConformance(status({ color: 'red', reasons: ['test-failed'] }), wrong, config).color).toBe('red');
    expect(applyConformance(status({ color: 'red', reasons: ['test-failed'] }), ok, config).color).toBe('red');
  });

  it('greens a conformance-only rule whose sites all conform', () => {
    const s = applyConformance(status({ tests: [], achieved: 'L0', color: 'yellow', reasons: ['no-evidence'] }), ok, config);
    expect(s.color).toBe('green');
    expect(s.reasons).toEqual([]);
    expect(s.conformance).toEqual({ ...ok.status, conformanceOnly: true });
  });

  it('grades a conformance-only rule by its conformance reasons', () => {
    const s = applyConformance(status({ tests: [], achieved: 'L0', color: 'yellow', reasons: ['no-evidence'] }), wrong, config);
    expect(s.color).toBe('yellow');
    expect(s.reasons).toEqual(['conformance-wrong:web:e2']);
    const blocked = status({ rule: rule({ criticality: 'security' }), tests: [], achieved: 'L0', color: 'red', reasons: ['no-evidence'] });
    expect(applyConformance(blocked, wrong, config).color).toBe('red');
  });

  it('leaves a conformance-only rule with nothing to compare not green', () => {
    const noCases = gradeConformance({ cases: { ...cases, examples: [] }, casesHash: HASH, sites, siteIds: ['api'], results: [res('api', good)], now: NOW, maxReportAgeDays: 14 });
    const s = applyConformance(status({ tests: [], achieved: 'L0', color: 'yellow', reasons: ['no-evidence'] }), noCases, config);
    expect(s.reasons).toEqual(['conformance-no-cases']);
    expect(s.color).toBe('yellow');
  });

  it('never greens a conformance-only rule with an L4 target, and says why', () => {
    const l4 = (criticality: Rule['criticality']) =>
      status({ rule: rule({ target_level: 'L4', criticality }), tests: [], achieved: 'L0', color: 'yellow', reasons: ['no-evidence'] });
    const s = applyConformance(l4('normal'), ok, config);
    expect(s.color).toBe('yellow');
    expect(s.reasons).toEqual(['target-unreachable:L4']);
    expect(applyConformance(l4('money'), ok, config).color).toBe('red');
    expect(applyConformance(l4('normal'), wrong, config).reasons).toEqual(['target-unreachable:L4', 'conformance-wrong:web:e2']);
  });

  it('keeps a conformance-only rule red for a lock reason', () => {
    const s = applyConformance(status({ tests: [], achieved: 'L0', color: 'red', reasons: ['no-evidence', 'lock:modified:x.ts'] }), ok, config);
    expect(s.color).toBe('red');
    expect(s.reasons).toEqual(['lock:modified:x.ts']);
  });
});

describe('probes with an outcome from the reference function', () => {
  const withOutcome: CaseFile = { protocol: 1, rule: 'R-money-001', outcomes: ['accept', 'reject', 'reject:x'], examples: [{ id: 'e', input: 1, expect: 'accept' }], probeInputs: [{ id: 'p1', input: 2, expect: 'reject:x' }] };
  const answers = (...p1: { outcome?: string; error?: string }[]) => p1.map((a, i) => ({ site: ['one', 'two'][i]!, a }));
  const grade = (...p1: { outcome?: string; error?: string }[]) =>
    gradeConformance({
      cases: withOutcome, casesHash: HASH, siteIds: ['one', 'two'],
      sites: { one: { label: '1', run: 'x' }, two: { label: '2', run: 'x', outcomeMap: { 'reject:*': 'reject' } } } as Record<string, Site>,
      results: answers(...p1).map(({ site, a }) => ({ site, via: 'ran', result: { protocol: 1, site, casesHash: HASH, ranAt: new Date(NOW).toISOString(), results: [{ case: 'e', outcome: 'accept' }, { case: 'p1', ...a }] } }) as unknown as SiteResult),
      now: NOW, maxReportAgeDays: 14,
    });
  it('are wrong even where every site agrees', () => {
    expect(grade({ outcome: 'accept' }, { outcome: 'accept' }).reasons).toEqual(['conformance-wrong:one:p1', 'conformance-wrong:two:p1']);
    expect(grade({ error: 'x' }, { error: 'x' }).reasons).toHaveLength(2);
  });
  it('a site may answer finer than a coarse example, as the reference does, but only for a rule with a reference', () => {
    const cases: CaseFile = { protocol: 1, rule: 'R-money-001', outcomes: ['reject', 'reject:x'], examples: [{ id: 'e', input: 1, expect: 'reject' }] };
    const go = (finer: ReadonlyMap<string, string>, outcome = 'reject:x') =>
      gradeConformance({
        cases, casesHash: HASH, siteIds: ['one'], sites: { one: { label: '1', run: 'x' } } as Record<string, Site>, finer,
        results: [{ site: 'one', via: 'ran', result: { protocol: 1, site: 'one', casesHash: HASH, ranAt: new Date(NOW).toISOString(), results: [{ case: 'e', outcome }] } } as unknown as SiteResult],
        now: NOW, maxReportAgeDays: 14,
      }).reasons;
    const answers = new Map([['e', 'reject:x']]);
    expect(go(answers)).toEqual([]);
    expect(go(answers, 'reject')).toEqual([]);
    // only the reference's own answer, never just any reject code
    expect(go(answers, 'reject:nonsense')).toEqual(['conformance-wrong:one:e']);
    expect(go(new Map())).toEqual(['conformance-wrong:one:e']);
  });
  it('pass at a site that answers coarser through its outcomeMap, and show the expected outcome when wrong', () => {
    expect(grade({ outcome: 'reject:x' }, { outcome: 'reject' }).reasons).toEqual([]);
    expect(grade({ outcome: 'reject' }, { outcome: 'reject' }).status.failures).toEqual([expect.objectContaining({ caseId: 'p1', expected: 'reject:x' })]);
  });
});

describe('fresh inputs', () => {
  const cases: CaseFile = { protocol: 1, rule: 'R-money-001', outcomes: ['accept', 'reject'], examples: [{ id: 'e', input: 1, expect: 'accept' }] };
  const go = (api: string | null) =>
    gradeConformance({
      cases, casesHash: HASH, siteIds: ['api', 'web'], sites, now: NOW, maxReportAgeDays: 14,
      fresh: { inputs: [{ id: 'fresh-1', input: 7, expect: 'reject' }], sites: ['api'] },
      results: [res('api', [{ case: 'e', outcome: 'accept' }, ...(api === null ? [] : [{ case: 'fresh-1', outcome: api }])]), res('web', [{ case: 'e', outcome: 'accept' }], {}, 'reported')],
    });
  it('are graded at the sites that got them only, under their own reason', () => {
    expect(go('reject').reasons).toEqual([]);
    expect(go('accept').reasons).toEqual(['conformance-fresh:api:fresh-1']);
    // none answered at all: the harness did not read the file it was given
    expect(go(null).reasons).toEqual(['conformance-error:api']);
    expect(go(null).status.sites[0]!.detail).toContain('LEMMATA_CASES');
    expect(go('accept').status.failures).toEqual([expect.objectContaining({ caseId: 'fresh-1', input: 7, expected: 'reject', fresh: true })]);
  });
});
