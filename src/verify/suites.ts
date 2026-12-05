import type { RunResult } from '../adapters/types.js';
import { gradeRules, type GradeInput, type RuleStatus } from '../grade/grade.js';
import type { Rule } from '../rules/schema.js';
import { MAIN_SUITE, type Suite } from '../suites.js';
import { mutationCandidates, posix } from './phases.js';

export const emptyRun = (): RunResult => ({ outcomes: [], witnessed: new Map(), runErrors: [], loadFailures: [], properties: new Map() });

/** Reason on a rule that would need a mutation score but sits in a suite that has no mutation runner. */
export const suiteMutationReason = (suite: Suite): string => `mutation: not available in the ${suite.name} suite`;

/**
 * Grade each suite's rules against that suite's own run (cheats, lock and broken files are shared) and
 * return the statuses in the original rule order. `mutationRequested`: the caller asked for the mutation
 * phase, so rules of a suite without mutation that would be candidates carry `suiteMutationReason`.
 */
export function gradeSuites(
  input: Omit<GradeInput, 'run'> & {
    suites: Suite[];
    runs: Map<string, RunResult>;
    suiteOf: (rule: Rule) => Suite;
    mutationRequested: boolean;
  },
): RuleStatus[] {
  const { rules, suites, runs, suiteOf } = input;
  const out: RuleStatus[] = new Array<RuleStatus>(rules.length);
  for (const suite of suites) {
    const idx = rules.flatMap((r, i) => (suiteOf(r).name === suite.name ? [i] : []));
    if (idx.length === 0) continue;
    const run = runs.get(suite.name) ?? emptyRun();
    // A cheat naming no rule in a test file another suite ran belongs to that file's tests, not to this
    // suite's rules: without this it would look unattributable here and taint every rule of this suite.
    const elsewhere = new Set(
      [...runs].filter(([name]) => name !== suite.name).flatMap(([, r]) => r.outcomes.map((o) => posix(o.file))),
    );
    const cheats = input.cheats.filter((c) => c.ruleIds.length > 0 || !elsewhere.has(posix(c.file)));
    const statuses = gradeRules({ ...input, rules: idx.map((i) => rules[i]!), run, cheats });
    if (input.mutationRequested && suite.name !== MAIN_SUITE && !suite.mutation) {
      const candidates = new Set(mutationCandidates(statuses));
      for (const s of statuses) if (candidates.has(s.rule.id)) s.reasons.push(suiteMutationReason(suite));
    }
    statuses.forEach((s, k) => (out[idx[k]!] = s));
  }
  return out;
}
