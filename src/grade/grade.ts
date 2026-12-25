import type { Config } from '../config.js';
import type { ConformanceStatus } from '../conformance/grade.js';
import type { Cheat } from '../evidence/cheats.js';
import type { LockViolation } from '../lock/lock.js';
import type { RunResult, TestOutcome } from '../adapters/types.js';
import type { MutationScore } from '../evidence/mutation.js';
import { chainMatches, samePath, topFunctionCounts } from '../evidence/scope.js';
import type { ProofStatus } from '../proof/verify.js';
import { NO_EVIDENCE_KINDS, type Level, type Rule } from '../rules/schema.js';

export type BrokenFile = {
  file: string;
  reason: 'type-error' | 'evidence-load-failed';
  /** file:line */
  detail: string;
  ruleIds: string[];
};

/** assumed: nothing checks the rule and nothing is meant to (see `isAssumption`); not green, and it does not block. */
export type Color = 'red' | 'yellow' | 'green' | 'assumed';
export type RuleStatus = {
  rule: Rule;
  /** Evidence level reached. May be L2 while color is red (lock violation / not-locked / cheat color forcing). */
  achieved: Level;
  color: Color;
  reasons: string[];
  tests: TestOutcome[];
  property: { numRuns: number; numSkips: number } | null;
  mutation: MutationScore | null;
  /** The cheats that turned the rule red (paths normalized), for the report's per-rule detail; absent when none. */
  cheats?: Cheat[];
  /** The rule's sites and failing cases; absent when the rule has no registered sites. */
  conformance?: ConformanceStatus;
  /** What came of proving the rule's linked function; absent when the rule has no link. */
  proof?: ProofStatus;
  /** Proved, but with fewer covered mutants than this minimum. not: why the proof does not make up for that; absent when it does. */
  fewMutants?: { minimum: number; not?: string };
};

export type GradeInput = {
  rules: Rule[];
  run: RunResult;
  /** cheat.file and outcome.file should both be repo-relative posix paths (normalized defensively here). */
  cheats: Cheat[];
  lock: LockViolation[] | 'missing';
  config: Config;
  /** Evidence files that failed typecheck or load. A file naming no rule taints every rule. */
  broken: BrokenFile[];
  /** null = mutation phase not run (L3 is then never reached). */
  mutation: Map<string, MutationScore> | null;
  /**
   * Evidence files the scan saw but verify did not run because every rule they name is superseded. A cheat naming no
   * rule in one of them belongs to that file alone: it is not an orphan.
   */
  skipped?: ReadonlySet<string>;
  /**
   * Rule ids any evidence file names, whatever suite it is in and whether or not a test of it reported. A rule named
   * there has evidence that did not count, which is a gap; only a rule nobody wrote evidence for can be an assumption.
   */
  named?: ReadonlySet<string>;
  /** Proofs by rule id; absent when this run does none (invert). */
  proofs?: ReadonlyMap<string, ProofStatus>;
};

const norm = (p: string): string => p.replaceAll('\\', '/').replace(/^(\.\/)+/, '');

const LEVEL_ORDER: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];
/** The one reason of a rule colored `assumed`; it stands where `no-evidence` would. */
export const ASSUMPTION = 'assumption';

/**
 * A rule of a kind no evidence is written for, with nothing else checking it. One with sites in the config is not an
 * assumption even in a run that does not collect them (invert), so its state never depends on who called verify.
 */
const isAssumption = (rule: Rule, tests: readonly TestOutcome[], config: Config, named: ReadonlySet<string> | undefined): boolean => {
  const sites = config.conformance?.rules;
  return NO_EVIDENCE_KINDS.has(rule.kind) && tests.length === 0 && !named?.has(rule.id) && !(sites && Object.hasOwn(sites, rule.id) && sites[rule.id]!.length > 0);
};

const were = (n: number): string => (n === 1 ? 'was' : 'were');
/**
 * Why a proof does not make up for few mutants, or null when it does. The tests must still show that they check what was
 * proved: every function the proof followed was mutated where they reach it, all of that was killed, and nothing was hidden.
 */
function notMadeUp(m: MutationScore, proof: ProofStatus): string | null {
  if (m.killed < m.covered) return `${m.covered - m.killed} of them ${were(m.covered - m.killed)} not killed by this rule's tests`;
  if (proof.fn === null || proof.followed.length === 0) return 'the linked function is not known';
  if (m.disabled?.length) return `${m.disabled.join(', ')} switches mutants off with a Stryker disable comment`;
  if (proof.casts.length > 0) return `${proof.casts.join(', ')} has code inside a type assertion, where no faults are planted`;
  for (const id of proof.followed) {
    const [file, name] = [id.slice(0, id.lastIndexOf('#')), id.slice(id.lastIndexOf('#') + 1)];
    if (name === 'default') return `the default export of ${file} has no name, so its mutants cannot be told from others`;
    if (proof.twice.includes(id)) return `${file} has more than one ${name}, so their mutants cannot be told apart`;
    if (!m.files?.some((f) => samePath(f, file))) return `${name} is in ${file}, which gets no mutants for this rule: only files its tests import do`;
    // A cached whole-target run knows more than a run narrowed to the scope: both must give the same answer.
    if (m.scope && !m.scope.some((e) => chainMatches(file, [name], e))) return `${name} is outside the rule's scope`;
    const { covered, killed } = topFunctionCounts(m.byFunction ?? {}, file, name);
    if (covered === 0) return `no mutant inside ${name} counts: this rule's tests reach none, or it has none`;
    if (killed < covered) return `${covered - killed} mutant${covered - killed === 1 ? '' : 's'} inside ${name} ${were(covered - killed)} not killed by this rule's tests`;
  }
  return null;
}

const MAX_REASON = 200;
const clipped = (s: string): string => (s.length > MAX_REASON ? `${s.slice(0, MAX_REASON)}...` : s);

/** What a proof means for a rule: why its code is wrong, or why it stays below L4. */
function proofReason(p: ProofStatus | undefined, target: Level): string | null {
  if (p?.state === 'wrong') {
    const input = p.proof?.result === 'wrong' ? JSON.stringify(p.proof.input) : (p.proof?.failedCases[0]?.id ?? '');
    return `proof-wrong:${clipped(input)}`;
  }
  if (target !== 'L4' || p?.state === 'proved') return null;
  return p ? `proof-${p.state}:${clipped(p.why ?? '')}` : 'proof-missing';
}

const EVIDENCE_GAPS = ['no-evidence', 'test-failed', 'test-skipped', 'witness-not-hit'];
const rank = (l: Level): number => LEVEL_ORDER.indexOf(l);

/**
 * Pure. Never returns green unless achieved >= target_level, there is no cheat,
 * the lock is present and clean, and no proof found the code wrong.
 */
export function gradeRules(input: GradeInput): RuleStatus[] {
  const { run, lock, config } = input;
  const outcomeFiles = new Set(run.outcomes.map((o) => norm(o.file)));
  const cheats = input.cheats.map((c) => ({ ...c, file: norm(c.file) }));
  const skipped = new Set([...(input.skipped ?? [])].map(norm));
  // A cheat naming no rule and sitting in no known test file cannot be attributed: it taints every rule.
  const orphan = (c: Cheat): boolean => c.ruleIds.length === 0 && !outcomeFiles.has(c.file) && !skipped.has(c.file);
  return input.rules.map((rule): RuleStatus => {
    const tests = run.outcomes.filter((o) => o.ruleIds.includes(rule.id));
    const testFiles = new Set(tests.map((o) => norm(o.file)));
    const reasons: string[] = [];

    let achieved: Level = 'L0';
    if (tests.length === 0) {
      reasons.push('no-evidence');
    } else {
      if (tests.some((o) => o.status === 'fail')) reasons.push('test-failed');
      if (tests.some((o) => o.status === 'skip')) reasons.push('test-skipped');
      if (tests.every((o) => o.status === 'pass')) {
        // Only a witness called from one of this rule's own test files counts.
        if ([...(run.witnessed.get(rule.id) ?? [])].some((f) => testFiles.has(norm(f)))) achieved = 'L2';
        else reasons.push('witness-not-hit');
      }
    }

    let forcedRed = false;

    const ruleCheats = cheats.filter((c) => c.ruleIds.includes(rule.id) || testFiles.has(c.file) || orphan(c));
    if (ruleCheats.length > 0) {
      achieved = 'L0';
      forcedRed = true;
      reasons.push(...[...new Set(ruleCheats.map((c) => `cheat:${c.code}${c.detail === undefined ? '' : `(${c.detail})`}`))].sort());
    }

    if (lock === 'missing') {
      forcedRed = true;
      reasons.push('not-locked');
    } else if (lock.length > 0) {
      // Every violation turns every rule red: own set file / own tests / other protected
      // files all invalidate the evidence base. Fail closed.
      forcedRed = true;
      reasons.push(...[...new Set(lock.map((v) => `lock:${v.change}:${v.path}`))].sort());
    }

    if (run.runErrors.length > 0) {
      // An unhandled error anywhere in the run invalidates every outcome. Fail closed.
      forcedRed = true;
      reasons.push('run-error');
    }

    const ruleBroken = input.broken.filter((b) => b.ruleIds.length === 0 || b.ruleIds.includes(rule.id));
    if (ruleBroken.length > 0) {
      achieved = 'L0';
      forcedRed = true;
      reasons.push(...[...new Set(ruleBroken.map((b) => `${b.reason}:${b.detail}`))].sort());
    }

    // Likewise only property runs recorded from this rule's own test files.
    const own = [...(run.properties.get(rule.id) ?? [])].filter(([file]) => testFiles.has(norm(file)));
    const property =
      own.length === 0
        ? null
        : own.reduce((a, [, p]) => ({ numRuns: a.numRuns + p.numRuns, numSkips: a.numSkips + p.numSkips }), {
            numRuns: 0,
            numSkips: 0,
          });
    const mutation = input.mutation?.get(rule.id) ?? null;
    const proof = input.proofs?.get(rule.id);
    const minimum = config.verify.mutationMinMutants;
    // The minimum is there because a few killed mutants say little about the tests. A proof does not rest on the tests, so
    // it makes up for the number, but for no survivor.
    const few = proof?.state === 'proved' && mutation !== null && !mutation.unavailable && mutation.covered >= 1 && mutation.covered < minimum;
    const not = few ? notMadeUp(mutation, proof) : null;
    const madeUp = few && not === null;
    if (achieved === 'L2') {
      const total = property ? property.numRuns + property.numSkips : 0;
      const propertyOk =
        property !== null && property.numRuns >= 1 && property.numSkips / total <= config.maxPropertySkipRatio;
      const mutationOk =
        mutation !== null && !mutation.unavailable && !mutation.staleScope?.length && mutation.covered >= 1 &&
        (madeUp || (mutation.covered >= minimum && mutation.score >= config.mutationThreshold));
      if (propertyOk && mutationOk) {
        achieved = 'L3';
      } else if (rank(rule.target_level) >= rank('L3')) {
        if (property === null) reasons.push('no-property');
        else if (!propertyOk) reasons.push('property-filtered');
        if (input.mutation !== null && input.mutation.has(rule.id)) {
          if (mutation?.unavailable) reasons.push(`mutation-unavailable:${mutation.unavailable}`);
          else if (mutation?.staleScope?.length) reasons.push(`mutation-scope-stale:${mutation.staleScope.join(',')}`);
          else if (mutation === null || mutation.covered < 1) reasons.push('mutation-no-covered-mutants');
          else if (mutation.covered < minimum && !madeUp)
            reasons.push(`mutation-too-few-mutants:${mutation.covered}`);
          else if (!madeUp && mutation.score < config.mutationThreshold)
            // Round down so a score just under the threshold never prints as the threshold itself.
            reasons.push(`mutation-below-threshold:${(Math.floor(mutation.score * 100) / 100).toFixed(2)}`);
        } else if (input.mutation === null && propertyOk) {
          // Only mutation stands between the rule and L3, and no mutation ran (verify --no-mutation).
          reasons.push('mutation-not-run');
        }
      }
    }

    // L4 is L3 and a proof; code a proof found wrong is wrong at any target.
    if (achieved === 'L3' && proof?.state === 'proved') achieved = 'L4';
    const said = input.proofs && (proof || achieved === 'L3') ? proofReason(proof, rule.target_level) : null;
    if (said !== null) reasons.push(said);

    let color: Color;
    if (forcedRed) color = 'red';
    else if (!proof && isAssumption(rule, tests, config, input.named)) {
      color = 'assumed';
      reasons.splice(reasons.indexOf('no-evidence'), 1, ASSUMPTION);
    } else if (
      !reasons.some((r) => EVIDENCE_GAPS.includes(r)) &&
      proof?.state !== 'wrong' &&
      rank(achieved) >= Math.max(rank(rule.target_level), rank('L2'))
    )
      color = 'green';
    else if (config.blockOn.includes(rule.criticality)) color = 'red';
    else color = 'yellow';

    return {
      rule,
      achieved,
      color,
      reasons: [...new Set(reasons)],
      tests,
      property,
      mutation,
      ...(ruleCheats.length > 0 ? { cheats: ruleCheats } : {}),
      ...(proof ? { proof } : {}),
      ...(few && (not !== null || achieved === 'L4') ? { fewMutants: { minimum, ...(not === null ? {} : { not }) } } : {}),
    };
  });
}
