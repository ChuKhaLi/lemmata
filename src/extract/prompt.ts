import type { Rule } from '../rules/schema.js';
import type { Suite } from '../suites.js';

export const EXTRACT_SYSTEM = `You turn a software design spec into a list of checkable rules.

Rules for the output:
- One rule per checkable requirement. Skip goals, background, non-goals and anything that cannot be checked by running code.
- "statement" has the form "<subject> must/never <behavior> [when <condition>]".
- Keep every concrete detail of the spec sentence in the statement: each number with its unit, each named value, and every item of an enumeration. When a sentence lists items (for example the props in a kit, the fields of an interface, the allowed states), name all of them, or make one rule per item. Never summarise a list as "common items" or "the usual states".
- Keep every condition of the spec sentence ("if ... then ...", "only when", "unless", "as today") in the statement's "when" part, verbatim in meaning. Never turn a conditional requirement into an unconditional one (for example "if suggestion is cap-checked, cover reads are too" must not become "cover reads must be cap-checked").
- Requirements about code structure are rules too, with kind "structure": the shape of an interface (its methods), which module owns a responsibility, or which layer may call which (for example "adapters only translate data; one shared engine does the HTTP calls").
- "quote" is copied verbatim from the cited spec line (a contiguous fragment of that single line). "line" is that line's number as shown in the numbered spec.
- "witness" describes a concrete input where the rule's condition actually occurs (for example "a request with 37 covers"), so a test can trigger the rule.
- Every unmeasurable phrase in the requirement (for example "fast", "reasonable", "large") goes in "vague", with a question that asks for a number or threshold.
- "criticality": "money" for anything that spends money or calls a paid API; "security" for authentication, authorization and secrets; "data-loss" for anything that can delete or corrupt stored data; otherwise "normal".
- "kind" is the best fit among the allowed values. Use kind "external-contract" only for an assumption about a system outside this repository (a third-party API, a paid model, a database engine, a tool the code calls): what it accepts or returns. Use kind "global" only for a project-wide principle that no single piece of code implements. The repository's own routes, endpoints, API responses, feature flags and config are "behavior" (or "data", "limit", "flow", "structure"), even when the spec describes them as an API contract. No evidence test is ever written for "external-contract" or "global" rules.
- You are given the existing rules with their ids. Set "existingId" to an existing rule's id only when the requirement is the same one (even if reworded); otherwise null. Never invent ids.
- When you set "existingId" and the requirement's meaning is unchanged, copy the existing statement verbatim (character for character); reword it only when the spec now says something different, because any change to a locked rule needs human approval.
- In that case also copy the existing witness verbatim (shown under the rule as "witness:"); write a new witness only when the requirement changed or the rule had none.
- When several test suites are listed, set "suite" to the one whose description fits how the rule can be checked; otherwise omit it.`;

export function extractUser(numberedSpec: string, existing: Rule[], suites: Suite[] = []): string {
  const known = existing.length
    ? existing.map((r) => `${r.id}: ${r.statement}${r.witness ? `\n  witness: ${r.witness}` : ''}`).join('\n')
    : '(none)';
  const listed =
    suites.length > 1
      ? `Test suites (name: description):\n${suites.map((s) => `${s.name}: ${s.description || '(the default suite)'}`).join('\n')}\n\n`
      : '';
  return `${listed}Existing rules:\n${known}\n\nSpec (each line prefixed with its number):\n${numberedSpec}`;
}
