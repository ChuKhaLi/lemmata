import { scopedCounts, staleScopeEntries, survivorInScope, type FunctionCounts } from './scope.js';
import type { SurvivorRecord, UnreachedPlace } from './survivors.js';
import type { Mutant } from '../adapters/types.js';

/**
 * `targets`: size of the rule's direct-target set. `unavailable`: mutation testing could not run for this reason; the
 * rule cannot reach L3. With a `scope` (the rule's locked `file#name` entries) `covered`/`killed`/`score` and
 * `survivors` are those of the scoped functions; `whole` holds the whole-target numbers, `staleScope` the entries that
 * select nothing and cannot, `outOfScope` the survivors left out.
 */
export type MutationScore = {
  covered: number;
  killed: number;
  score: number;
  unavailable?: string;
  targets?: number;
  cached?: true;
  survivors?: SurvivorRecord[];
  whole?: { covered: number; killed: number; score: number };
  scope?: string[];
  staleScope?: string[];
  outOfScope?: number;
  /** Places in the functions the rule's tests run that they never reached; never part of the score. */
  unreached?: UnreachedPlace[];
  /** Whole-target counts per function, whatever the scope. */
  byFunction?: FunctionCounts;
  /** The rule's target files, sorted. */
  files?: string[];
  /** Target files with a `Stryker disable` comment: what it hides is in no count. */
  disabled?: string[];
};

const ratio = (killed: number, covered: number) => (covered ? killed / covered : 0);

/**
 * A rule's score within `scope`, from its whole-target numbers and per-function counts. Without a scope: the whole
 * numbers in today's shape (no `whole`), so an unscoped rule is unchanged.
 */
export function applyScope(
  root: string,
  base: { covered: number; killed: number; counts: FunctionCounts; survivors: SurvivorRecord[] },
  scope: string[] | undefined,
  targets: ReadonlySet<string>,
): Pick<MutationScore, 'covered' | 'killed' | 'score' | 'whole' | 'scope' | 'staleScope' | 'outOfScope' | 'survivors'> {
  const { covered, killed, counts, survivors } = base;
  if (!scope) return { covered, killed, score: ratio(killed, covered), survivors };
  const s = scopedCounts(counts, scope);
  const inScope = survivors.filter((r) => survivorInScope(r, scope));
  return {
    covered: s.covered,
    killed: s.killed,
    score: ratio(s.killed, s.covered),
    whole: { covered, killed, score: ratio(killed, covered) },
    scope,
    staleScope: staleScopeEntries(root, counts, scope, targets),
    survivors: inScope,
    outOfScope: survivors.length - inScope.length,
  };
}

const COUNTED = new Set<Mutant['status']>(['Killed', 'Survived', 'Timeout']);

const foldPath = (f: string) => (process.platform === 'win32' ? f.toLowerCase() : f);

/**
 * The rule's Timeouts that would count as killed: in `files` (its direct targets) and covered only by its own tests.
 * A Timeout under parallel Stryker workers is often a slow test rather than a hang (a real repo, 2026-11-30: of 199, 123
 * were survivors and 68 kills when re-run with 2 workers), so these are re-checked before they count.
 */
export function countedTimeouts(ruleId: string, mutants: Mutant[], files: ReadonlySet<string>): Mutant[] {
  const tag = `[${ruleId}]`;
  const inSet = new Set([...files].map(foldPath));
  return mutants.filter(
    (m) => m.status === 'Timeout' && inSet.has(foldPath(m.file)) && m.coveredBy.length > 0 && m.coveredBy.every((n) => n.includes(tag)),
  );
}

/** The Timeout re-check: one worker (nothing competes for the machine), per-mutant limit 3x the initial run (Stryker: 1.5x). */
export const RECHECK_CONCURRENCY = 1;
export const RECHECK_TIMEOUT_FACTOR = 3;
/**
 * More counted Timeouts than this and the rule is `too-many-timeouts` without a re-check: one worker at ~10 s a
 * mutant cannot get through them within a time limit (one real rule had 461). The re-check itself may
 * run more mutants than this (a range spans a suspect's lines, so a Timeout on a long block brings back every mutant
 * nested in it); running out of time then makes the rule `timeout`. Counting Timeouts was decided by the user.
 */
export const MAX_RECHECK_TIMEOUTS = 50;

/**
 * Stryker `mutate` line ranges (`file:start-end`) holding these mutants, one per mutant from its start to its end line
 * (Stryker only generates a mutant that lies wholly inside a range, and a loop body `{}` spans lines), deduplicated,
 * by file, then start, then end line.
 */
export function recheckRanges(mutants: Mutant[]): string[] {
  const ranges = new Map<string, { file: string; start: number; end: number }>();
  for (const m of mutants) {
    const end = Math.max(m.line, m.endLine ?? m.line);
    ranges.set(`${m.file}:${m.line}-${end}`, { file: m.file, start: m.line, end });
  }
  return [...ranges.entries()]
    .sort(([, a], [, b]) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start || a.end - b.end))
    .map(([k]) => k);
}

/** Stryker's own identity of a mutant: where it starts and ends, its mutator and its replacement. */
const mutantKey = (m: Mutant): string =>
  JSON.stringify([foldPath(m.file), m.line, m.column ?? null, m.endLine ?? null, m.endColumn ?? null, m.mutator ?? null, m.replacement ?? null]);

/**
 * `mutants` with each of `suspects` replaced by its result in the re-check (matched on start, end, mutator and
 * replacement). Only Killed, Survived and a Timeout that holds are taken over; a suspect the re-check did not report
 * again, reported twice (ambiguous) or with another status (NoCoverage, RuntimeError, ...) counts as Survived, so it
 * can never leave the denominator.
 */
export function applyRecheck(mutants: Mutant[], suspects: Mutant[], rechecked: Mutant[]): Mutant[] {
  const again = new Map<string, Mutant | null>();
  for (const m of rechecked) {
    const k = mutantKey(m);
    again.set(k, again.has(k) ? null : m);
  }
  const suspect = new Set(suspects);
  return mutants.map((m) => {
    if (!suspect.has(m)) return m;
    const r = again.get(mutantKey(m));
    if (r && COUNTED.has(r.status)) return { ...m, status: r.status, killedBy: r.killedBy };
    return { ...m, status: 'Survived', killedBy: [] };
  });
}

/**
 * How a mutant counts for a rule (`isRule` tells the rule's tests): null when it is not covered by one of them,
 * else whether it counts as killed. A Timeout has no killedBy; credit it only when every test covering it is this
 * rule's (another test may be the one that hung).
 */
export function verdictFor(m: Mutant, isRule: (testName: string) => boolean): boolean | null {
  if (!COUNTED.has(m.status) || !m.coveredBy.some(isRule)) return null;
  return (m.status === 'Timeout' && m.coveredBy.every(isRule)) || m.killedBy.some(isRule);
}

/**
 * Per-rule mutation score: only tests named with `[ruleId]` count as that rule's evidence. A Timeout counts as killed
 * for every rule whose tests cover the mutant: Stryker treats it as detected but leaves killedBy empty. With `files`
 * only mutants in those files (the rule's direct targets) count.
 */
export function mutationScoreFor(ruleId: string, mutants: Mutant[], files?: ReadonlySet<string>): MutationScore {
  const tag = `[${ruleId}]`;
  const isRule = (n: string) => n.includes(tag);
  const fold = (f: string) => (process.platform === 'win32' ? f.toLowerCase() : f);
  const inSet = files ? new Set([...files].map(fold)) : null;
  let covered = 0;
  let killed = 0;
  for (const m of mutants) {
    if (inSet && !inSet.has(fold(m.file))) continue;
    const v = verdictFor(m, isRule);
    if (v === null) continue;
    covered++;
    if (v) killed++;
  }
  return { covered, killed, score: covered ? killed / covered : 0 };
}
