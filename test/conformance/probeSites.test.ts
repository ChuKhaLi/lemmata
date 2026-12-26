import { describe, expect, it } from 'vitest';
import type { Site } from '../../src/config.js';
import type { SiteResult } from '../../src/conformance/collect.js';
import { gradeConformance } from '../../src/conformance/grade.js';
import { chooseProbes, measureStrength, parseFor } from '../../src/conformance/reference.js';
import { CaseFileSchema, caseSiteProblems, type CaseFile } from '../../src/conformance/schema.js';
import { handedCases } from '../../src/conformance/store.js';

/** `probes.notApplicable`: a site that cannot take the generated inputs is checked by its examples alone, and it shows. */
const RULE = 'R-money-001';
const parsed = parseFor(RULE, 'draft', `type Input = { paid: number; asked: number };
export function reference(input: Input): { outcome: 'value'; value: number } {
  return { outcome: 'value', value: Math.min(input.asked, input.paid) };
}
`);
if ('problems' in parsed) throw new Error(parsed.problems.join('\n'));
const { program } = parsed;
const WHY = 'it never goes offline';
const make = (notApplicable?: Record<string, string>, withReference = true): CaseFile => {
  const int = { type: 'integer', min: 0, max: 100 };
  const file = CaseFileSchema.parse({
    protocol: 1, rule: RULE, outcomes: ['value'],
    examples: [{ id: 'over', input: { paid: 1, asked: 2 }, expect: { value: 1 } }],
    probes: { seed: 7, count: 10, generators: { paid: int, asked: int }, ...(notApplicable ? { notApplicable } : {}) },
  });
  const r = chooseProbes(withReference ? program : null, file);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.file;
};
const sites: Record<string, Site> = { api: { label: 'API', run: 'x' }, ios: { label: 'iOS', run: 'x' }, web: { label: 'Web', run: 'x' } };
const siteIds = ['api', 'ios', 'web'];
type Input = { paid: number; asked: number };
const right = (i: Input): number => Math.min(i.asked, i.paid);
const ran = (site: string, file: CaseFile, code: (i: Input) => number, ids = [...file.examples, ...file.probeInputs!]): SiteResult => ({
  site, via: 'ran', file: 'x', mtimeMs: 0,
  result: { protocol: 1, site, casesHash: 'h', ranAt: '2026-12-26T00:00:00Z', results: ids.map((c) => ({ case: c.id, outcome: 'value', value: code(c.input as Input) })) },
});
const grade = (file: CaseFile, results: SiteResult[]) =>
  gradeConformance({ cases: file, casesHash: 'h', sites, siteIds, results, now: Date.parse('2026-12-26T00:00:00Z'), maxReportAgeDays: 14 });

describe('probes.notApplicable', () => {
  it('needs a reason, and a site of the rule', () => {
    expect(() => make({ web: '' })).toThrow();
    expect(caseSiteProblems(make({ web: WHY }), siteIds)).toEqual([]);
    expect(caseSiteProblems(make({ tablet: WHY }), siteIds)).toEqual([`probes.notApplicable names site "tablet", which is not a site of ${RULE}`]);
  });
  it('the reason is one line that says something', () => {
    for (const bad of [' ', ' x', 'a\n## Heading', 'a\u001b[2K', 'a\u0085b', 'a\u202eb', 'a\u2028b', '\u200b']) expect(() => make({ web: bad }), JSON.stringify(bad)).toThrow();
  });
  it('without a reference, the one site left has nothing to compare with, and that shows too', () => {
    const LEFT = 'without a reference function no other site is left to compare them with';
    const file = make({ web: WHY, ios: WHY }, false);
    const g = grade(file, [ran('api', file, right), ran('ios', file, right, file.examples), ran('web', file, right, file.examples)]);
    expect(g.status.sites.map((s) => s.noGenerated)).toEqual([LEFT, WHY, WHY]);
    const known = make({ web: WHY, ios: WHY });
    expect(grade(known, siteIds.map((s) => ran(s, known, right))).status.sites[0]!.noGenerated).toBeUndefined();
  });
  it('generated inputs no site gets catch no mistake', () => {
    const file = { ...make({ api: WHY, ios: WHY, web: WHY }), examples: [{ id: 'even', input: { paid: 5, asked: 5 }, expect: { value: 5 } }] };
    const s = measureStrength(program, file, { sites, siteIds });
    expect(s.caught).toBe(0);
    expect(s.missed).toHaveLength(s.total);
  });
  it('changes none of the generated inputs', () => {
    expect(make({ web: WHY }).probeInputs).toEqual(make().probeInputs);
  });
  it('the harness of such a site gets the examples only', () => {
    const file = make({ web: WHY });
    const ids = (site: string) => (JSON.parse(handedCases(file, [], site).bytes.toString('utf8')) as CaseFile).probeInputs?.length;
    expect(ids('web')).toBeUndefined();
    expect(ids('api')).toBe(10);
  });
  it.each([['with a reference', true], ['without one', false]])('is not graded on them, %s, and says why', (_name, withReference) => {
    const file = make({ web: WHY }, withReference);
    const g = grade(file, [ran('api', file, right), ran('ios', file, right), ran('web', file, right, file.examples)]);
    expect(g.reasons).toEqual([]);
    expect(g.status.sites.map((s) => s.noGenerated)).toEqual([undefined, undefined, WHY]);
  });
  it('is still graded on its examples, and the other sites on everything', () => {
    const file = make({ web: WHY });
    const g = grade(file, [ran('api', file, right), ran('ios', file, (i) => (i.paid === 1 ? 1 : i.asked)), ran('web', file, (i) => i.asked, file.examples)]);
    expect(g.reasons).toContain('conformance-wrong:web:over');
    expect(g.reasons.some((r) => /^conformance-wrong:ios:p\d+$/.test(r))).toBe(true);
    expect(g.reasons.filter((r) => r.includes(':web:'))).toEqual(['conformance-wrong:web:over']);
  });
  it('does not count the generated inputs into what the cases of the site catch', () => {
    // min or max: the same for this example, so only a generated input tells them apart
    const examples = [{ id: 'even', input: { paid: 5, asked: 5 }, expect: { value: 5 } }];
    const of = (f: CaseFile) => measureStrength(program, { ...f, examples }, { sites, siteIds }).sites.find((s) => s.site === 'web')!;
    expect(of(make({ web: WHY })).caught).toBeLessThan(of(make()).caught);
  });
  it('an unknown site in a locked file is an error, as in an example', () => {
    const file = make({ tablet: WHY });
    expect(grade(file, siteIds.map((s) => ran(s, file, right))).reasons).toEqual(['conformance-error:tablet']);
  });
});
