import type { RuleSet } from '../rules/schema.js';
import { esc } from '../report/render.js';
import type { PlanDoc } from '../specs/types.js';
import type { PlanResult } from './check.js';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function renderPlanReport(plan: PlanDoc, _set: RuleSet, r: PlanResult): string {
  const red = r.findings.filter((f) => f.color === 'red');
  const yellow = r.findings.filter((f) => f.color === 'yellow');
  const rows = [
    ...red.sort((a, b) => cmp(a.rule.id, b.rule.id)),
    ...yellow.sort((a, b) => cmp(a.rule.id, b.rule.id)),
  ];
  const lines = [
    `# lemmata plan check — ${esc(plan.path)}`,
    '',
    `🔴 ${red.length} · 🟡 ${yellow.length} · 🟢 ${r.covered.length} covered`,
    '',
    '| Rule | Finding | Plan line | Explanation |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      (f) => `| ${esc(f.rule.id)} | ${f.kind} | ${f.planLine ?? '—'} | ${esc(f.explanation)} |`,
    ),
    '',
    `Covered: ${r.covered.length > 0 ? r.covered.map(esc).join(', ') : 'none'}`,
  ];
  return lines.join('\n') + '\n';
}
