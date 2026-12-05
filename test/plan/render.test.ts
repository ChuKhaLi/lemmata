import { describe, expect, it } from 'vitest';
import type { PlanFinding } from '../../src/plan/check.js';
import { renderPlanReport } from '../../src/plan/render.js';
import type { Rule, RuleSet } from '../../src/rules/schema.js';

const rule = (id: string): Rule => ({
  id,
  statement: 's',
  source: { file: 'f', line: 1 },
  kind: 'limit',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
});
const set: RuleSet = { spec: 'f', specId: 'x', rules: [] };
const plan = { path: 'docs/superpowers/plans/p.md', specPath: null, lines: [] };
const f = (id: string, color: PlanFinding['color'], o: Partial<PlanFinding> = {}): PlanFinding => ({
  rule: rule(id),
  kind: 'narrows',
  planLine: 3,
  explanation: 'e',
  color,
  ...o,
});

describe('renderPlanReport', () => {
  const md = renderPlanReport(plan, set, {
    findings: [
      f('R-x-003', 'yellow'),
      f('R-x-002', 'red', { explanation: 'a | b' }),
      f('R-x-001', 'red', { planLine: null, kind: 'uncovered' }),
    ],
    covered: ['R-x-004', 'R-x-005'],
  });

  it('has title, counts and table header', () => {
    expect(md).toContain('# lemmata plan check — docs/superpowers/plans/p.md');
    expect(md).toContain('🔴 2 · 🟡 1 · 🟢 2 covered');
    expect(md).toContain('| Rule | Finding | Plan line | Explanation |');
  });

  it('lists red rows before yellow, each by rule id', () => {
    const ids = md.split('\n').filter((l) => l.startsWith('| R-x-')).map((l) => l.split(' ')[1]);
    expect(ids).toEqual(['R-x-001', 'R-x-002', 'R-x-003']);
  });

  it('lists covered ids on one line and escapes pipes', () => {
    expect(md).toContain('Covered: R-x-004, R-x-005');
    expect(md).toContain('a \\| b');
  });
});
