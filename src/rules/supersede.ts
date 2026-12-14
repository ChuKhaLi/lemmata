import type { Rule, RuleSet, SupersededBy } from './schema.js';

const DATE_IN_NAME = /^(\d{4}-\d{2}-\d{2})/;

/** The `YYYY-MM-DD` at the start of a spec's file name, or null when it has none. */
export function specDate(specPath: string): string | null {
  const name = specPath.split(/[\\/]/).pop() ?? specPath;
  return DATE_IN_NAME.exec(name)?.[1] ?? null;
}

/** Both specs are dated and `older` is strictly earlier. */
export function isOlderSpec(older: string, newer: string): boolean {
  const a = specDate(older);
  const b = specDate(newer);
  return a !== null && b !== null && a < b;
}

/** Keys of `SupersedeState`: a marker belongs to the rule of its own set, never to a same-id rule of another set. */
export const ruleKey = (specId: string, id: string): string => `${specId}\u0000${id}`;

export type SupersedeState = { superseded: Map<string, SupersededBy>; dangling: Set<string> };

/** A marked rule is superseded when every rule it names exists in some set; otherwise its marker dangles. */
export function supersedeState(sets: RuleSet[]): SupersedeState {
  const ids = new Set(sets.flatMap((s) => s.rules.map((r) => r.id)));
  const superseded = new Map<string, SupersededBy>();
  const dangling = new Set<string>();
  for (const set of sets) {
    for (const r of set.rules) {
      if (!r.supersededBy) continue;
      if (r.supersededBy.rules.every((id) => ids.has(id))) superseded.set(ruleKey(set.specId, r.id), r.supersededBy);
      else dangling.add(ruleKey(set.specId, r.id));
    }
  }
  return { superseded, dangling };
}

export const isSuperseded = (state: SupersedeState, specId: string, id: string): boolean => state.superseded.has(ruleKey(specId, id));

/** The rules of a set that are still graded. */
export function activeRules(set: RuleSet, state: SupersedeState): Rule[] {
  return set.rules.filter((r) => !isSuperseded(state, set.specId, r.id));
}
