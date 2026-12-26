import type { RuleStatus } from '../grade/grade.js';

/** What a run took on trust; each field that applies becomes one line of `## This result also relies on`. */
export type RelianceFacts = {
  /** The graded rules of the report's own set: site results and cached scores are counted from these. */
  statuses: readonly RuleStatus[];
  /** Findings in reached modules that the lock approved. */
  approvedFindings: number;
  buildOutputs: readonly string[];
  allowBuiltins: readonly string[];
  /** Evidence that would run under Node's permission model ran without it (this Node has none). */
  unrestricted: boolean;
  /** The set's suites whose witness is attributed by stack caller only. */
  metaSuites: readonly string[];
  /** The set's suites that run without the runtime import guard. */
  unguardedSuites: readonly string[];
  mutationSkipped: boolean;
};

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function reliesOn(f: RelianceFacts): string[] {
  const reported = f.statuses.flatMap((s) => s.conformance?.sites ?? []).filter((x) => x.state === 'ok' && x.via === 'reported').length;
  const examplesOnly = f.statuses.flatMap((s) => s.conformance?.sites ?? []).filter((x) => x.state === 'ok' && x.noGenerated !== undefined).length;
  const references = f.statuses.filter((s) => s.conformance?.reference !== undefined).length;
  const proofs = f.statuses.filter((s) => s.proof?.state === 'proved').length;
  const cached = f.statuses.filter((s) => s.mutation?.cached && !s.mutation.unavailable).length; // a cached timeout is no score
  return [
    ...(reported > 0 ? [`${plural(reported, 'self-reported site result', 'self-reported site results')}: lemmata did not run that code`] : []),
    ...(examplesOnly > 0 ? [`${plural(examplesOnly, 'site result from examples alone', 'site results from examples alone')}: generated inputs are not given or show nothing there`] : []),
    ...(references > 0 ? [`reference functions reviewed when locked: ${plural(references, 'rule', 'rules')}`] : []),
    ...(proofs > 0 ? [`proofs by Z3 of code read by lemmata: ${plural(proofs, 'rule', 'rules')}`] : []),
    ...(f.approvedFindings > 0 ? [`${plural(f.approvedFindings, 'approved finding', 'approved findings')} in modules this run's tests reach, reviewed when locked`] : []),
    ...(f.buildOutputs.length > 0 ? [`generated files that are not scanned (verify.buildOutputs): ${f.buildOutputs.join(', ')}`] : []),
    ...(f.allowBuiltins.length > 0 ? [`Node builtins allowed by config (evidence.allowBuiltins): ${f.allowBuiltins.join(', ')}`] : []),
    ...(f.unrestricted ? ["evidence ran without Node's permission model"] : []),
    ...(f.metaSuites.length > 0 ? [`witness attributed by stack caller only (meta) in suite: ${f.metaSuites.join(', ')}`] : []),
    ...(f.unguardedSuites.length > 0 ? [`no runtime import guard in suite: ${f.unguardedSuites.join(', ')}`] : []),
    ...(cached > 0 ? [`${plural(cached, 'mutation score', 'mutation scores')} from the cache, not from this run`] : []),
    ...(f.mutationSkipped ? ['mutation testing was skipped in this run'] : []),
  ];
}
