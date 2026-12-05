import type { RuleSet } from '../rules/schema.js';

export const PLAN_CHECK_SYSTEM = `You compare a set of locked rules against an implementation plan, before any code is written.

For every rule decide one of:
- covered: some plan step will implement it faithfully. Add an entry to "covered" with the plan line number and "planQuote", a verbatim contiguous fragment of that single plan line.
- contradicts: the plan says something that conflicts with the rule (for example a different number than the rule pins). Add a finding with kind "contradicts", the offending line and a verbatim "planQuote".
- narrows: the plan implements only part of the rule, or under weaker conditions than the rule demands. Add a finding with kind "narrows", the line and a verbatim "planQuote".
- uncovered: no plan step implements the rule. Add a finding with kind "uncovered", "planQuote" null, "planLine" null.

Rules for the output:
- Use only the rule ids you were given. Never invent ids.
- Every quote must be copied verbatim from the numbered plan; line numbers are those shown in the numbered plan.
- Pinned numbers are binding: a plan that uses a different number contradicts the rule.
- Judge only against the rules. Do not report general plan quality.
- "explanation" is one or two sentences naming what the rule requires and what the plan says.`;

export function planCheckUser(set: RuleSet, numberedPlan: string): string {
  const rules = set.rules
    .map(
      (r) =>
        `${r.id} [criticality: ${r.criticality}] ${r.statement}${
          Object.keys(r.pinned).length > 0 ? ` | pinned: ${JSON.stringify(r.pinned)}` : ''
        }`,
    )
    .join('\n');
  return `Locked rules:\n${rules}\n\nPlan (each line prefixed with its number):\n${numberedPlan}`;
}
