import { describe, expect, it } from 'vitest';
import { renderMarkdown, renderSummary, suiteWitnessLine } from '../../src/report/render.js';
import type { Rule, RuleSet } from '../../src/rules/schema.js';
import type { Color, RuleStatus } from '../../src/grade/grade.js';
import type { SurvivorRecord } from '../../src/evidence/survivors.js';
import type { CaseFailure, ConformanceStatus, SiteState } from '../../src/conformance/grade.js';

function rule(id: string, over: Partial<Rule> = {}): Rule {
  return {
    id,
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
function st(id: string, color: Color, over: Partial<RuleStatus> = {}, r: Partial<Rule> = {}): RuleStatus {
  return {
    rule: rule(id, r),
    achieved: color === 'green' ? 'L2' : 'L0',
    color,
    reasons: color === 'green' ? [] : ['no-evidence'],
    tests: [],
    property: null,
    mutation: null,
    ...over,
  };
}
const set = (rules: Rule[] = []): RuleSet => ({ spec: 'spec.md', specId: 'checkout', rules });

describe('renderMarkdown', () => {
  it('names the witness mode in meta mode only', () => {
    const line = 'witness: meta (attributed by stack caller; fast-check identity not checked)';
    expect(renderMarkdown(set(), [st('R-a-001', 'green')], { witness: 'meta' })).toContain(line);
    expect(renderMarkdown(set(), [st('R-a-001', 'green')], { witness: 'file' })).not.toContain('witness:');
    expect(renderMarkdown(set(), [st('R-a-001', 'green')])).not.toContain('witness:');
  });

  it('has title and counts line', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green'), st('R-a-002', 'red'), st('R-a-003', 'red'), st('R-a-004', 'yellow')]);
    expect(md).toContain('# lemmata — checkout');
    expect(md).toContain('🔴 2 · 🟡 1 · 🟢 1');
    expect(md).toContain('| Rule | Kind | Criticality | Achieved / Target | Property | Mutation | Status | Reasons |');
  });

  it('orders red, yellow, green then by id', () => {
    const md = renderMarkdown(set(), [
      st('R-a-001', 'green'),
      st('R-a-003', 'yellow'),
      st('R-a-005', 'red'),
      st('R-a-002', 'red'),
    ]);
    const pos = (id: string) => md.indexOf(`| ${id} |`);
    expect(pos('R-a-002')).toBeLessThan(pos('R-a-005'));
    expect(pos('R-a-005')).toBeLessThan(pos('R-a-003'));
    expect(pos('R-a-003')).toBeLessThan(pos('R-a-001'));
    expect(md).toContain('🔴 red');
    expect(md).toContain('🟡 yellow');
    expect(md).toContain('🟢 green');
  });

  it('a failing test shows its first failure message on its line (one line, clipped)', () => {
    const msg = 'AssertionError: expected 4.16 to be less than 3.96\n    at check (x.ts:1:1)';
    const md = renderMarkdown(set(), [
      st('R-a-001', 'red', {
        tests: [
          { file: 'f.ts', name: 'price', status: 'fail', ruleIds: [], message: msg },
          { file: 'f.ts', name: 'long', status: 'fail', ruleIds: [], message: 'x'.repeat(500) },
          { file: 'f.ts', name: 'ok', status: 'pass', ruleIds: [] },
        ],
      }),
    ]);
    expect(md).toContain('f.ts — price — fail: AssertionError: expected 4.16 to be less than 3.96 at check (x.ts:1:1)');
    expect(md).toMatch(/f\.ts — long — fail: x{200}\.\.\./);
    expect(md).not.toContain('x'.repeat(201));
    expect(md).toContain('f.ts — ok — pass\n');
  });
  it('escapes pipes, backslashes, backticks, angle brackets and newlines in user text', () => {
    const BS = String.fromCharCode(92);
    const md = renderMarkdown(
      set(),
      [
        st('R-a|1', 'red', {
          reasons: ['a|b\nc'],
          tests: [{ file: 'f.ts', name: 'x|y\nz', status: 'fail', ruleIds: [] }],
        }, { statement: 'st|mt `c` <b> ' + BS + 'q' }),
      ],
    );
    expect(md).toContain('a' + BS + '|b c');
    expect(md).toContain('f.ts — x' + BS + '|y z — fail');
    expect(md).toContain('R-a' + BS + '|1');
    expect(md).toContain('st' + BS + '|mt ' + BS + '`c' + BS + '` &lt;b> ' + BS + BS + 'q');
    expect(md).not.toContain('<b>');
    // The table row has exactly 6 cells when split on unescaped pipes.
    const row = md.split('\n').find((l) => l.startsWith('| R-a'))!;
    const cells = row.split(new RegExp('(?<!' + BS + BS + ')\\|')).slice(1, -1);
    expect(cells).toHaveLength(8);
  });

  it('escapes specId in title and summary', () => {
    const BS = String.fromCharCode(92);
    const s: RuleSet = { spec: 'x', specId: 'a|b', rules: [] };
    expect(renderMarkdown(s, [])).toContain('# lemmata — a' + BS + '|b');
    expect(renderSummary([{ set: s, statuses: [] }])).toContain('a' + BS + '|b: ');
  });

  it('annotates reached-but-not-accepted levels', () => {
    const md = renderMarkdown(set(), [
      st('R-a-001', 'red', { achieved: 'L2', reasons: ['not-locked'] }),
      st('R-a-002', 'green'),
    ]);
    const rows = md.split('\n');
    expect(rows.find((l) => l.startsWith('| R-a-001'))).toContain('L2 / L2 (not accepted)');
    expect(rows.find((l) => l.startsWith('| R-a-002'))).not.toContain('not accepted');
  });

  it('renders an all-green report', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green'), st('R-a-002', 'green')]);
    expect(md).toContain('🔴 0 · 🟡 0 · 🟢 2');
    expect(md).not.toContain('###');
    expect(md).not.toContain('🔴 red');
  });

  it('lists tests only for non-green rules', () => {
    const tests = [{ file: 'f.ts', name: 'n1', status: 'pass' as const, ruleIds: [] }];
    const md = renderMarkdown(set(), [st('R-a-001', 'green', { tests }), st('R-a-002', 'yellow', { tests: [{ ...tests[0]!, name: 'n2' }] })]);
    expect(md).toContain('f.ts — n2 — pass');
    expect(md).not.toContain('f.ts — n1 — pass');
  });

  it('a rule with a cheat reason gets a detail line "- cheat <code> at <file>:<line>" under its section', () => {
    const tests = [{ file: 'tests/a.test.ts', name: 'n', status: 'pass' as const, ruleIds: ['R-a-001'] }];
    const md = renderMarkdown(set(), [
      st('R-a-001', 'red', {
        tests,
        reasons: ['cheat:double-cast', 'cheat:helper-registers-test'],
        cheats: [
          { file: 'tests/helpers/cast.ts', line: 3, code: 'double-cast', ruleIds: ['R-a-001'] },
          { file: 'src/reg.ts', line: 7, code: 'helper-registers-test', ruleIds: ['R-a-001'], text: "it('x|y', () => {});" },
        ],
      }),
      st('R-a-002', 'green'),
    ]);
    const section = md.slice(md.indexOf('### R-a-001'));
    expect(section).toContain('\n- cheat double-cast at tests/helpers/cast.ts:3\n');
    expect(section).toContain("\n- cheat helper-registers-test at src/reg.ts:7 — it('x\\|y', () => {});\n");
  });

  it('a rule with only an untested cheat still gets its section', () => {
    const md = renderMarkdown(set(), [
      st('R-a-001', 'red', { reasons: ['cheat:skip'], cheats: [{ file: '(import guard)', line: 1, code: 'skip', ruleIds: [] }] }),
    ]);
    expect(md).toContain('### R-a-001');
    expect(md).toContain('- cheat skip at (import guard):1');
  });
});

describe('renderMarkdown surviving mutants', () => {
  const tests = [{ file: 'f.ts', name: 'n1', status: 'pass' as const, ruleIds: [] }];
  const surv = (i: number, over: Partial<SurvivorRecord> = {}): SurvivorRecord => ({
    file: 'src/a.ts',
    line: 3 + i,
    column: 1,
    endLine: 3 + i,
    endColumn: 8,
    mutator: 'ConditionalExpression',
    replacement: 'true',
    original: 'x > 36',
    function: 'Cart.total',
    why: 'survived',
    ...over,
  });
  const red = (survivors?: SurvivorRecord[]): RuleStatus =>
    st('R-x-001', 'red', { tests, mutation: { covered: 3, killed: 1, score: 0.33, ...(survivors ? { survivors } : {}) } });

  it('a rule below threshold lists its surviving mutants', () => {
    const md = renderMarkdown(set(), [red([surv(0), surv(1, { why: 'killed-by-other' })])]);
    expect(md).toContain('Surviving mutants (2):');
    expect(md).toContain('- src/a.ts:3 Cart.total — ConditionalExpression: `x > 36` → `true` (survived)');
    expect(md).toContain('- src/a.ts:4 Cart.total — ConditionalExpression: `x > 36` → `true` (killed-by-other)');
  });

  it('more than 30 survivors: 30 lines and a pointer to the command', () => {
    const md = renderMarkdown(set(), [red(Array.from({ length: 35 }, (_, i) => surv(i)))]);
    expect(md).toContain('Surviving mutants (35):');
    expect(md.split('\n').filter((l) => l.startsWith('- src/a.ts:'))).toHaveLength(30);
    expect(md).toContain('… and 5 more (all in the mutation cache; lemmata evidence --rule R-x-001 --survivors)');
  });

  it('no survivors field: no section', () => {
    expect(renderMarkdown(set(), [red()])).not.toContain('Surviving mutants');
    expect(renderMarkdown(set(), [red([])])).not.toContain('Surviving mutants');
  });

  it('outOfScope survivors end the section with a count line', () => {
    const r = (outOfScope?: number): RuleStatus =>
      st('R-x-001', 'red', { tests, mutation: { covered: 3, killed: 1, score: 0.33, survivors: [surv(0)], ...(outOfScope === undefined ? {} : { outOfScope }) } });
    const lines = renderMarkdown(set(), [r(72)]).trimEnd().split('\n');
    expect(lines.at(-1)).toBe("+ 72 outside the rule's scope");
    expect(renderMarkdown(set(), [r(0)])).not.toContain('outside the rule');
    expect(renderMarkdown(set(), [r()])).not.toContain('outside the rule');
  });

  it('every survivor outside the scope: the count line alone, no empty survivors header', () => {
    const r = st('R-x-001', 'red', { tests, mutation: { covered: 3, killed: 1, score: 0.33, survivors: [], outOfScope: 4 } });
    const md = renderMarkdown(set(), [r]);
    expect(md.trimEnd().split('\n').at(-1)).toBe("+ 4 outside the rule's scope");
    expect(md).not.toContain('Surviving mutants');
    const green = st('R-x-001', 'green', { tests, mutation: { covered: 3, killed: 3, score: 1, survivors: [], outOfScope: 4 } });
    expect(renderMarkdown(set(), [green])).not.toContain('outside the rule');
  });

  it('escapes repo-derived text in survivor lines', () => {
    const md = renderMarkdown(set(), [red([surv(0, { original: 'a | b', function: '<anon>' })])]);
    expect(md).toContain('a ' + String.fromCharCode(92) + '| b');
    expect(md).toContain('&lt;anon>');
  });
});

describe('renderSummary', () => {
  it('ends with BLOCKED when any red', () => {
    const out = renderSummary([
      { set: set(), statuses: [st('R-a-001', 'red'), st('R-a-002', 'green')] },
      { set: { ...set(), specId: 'other' }, statuses: [st('R-b-001', 'yellow')] },
    ]);
    const lines = out.trimEnd().split('\n');
    expect(lines[0]).toBe('checkout: 🔴 1 🟡 0 🟢 1');
    expect(lines[1]).toBe('other: 🔴 0 🟡 1 🟢 0');
    expect(lines.at(-1)).toBe('BLOCKED');
  });
  it('a blocking line blocks even with no red rule, shown above BLOCKED', () => {
    const out = renderSummary([{ set: set(), statuses: [] }], { blocking: ['lock broken: lock:modified:x'] });
    expect(out).toBe('checkout: 🔴 0 🟡 0 🟢 0\nlock broken: lock:modified:x\nBLOCKED\n');
  });
  it('is just OK for no specs', () => {
    expect(renderSummary([])).toBe('OK\n');
  });
  it('ends with OK otherwise', () => {
    const out = renderSummary([{ set: set(), statuses: [st('R-a-001', 'yellow')] }]);
    expect(out.trimEnd().split('\n').at(-1)).toBe('OK');
  });
  it('shows the count of superseded rules when there are any', () => {
    const out = renderSummary([
      { set: set(), statuses: [st('R-a-001', 'green')], superseded: 2 },
      { set: { ...set(), specId: 'other' }, statuses: [st('R-b-001', 'green')], superseded: 0 },
    ]);
    const lines = out.trimEnd().split('\n');
    expect(lines[0]).toBe('checkout: 🔴 0 🟡 0 🟢 1 · 2 superseded');
    expect(lines[1]).toBe('other: 🔴 0 🟡 0 🟢 1');
    expect(lines.at(-1)).toBe('OK');
  });
});

describe('renderMarkdown superseded rules', () => {
  it('lists them under ## Superseded with the newer rule ids and the reason, outside the table and counts', () => {
    const BS = String.fromCharCode(92);
    const md = renderMarkdown(set(), [st('R-a-001', 'green')], {
      superseded: [
        { rule: rule('R-old-007'), by: { rules: ['R-new-003'], reason: 'the cap is now 48' } },
        { rule: rule('R-old-002'), by: { rules: ['R-new-001', 'R-new-002'], reason: 'split | in two' } },
      ],
    });
    const lines = md.trimEnd().split('\n');
    const at = lines.indexOf('## Superseded');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1)).toEqual([
      '',
      '- R-old-002 — superseded by R-new-001, R-new-002: split ' + BS + '| in two',
      '- R-old-007 — superseded by R-new-003: the cap is now 48',
    ]);
    expect(md).toContain('🔴 0 · 🟡 0 · 🟢 1');
    expect(md).not.toContain('| R-old-007 ');
  });
  it('has no Superseded section when none are superseded', () => {
    expect(renderMarkdown(set(), [st('R-a-001', 'green')], { superseded: [] })).not.toContain('Superseded');
    expect(renderMarkdown(set(), [st('R-a-001', 'green')])).not.toContain('Superseded');
  });
});

describe('renderMarkdown property and mutation columns', () => {
  it('prints killed/covered (score) and runs/skips', () => {
    const md = renderMarkdown(
      set([rule('R-a-001')]),
      [st('R-a-001', 'green', { property: { numRuns: 100, numSkips: 0 }, mutation: { covered: 10, killed: 9, score: 0.9 } })],
    );
    expect(md).toContain('| Property | Mutation |');
    expect(md).toContain('100/0');
    expect(md).toContain('9/10 (0.90)');
  });
  it('mutation cell shows targets and (cached)', () => {
    const md = renderMarkdown(
      set([rule('R-a-001')]),
      [st('R-a-001', 'green', { mutation: { covered: 390, killed: 355, score: 355 / 390, targets: 5, cached: true } })],
    );
    expect(md).toContain('355/390 (0.91) · 5 files (cached)');
  });
  it('scoped cell shows scoped and whole scores', () => {
    const md = renderMarkdown(
      set([rule('R-a-001')]),
      [
        st('R-a-001', 'green', {
          mutation: {
            covered: 52, killed: 46, score: 46 / 52, targets: 3, scope: ['src/a.ts#f'],
            whole: { covered: 124, killed: 46, score: 46 / 124 },
          },
        }),
      ],
    );
    expect(md).toContain('46/52 (0.88) scoped · whole 46/124 (0.37) · 3 files');
  });
  it('a score from a run narrowed to the scope says scoped, with no whole score', () => {
    const md = renderMarkdown(
      set([rule('R-a-001')]),
      [st('R-a-001', 'green', { mutation: { covered: 52, killed: 46, score: 46 / 52, targets: 3, scope: ['src/a.ts#f'] } })],
    );
    expect(md).toContain('46/52 (0.88) scoped · 3 files');
    expect(md).not.toContain('whole');
  });
  it('scoped cell keeps the (cached) suffix at the end', () => {
    const md = renderMarkdown(
      set([rule('R-a-001')]),
      [
        st('R-a-001', 'green', {
          mutation: {
            covered: 52, killed: 46, score: 46 / 52, targets: 3, cached: true, scope: ['src/a.ts#f'],
            whole: { covered: 124, killed: 46, score: 46 / 124 },
          },
        }),
      ],
    );
    expect(md).toContain('46/52 (0.88) scoped · whole 46/124 (0.37) · 3 files (cached)');
  });
  it('unscoped cell has no scoped/whole text', () => {
    const md = renderMarkdown(set([rule('R-a-001')]), [st('R-a-001', 'green', { mutation: { covered: 10, killed: 9, score: 0.9 } })]);
    expect(md).not.toContain('scoped');
    expect(md).not.toContain('whole');
  });
  it('shows a dash when absent', () => {
    const md = renderMarkdown(set([rule('R-a-001')]), [st('R-a-001', 'red')]);
    expect(md).toMatch(/\| \u2014 \| \u2014 \|/);
  });
});

describe('renderMarkdown suite column', () => {
  it('rules all in main (or without a suite) render exactly as before', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green'), st('R-a-002', 'red', {}, { suite: 'main' })]);
    expect(md).toBe(
      [
        '# lemmata \u2014 checkout',
        '',
        '\ud83d\udd34 1 \u00b7 \ud83d\udfe1 0 \u00b7 \ud83d\udfe2 1',
        '',
        '| Rule | Kind | Criticality | Achieved / Target | Property | Mutation | Status | Reasons |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| R-a-002 | behavior | normal | L0 / L2 | \u2014 | \u2014 | \ud83d\udd34 red | no-evidence |',
        '| R-a-001 | behavior | normal | L2 / L2 | \u2014 | \u2014 | \ud83d\udfe2 green |  |',
        '',
      ].join('\n'),
    );
  });

  it('a rule outside main adds a Suite column to every row', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green'), st('R-a-002', 'red', {}, { suite: 'web' })]);
    const lines = md.split('\n');
    expect(lines).toContain('| Rule | Suite | Kind | Criticality | Achieved / Target | Property | Mutation | Status | Reasons |');
    expect(lines).toContain('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    expect(lines).toContain('| R-a-002 | web | behavior | normal | L0 / L2 | \u2014 | \u2014 | \ud83d\udd34 red | no-evidence |');
    expect(lines).toContain('| R-a-001 | main | behavior | normal | L2 / L2 | \u2014 | \u2014 | \ud83d\udfe2 green |  |');
  });

  it('each non-main suite with rules in the set gets a witness line; main-only sets get none', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green'), st('R-a-002', 'red', {}, { suite: 'web' }), st('R-a-003', 'green', {}, { suite: 'admin' })]);
    const lines = md.split('\n');
    expect(lines).toContain('web suite: witness meta, no runtime import guard');
    expect(lines).toContain('admin suite: witness meta, no runtime import guard');
    expect(lines.indexOf('admin suite: witness meta, no runtime import guard')).toBeLessThan(lines.indexOf('web suite: witness meta, no runtime import guard'));
    expect(renderMarkdown(set(), [st('R-a-001', 'green')])).not.toContain('suite:');
  });

  it('a guarded suite (runner: vitest) gets the witness line without the no-guard note', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green', {}, { suite: 'worker' }), st('R-a-002', 'green', {}, { suite: 'web' })], { guardedSuites: new Set(['worker']) });
    const lines = md.split('\n');
    expect(lines).toContain('worker suite: witness meta');
    expect(lines).toContain('web suite: witness meta, no runtime import guard');
  });
});

describe('suiteWitnessLine', () => {
  it('suiteWitnessLine guarded', () => {
    expect(suiteWitnessLine('worker', true)).toBe('worker suite: witness meta');
  });
  it('suiteWitnessLine unguarded', () => {
    expect(suiteWitnessLine('web', false)).toBe('web suite: witness meta, no runtime import guard');
  });
});

describe('conformance in the report', () => {
  const ok = (site: string, over: Partial<SiteState> = {}): SiteState => ({ site, state: 'ok', via: 'ran', ...over });
  const conf = (sites: SiteState[], over: Partial<ConformanceStatus> = {}): ConformanceStatus => ({ sites, failures: [], conformanceOnly: false, ...over });
  const rowOf = (md: string, id: string) => md.split('\n').find((l) => l.startsWith(`| ${id} |`)) ?? '';

  it('a conformance-only rule shows conformance instead of a level, with its sites', () => {
    const s = st('R-a-001', 'green', { achieved: 'L0', conformance: conf([ok('api'), ok('web')], { conformanceOnly: true }) });
    expect(rowOf(renderMarkdown(set(), [s]), 'R-a-001')).toContain('| conformance / L2 · sites 2/2 |');
  });

  it('a rule with tests shows its sites beside the level; a site a case names but the rule lacks is listed, not counted', () => {
    const sites = [ok('api'), ok('web', { state: 'failing' }), { site: 'wbe', state: 'error' as const, detail: 'case e3 names unknown site wbe' }];
    const s = st('R-a-001', 'red', { achieved: 'L2', reasons: ['conformance-wrong:web:e1', 'conformance-error:wbe'], conformance: conf(sites) });
    const md = renderMarkdown(set(), [s], { conformanceRules: { 'R-a-001': ['api', 'web'] } });
    expect(rowOf(md, 'R-a-001')).toContain('| L2 / L2 (not accepted) · sites 1/2 |');
    expect(md).toContain('- wbe — error: case e3 names unknown site wbe');
  });

  it('says which site got no generated inputs, and why', () => {
    const s = st('R-a-001', 'green', { achieved: 'L2', conformance: conf([ok('api'), ok('web', { noGenerated: 'it never goes offline' })]) });
    expect(renderMarkdown(set(), [s])).toContain('- web — ok (lemmata ran); no generated inputs, examples only: it never goes offline');
  });
  it('says how many open points of the spec have an input that tries them', () => {
    const s = st('R-a-001', 'green', { achieved: 'L2', conformance: conf([ok('api')], { open: { points: 2, tried: 1 } }) });
    expect(renderMarkdown(set(), [s])).toContain('The spec leaves 2 points open (see the reference function), and 1 input tries them: for the rest this result says nothing');
    const all = st('R-a-001', 'green', { achieved: 'L2', conformance: conf([ok('api')], { open: { points: 1, tried: 1 } }) });
    expect(renderMarkdown(set(), [all])).toContain('The spec leaves 1 point open (see the reference function), and 1 input tries it\n');
  });
  it('a site no example reaches does not count as conforming', () => {
    const sites = [ok('api'), ok('web', { state: 'no-cases', detail: 'no example applies to this site' })];
    const s = st('R-a-001', 'red', { achieved: 'L0', reasons: ['conformance-no-cases'], conformance: conf(sites, { conformanceOnly: true }) });
    const md = renderMarkdown(set(), [s], { conformanceRules: { 'R-a-001': ['api', 'web'] } });
    expect(rowOf(md, 'R-a-001')).toContain('| conformance / L2 · sites 1/2 |');
    expect(md).toContain('- web — no-cases (lemmata ran): no example applies to this site');
  });

  it('lists each site with how its result arrived, also for a green rule', () => {
    const sites = [ok('api', { commit: 'abc123' }), ok('ios', { via: 'reported', file: 'ci/ios.json', commit: 'def456', ageDays: 2 }), { site: 'web', state: 'missing' as const, detail: 'no file matches web/*.json' }];
    const md = renderMarkdown(set(), [st('R-a-001', 'green', { conformance: conf(sites) })]);
    const lines = md.split('\n');
    expect(lines).toContain('### R-a-001 — s');
    const at = lines.indexOf('Conformance:');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 2, at + 5)).toEqual([
      '- api — ok (lemmata ran, commit abc123)',
      '- ios — ok (self-reported ci/ios.json, commit def456, 2d ago)',
      '- web — missing: no file matches web/*.json',
    ]);
  });

  it('lists up to 10 failing cases with input, expected and what each site returned', () => {
    const failures: CaseFailure[] = Array.from({ length: 12 }, (_, i) => ({
      caseId: `e${i}`,
      input: { paid: 10, asked: i },
      expected: { value: 10 },
      bySite: { api: { outcome: 'value', value: 10 }, web: { error: 'boom|bang' }, ios: null },
    }));
    failures[0] = { caseId: 'p1', input: 'x', bySite: { api: { outcome: 'accept' }, web: { outcome: 'reject:too-long' } } };
    const md = renderMarkdown(set(), [st('R-a-001', 'red', { conformance: conf([ok('api')], { failures }) })]);
    const lines = md.split('\n');
    expect(lines).toContain('- p1 — "x" — (probe) — api: accept; web: reject:too-long');
    expect(lines).toContain('- e1 — {"paid":10,"asked":1} — value 10 — api: value 10; web: error boom' + '\\' + '|bang; ios: no result');
    expect(lines.filter((l) => /^- (e|p)\d+ — /.test(l))).toHaveLength(10);
    expect(lines).toContain('… and 2 more failing cases');
  });

  it('says how many passing sites only reported their result', () => {
    const sites = [ok('api'), ok('ios', { via: 'reported' }), ok('android', { via: 'reported', state: 'old' })];
    const md = renderMarkdown(set(), [st('R-a-001', 'yellow', { achieved: 'L2', reasons: ['conformance-old:android'], conformance: conf(sites) })]);
    expect(rowOf(md, 'R-a-001')).toContain('| L2 / L2 (not accepted) · sites 2/3 (1 self-reported) |');
    const only = st('R-a-001', 'green', { achieved: 'L0', conformance: conf([ok('ios', { via: 'reported' })], { conformanceOnly: true }) });
    expect(rowOf(renderMarkdown(set(), [only]), 'R-a-001')).toContain('| conformance / L2 · sites 1/1 (1 self-reported) |');
  });

  it('no Conformance block for a rule without sites', () => {
    expect(renderMarkdown(set(), [st('R-a-001', 'red')])).not.toContain('Conformance:');
  });
  describe('a failing sequence', () => {
    const input = { start: { open: true }, steps: [{ do: 'edit', qty: 3 }, { do: 'cancel' }, { do: 'sync' }] };
    const got = (steps: string[], end: unknown) => ({ outcome: 'value', value: { steps, end } });
    const text = (over: object): string => {
      const failure = { caseId: 'p7', input, expected: got(['accept', 'accept', 'reject:closed'], { open: false }), ...over };
      return renderMarkdown(set(), [{ ...st('R-a-001', 'red'), conformance: { sites: [], failures: [failure], conformanceOnly: true } } as never]);
    };
    it('is told step by step, up to the first one a site answered otherwise', () => {
      expect(text({ bySite: { ios: got(['accept', 'accept', 'accept'], { open: true }), web: got(['accept', 'accept', 'reject:closed'], { open: false }) }, sequence: { step: 2, end: [], broken: {} } })).toContain([
        '- p7 — differs at step 3 of 3 — start {"open":true}',
        '  1. {"do":"edit","qty":3} — accept',
        '  2. {"do":"cancel"} — accept',
        '  3. {"do":"sync"} — expected reject:closed — ios: accept; web: reject:closed',
      ].join('\n'));
    });
    it('says so when a site gave no answer for the step, or only the end differs', () => {
      expect(text({ bySite: { ios: got(['accept'], {}) }, sequence: { step: 1, end: [], broken: {} }, fresh: true })).toContain('  2. {"do":"cancel"} — expected accept — ios: no answer\n  (new input; add it as an example to keep it)');
      const end = text({ bySite: { ios: got(['accept', 'accept', 'reject:closed'], { open: true, by: 'x' }) }, sequence: { step: null, end: ['open', 'by'], broken: {} } });
      expect(end).toContain('- p7 — only the end differs (open, by) — start {"open":true}');
      expect(end).toContain('  3. {"do":"sync"} — reject:closed\n  - end: expected {"open":false} — ios: {"open":true,"by":"x"}');
      expect(text({ bySite: { ios: got(['accept', 'accept', 'reject:closed'], 7) }, sequence: { step: null, end: ['end'], broken: {} } })).toContain('- p7 — only the end differs — start');
    });
    it('without an expected answer shows what each site said', () => {
      expect(text({ expected: undefined, bySite: { ios: got(['accept', 'accept'], {}), web: got(['accept', 'reject'], {}) }, sequence: { step: 1, end: [], broken: {} } })).toContain('  1. {"do":"edit","qty":3}\n  2. {"do":"cancel"} — ios: accept; web: reject');
    });
    it('a site with no answer to compare has a line of its own, beside those that have one', () => {
      const broken = { ios: 'error step 2: boom' };
      expect(text({ bySite: { ios: { error: 'step 2: boom' }, web: got(['accept', 'accept', 'reject:closed'], { open: false }) }, sequence: { step: null, end: [], broken } })).toContain('- p7 — no answer to compare from ios — start {"open":true}\n  - ios: error step 2: boom\n');
      const both = text({ bySite: { ios: { error: 'step 2: boom' }, web: got(['reject', 'accept', 'accept'], {}) }, sequence: { step: 0, end: [], broken } });
      expect(both).toContain('- p7 — differs at step 1 of 3 — start {"open":true}\n  1. {"do":"edit","qty":3} — expected accept — web: reject\n  - ios: error step 2: boom\n');
    });
    it('shows an answer that is no text, cuts long ones, and says when there are more answers than steps', () => {
      expect(text({ bySite: { ios: got([42 as never, 'accept'], {}) }, sequence: { step: 0, end: [], broken: {} } })).toContain('expected accept — ios: 42 (not a text)');
      const long = text({ bySite: { ios: got(['x'.repeat(5000)], {}) }, sequence: { step: 0, end: [], broken: {} } });
      expect(long).toContain(`ios: ${'x'.repeat(120)}...`);
      expect(long).not.toContain('x'.repeat(121));
      expect(text({ bySite: { ios: { error: 'y'.repeat(5000) } }, sequence: { step: null, end: [], broken: { ios: `error ${'y'.repeat(5000)}` } } })).not.toContain('y'.repeat(121));
      expect(text({ bySite: { ios: got(['accept', 'accept', 'reject:closed', 'accept'], {}) }, sequence: { step: 3, end: [], broken: {} } })).toContain('- p7 — more answers than the 3 steps — start {"open":true}');
    });
  });
});

describe('renderSummary conformance line', () => {
  it('counts the rules with sites and those failing, above OK', () => {
    const conf: ConformanceStatus = { sites: [], failures: [], conformanceOnly: false };
    const out = renderSummary([
      {
        set: set(),
        statuses: [
          st('R-a-001', 'green', { conformance: conf }),
          st('R-a-002', 'yellow', { reasons: ['conformance-missing:ios'], conformance: conf }),
          st('R-a-003', 'yellow'),
        ],
      },
    ]);
    expect(out.trimEnd().split('\n').slice(-2)).toEqual(['conformance: 2 rules, 1 failing', 'OK']);
  });
  it('counts the passing sites that were self-reported', () => {
    const site = (s: string, via: 'ran' | 'reported', state: SiteState['state'] = 'ok'): SiteState => ({ site: s, state, via });
    const conf = (sites: SiteState[]): ConformanceStatus => ({ sites, failures: [], conformanceOnly: false });
    const out = renderSummary([
      {
        set: set(),
        statuses: [
          st('R-a-001', 'green', { conformance: conf([site('api', 'ran'), site('ios', 'reported')]) }),
          st('R-a-002', 'green', { conformance: conf([site('ios', 'reported'), site('web', 'reported', 'old')]) }),
        ],
      },
    ]);
    expect(out).toContain('conformance: 2 rules, 0 failing, 2 passing sites self-reported\n');
    const one = renderSummary([{ set: set(), statuses: [st('R-a-001', 'green', { conformance: conf([site('ios', 'reported')]) })] }]);
    expect(one).toContain('conformance: 1 rule, 0 failing, 1 passing site self-reported\n');
  });
  it('no line when no rule has sites', () => {
    expect(renderSummary([{ set: set(), statuses: [st('R-a-001', 'green')] }])).not.toContain('conformance:');
  });
});

describe('assumptions', () => {
  const assumed = (id: string, over: Partial<Rule> = {}): RuleStatus =>
    st(id, 'assumed', { reasons: ['assumption'] }, { kind: 'external-contract', source: { file: 'docs/pay.md', line: 41 }, ...over });

  it('are counted in the header and listed apart from the graded rules', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green'), assumed('R-a-003', { kind: 'global' }), assumed('R-a-002', { criticality: 'money', statement: 'The API must return a|b' })]);
    expect(md).toContain('🔴 0 · 🟡 0 · 🟢 1 · ⚪ 2 assumed');
    expect(md).not.toContain('| R-a-002 |');
    expect(md).toContain(
      [
        '## Assumptions (not checked)',
        '',
        '- R-a-002 (external-contract, money) — The API must return a\\|b — docs/pay.md:41',
        '- R-a-003 (global, normal) — s — docs/pay.md:41',
      ].join('\n'),
    );
  });
  it('show a reason besides the assumption itself', () => {
    const md = renderMarkdown(set(), [{ ...assumed('R-a-002'), reasons: ['assumption', 'superseded-by-missing'] }]);
    expect(md).toContain('docs/pay.md:41 — superseded-by-missing');
  });
  it('leave a report without them as it was', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green')]);
    expect(md).toContain('🔴 0 · 🟡 0 · 🟢 1\n');
    expect(md).not.toMatch(/assum|relies on/i);
  });
  it('are named on the last summary line when the run is OK', () => {
    const out = renderSummary([
      { set: set(), statuses: [st('R-a-001', 'green'), assumed('R-a-002', { criticality: 'money' }), assumed('R-a-003')] },
      { set: { ...set(), specId: 'other' }, statuses: [assumed('R-b-001')] },
    ]);
    const lines = out.trimEnd().split('\n');
    expect(lines[0]).toBe('checkout: 🔴 0 🟡 0 🟢 1 ⚪ 2 assumed');
    expect(lines[1]).toBe('other: 🔴 0 🟡 0 🟢 0 ⚪ 1 assumed');
    expect(lines.at(-1)).toBe('OK (3 rules assumed, not checked: 1 money, 2 normal)');
  });
  it('do not change BLOCKED', () => {
    expect(renderSummary([{ set: set(), statuses: [st('R-a-001', 'red'), assumed('R-a-002')] }]).trimEnd().split('\n').at(-1)).toBe('BLOCKED');
  });
  it('the report lists what the result relies on', () => {
    const md = renderMarkdown(set(), [st('R-a-001', 'green')], { reliesOn: ['2 approved findings', 'a <b> | c'] });
    expect(md).toContain('## This result also relies on\n\n- 2 approved findings\n- a &lt;b> \\| c\n');
    expect(renderMarkdown(set(), [], { reliesOn: [] })).not.toContain('relies on');
  });
});
