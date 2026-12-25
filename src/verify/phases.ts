import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MutationUnavailableError, StrykerRunError, type FirstRun, type LanguageAdapter, type Mutant, type RunResult, type TypeErrorEntry } from '../adapters/types.js';
import type { Config } from '../config.js';
import { ruleIdsInSource } from '../evidence/ruleIds.js';
import type { BrokenFile, RuleStatus } from '../grade/grade.js';
import { directTargets } from '../evidence/imports.js';
import { functionCountsFor, scopeMutateRanges, survivorInScope, type FunctionCounts } from '../evidence/scope.js';
import { survivorsFor, unreachedFor, type UnreachedPlace } from '../evidence/survivors.js';
import { ruleCacheKey, scopedCacheKey, type MutationCache } from '../evidence/mutationCache.js';

export { scopedCacheKey };
import {
  applyRecheck,
  applyScope,
  countedTimeouts,
  MAX_RECHECK_TIMEOUTS,
  mutationScoreFor,
  RECHECK_CONCURRENCY,
  RECHECK_TIMEOUT_FACTOR,
  recheckRanges,
  type MutationScore,
} from '../evidence/mutation.js';

export { MAX_RECHECK_TIMEOUTS, RECHECK_CONCURRENCY, RECHECK_TIMEOUT_FACTOR };
/** Unavailable reasons about one rule's run, not the repo: the other rules still run. */
const PER_RULE_REASONS = new Set(['timeout', 'stryker-failed', 'too-many-timeouts']);

export const posix = (p: string): string => p.split(String.fromCharCode(92)).join('/');

/**
 * Group type errors (already limited to evidence files) per file into one BrokenFile each.
 * `ruleIdsOf` overrides the rule ids for a file (helpers: the rules of the tests importing them).
 */
export function brokenFromTypeErrors(
  errors: TypeErrorEntry[],
  texts: Map<string, string>,
  ruleIdsOf: (file: string) => string[] | undefined = () => undefined,
): BrokenFile[] {
  const byFile = new Map<string, TypeErrorEntry[]>();
  for (const e of errors) {
    const f = posix(e.file);
    byFile.set(f, [...(byFile.get(f) ?? []), e]);
  }
  return [...byFile].map(([f, errs]) => {
    const more = errs.length > 1 ? ` (+${errs.length - 1} more)` : '';
    return {
      file: f,
      reason: 'type-error',
      detail: `${f}:${errs[0]!.line} ${errs[0]!.message}${more}`,
      ruleIds: ruleIdsOf(f) ?? ruleIdsInSource(texts.get(f) ?? ''),
    };
  });
}

export function brokenFromLoadFailures(failures: RunResult['loadFailures'], texts: Map<string, string>): BrokenFile[] {
  return failures.map((lf) => {
    const f = posix(lf.file);
    return {
      file: f,
      reason: 'evidence-load-failed',
      detail: `${f}: ${lf.message.slice(0, 200)}`,
      ruleIds: ruleIdsInSource(texts.get(f) ?? ''),
    };
  });
}

/** Rules that need a mutation score: target L3+, achieved L2, with a usable property. Sorted by rule id (run order). */
export function mutationCandidates(statuses: RuleStatus[]): string[] {
  return (
    statuses
      .filter((s) => ['L3', 'L4'].includes(s.rule.target_level) && s.achieved === 'L2')
      // A rule whose property is missing or filtered cannot reach L3; do not spend a mutation run on it.
      .filter((s) => !s.reasons.some((r) => r === 'no-property' || r === 'property-filtered'))
      .map((s) => s.rule.id)
      .sort()
  );
}

/**
 * Candidates: target L3+ and achieved L2, with a usable property. Returns null when there are none,
 * otherwise a score for every candidate (zeros without running Stryker when nothing is mutable).
 */
export async function mutationPhase(
  root: string,
  adapter: LanguageAdapter,
  run: RunResult,
  statuses: RuleStatus[],
  config: Config,
  cache: MutationCache | null = null,
  /**
   * onProgress: one line per rule that ran (or was skipped by the budget). now: clock, for tests. scopes: each rule's
   * locked scope entries; a rule without one is scored on its whole targets. acceptTimeouts: serve a cached timeout
   * from its first strike. onFirstRun: each rule's Stryker first-run split (test time vs setup), once per rule.
   */
  opts: {
    onProgress?: (line: string) => void;
    now?: () => number;
    scopes?: ReadonlyMap<string, string[]>;
    acceptTimeouts?: boolean;
    onFirstRun?: (id: string, r: FirstRun) => void;
  } = {},
): Promise<Map<string, MutationScore> | null> {
  const now = opts.now ?? Date.now;
  const candidates = mutationCandidates(statuses);
  if (candidates.length === 0) return null;
  const suiteFiles = new Map<string, string[]>();
  for (const id of candidates) {
    suiteFiles.set(id, [...new Set(run.outcomes.filter((o) => o.ruleIds.includes(id)).map((o) => posix(o.file)))].sort());
  }
  const testFiles = [...new Set([...suiteFiles.values()].flat())].sort();
  const perFile = directTargets(root, testFiles, config.evidenceDir, config.verify.tsconfig);
  const targetsOf = new Map<string, Set<string>>();
  for (const id of candidates) {
    const set = new Set<string>();
    for (const f of suiteFiles.get(id)!) for (const t of perFile.get(f) ?? []) set.add(t);
    targetsOf.set(id, set);
  }
  const keys = new Map<string, string | null>();
  // Null: the rule reaches something the key cannot cover (outside the repo), so it is never cached.
  const wholeKeyOf = (id: string): string | null => {
    if (!keys.has(id)) keys.set(id, cache ? ruleCacheKey(root, suiteFiles.get(id)!, config, targetsOf.get(id)!) : null);
    return keys.get(id)!;
  };
  // A scoped rule's run mutates only its scope's line ranges (null: no scope, the whole targets).
  const mutateOf = new Map<string, string[] | null>();
  for (const id of candidates) {
    const scope = opts.scopes?.get(id);
    mutateOf.set(id, scope ? scopeMutateRanges(root, scope, targetsOf.get(id)!) : null);
  }
  // What the run mutates is part of its key: a scoped run is cached apart from a whole-target run.
  const keyOf = (id: string): string | null => {
    const whole = wholeKeyOf(id);
    const mutate = mutateOf.get(id);
    return whole === null || !mutate ? whole : scopedCacheKey(whole, mutate);
  };
  const scores = new Map<string, MutationScore>();
  // A rule whose key (its tests, what they reach, config, versions) is unchanged keeps its cached score.
  const live: string[] = [];
  // Unavailable results in a row, per rule, with their reason: a different reason starts the count again.
  const priorStrikes = new Map<string, { reason: string; strikes: number }>();
  for (const id of candidates) {
    const key = keyOf(id);
    let hit = cache && key !== null ? cache.get(id, key) : null;
    // A scored whole-target run still serves a scoped rule: its per-function counts hold the scope (no new run).
    if (!hit && mutateOf.get(id)) {
      const whole = wholeKeyOf(id);
      const prior = cache && whole !== null ? cache.get(id, whole) : null;
      if (prior?.survivors) hit = prior;
    }
    // acceptTimeouts (`verify --accept-timeouts`): the first strike is served too. The entry keeps its count, so a
    // later run without the flag still tries the rule again.
    if (hit?.unavailable && ((hit.strikes ?? 1) >= 2 || opts.acceptTimeouts === true)) {
      scores.set(id, { covered: 0, killed: 0, score: 0, unavailable: hit.unavailable, cached: true });
    } else if (hit?.unavailable) {
      // One timeout so far: run again (the machine may have been busy); a second one in a row is cached for good.
      priorStrikes.set(id, { reason: hit.unavailable, strikes: hit.strikes ?? 1 });
      live.push(id);
    } else if (hit?.survivors) {
      // Counts of a scoped run, or of a whole-target run (which hold any scope).
      const targets = targetsOf.get(id)!;
      const base = { covered: hit.covered, killed: hit.killed, counts: hit.counts ?? {}, survivors: hit.survivors };
      scores.set(id, { ...applyScope(root, base, opts.scopes?.get(id), targets), targets: targets.size, cached: true, ...reached(hit.unreached, opts.scopes?.get(id)), ...perFunction(root, base.counts, targets) });
    } else {
      live.push(id);
    }
  }
  if (live.length === 0) return scores;
  // One Stryker run per rule: its own targets, its own tests, its own time limit. A `timeout` only costs that rule;
  // any other unavailable reason (web-suite, ...) is about the repo, so the remaining rules take it too.
  const started = now();
  const capMs = config.verify.mutationTotalMinutes === null ? null : config.verify.mutationTotalMinutes * 60_000;
  let repoWide: string | null = null;
  for (const [i, id] of live.entries()) {
    const targets = targetsOf.get(id)!;
    const tag = `mutation ${i + 1}/${live.length} ${id}`;
    if (repoWide !== null) {
      scores.set(id, { covered: 0, killed: 0, score: 0, unavailable: repoWide });
      continue;
    }
    if (targets.size === 0 || mutateOf.get(id)?.length === 0) {
      // A scope on a rule that reaches no file, or whose entries all name nothing in its targets: every entry is stale,
      // nothing to run.
      const scope = opts.scopes?.get(id);
      const base = { covered: 0, killed: 0, counts: {}, survivors: [] };
      scores.set(id, scope ? { ...applyScope(root, base, scope, targets), targets: 0 } : { covered: 0, killed: 0, score: 0, targets: 0 });
      continue;
    }
    if (capMs !== null && now() - started >= capMs) {
      scores.set(id, { covered: 0, killed: 0, score: 0, unavailable: 'budget' });
      opts.onProgress?.(`${tag}: budget`);
      continue;
    }
    const t0 = now();
    const secs = () => Math.round((now() - t0) / 1000);
    let mutants: Mutant[];
    let rechecked: { count: number; held: number } | null = null;
    try {
      const base = {
        testFiles: suiteFiles.get(id)!,
        vitestConfig: config.verify.vitestConfig,
        timeoutMs: config.verify.mutationTimeoutMinutes * 60_000,
        ...(config.verify.mutationIgnore.length === 0 ? {} : { ignore: config.verify.mutationIgnore }),
      };
      const workers = config.verify.mutationConcurrency;
      const mutate = mutateOf.get(id) ?? [...targets].sort();
      // Only the first run reports its split; the Timeout re-check below does not.
      const report =
        opts.onProgress || opts.onFirstRun
          ? {
              onFirstRun: (r: FirstRun) => {
                opts.onProgress?.(`${tag}: ${firstRunLine(r)}`);
                opts.onFirstRun?.(id, r);
              },
            }
          : {};
      mutants = await adapter.runMutation(root, { mutate, ...base, ...(workers === null ? {} : { concurrency: workers }), ...report });
      // Timeouts the rule would be credited with run again alone (one worker, longer per-mutant limit): only those that
      // time out again count. The re-check has its own time limit; running out of it makes the rule `timeout`.
      const suspects = countedTimeouts(id, mutants, targets);
      if (suspects.length > MAX_RECHECK_TIMEOUTS) {
        throw new MutationUnavailableError(
          'too-many-timeouts',
          `${suspects.length} Timeouts to re-check (more than ${MAX_RECHECK_TIMEOUTS}); their tests are too slow under parallel workers`,
        );
      }
      if (suspects.length > 0) {
        // The re-check can take as long as the first run: say so before it starts.
        opts.onProgress?.(`${tag}: re-checking ${suspects.length} Timeouts`);
        const again = await adapter.runMutation(root, {
          mutate: recheckRanges(suspects),
          ...base,
          concurrency: RECHECK_CONCURRENCY,
          timeoutFactor: RECHECK_TIMEOUT_FACTOR,
        });
        const prior = mutants;
        const isSuspect = new Set(suspects);
        mutants = applyRecheck(prior, suspects, again);
        const held = mutants.filter((m, i) => isSuspect.has(prior[i]!) && m.status === 'Timeout').length;
        rechecked = { count: suspects.length, held };
      }
    } catch (e) {
      // A non-zero Stryker exit is about this rule's run (its tests broke Stryker's initial run): only this rule loses
      // its score. Errors that are neither (spawn, leftovers, an unreadable report) still mean lemmata is broken.
      const reason = e instanceof MutationUnavailableError ? e.reason : e instanceof StrykerRunError ? 'stryker-failed' : null;
      if (reason === null) throw e;
      scores.set(id, { covered: 0, killed: 0, score: 0, unavailable: reason });
      if (!PER_RULE_REASONS.has(reason)) repoWide = reason;
      opts.onProgress?.(`${tag}: ${reason} in ${secs()}s`);
      // A timeout (or too-many-timeouts) is cached like a score (the key carries the limit), counting them in a row; it is
      // served only from the second. stryker-failed (possibly flaky) and repo-wide reasons are not cached.
      const key = keyOf(id);
      if ((reason === 'timeout' || reason === 'too-many-timeouts') && cache && key !== null) {
        const prior = priorStrikes.get(id);
        const strikes = prior?.reason === reason ? prior.strikes + 1 : 1;
        cache.set(id, key, { covered: 0, killed: 0, unavailable: reason, strikes });
        await cache.save().catch(() => undefined);
      }
      continue;
    }
    const survivors = survivorsFor(root, id, mutants, targets);
    const whole = mutationScoreFor(id, mutants, targets);
    const counts = functionCountsFor(root, id, mutants, targets);
    const scoped = applyScope(root, { covered: whole.covered, killed: whole.killed, counts, survivors }, opts.scopes?.get(id), targets);
    // A run narrowed to the scope has no whole-target numbers to show.
    if (mutateOf.get(id)) delete scoped.whole;
    const unreached = unreachedFor(root, id, mutants, targets);
    const score = { ...scoped, targets: targets.size, ...reached(unreached, opts.scopes?.get(id)), ...perFunction(root, counts, targets) };
    scores.set(id, score);
    const recheckNote = rechecked ? ` (${rechecked.count} Timeouts re-checked, ${rechecked.held} held)` : '';
    const scopeNote = score.whole ? ` scoped, whole ${score.whole.killed}/${score.whole.covered}` : score.scope ? ' scoped' : '';
    opts.onProgress?.(`${tag}: ${score.killed}/${score.covered} (${score.score.toFixed(2)})${scopeNote} in ${secs()}s${recheckNote}`);
    const key = keyOf(id);
    if (cache && key !== null) {
      cache.set(id, key, { covered: whole.covered, killed: whole.killed, survivors, counts, ...(unreached.length > 0 ? { unreached } : {}) });
      // Saved as each rule finishes, so an interrupted long run keeps what it scored. A failing save is reported once
      // by the caller's final save; it must not stop the remaining rules.
      await cache.save().catch(() => undefined);
    }
  }
  return scores;
}

/** What a proof is held against when a rule has few mutants. The comment is matched as Stryker matches it. */
function perFunction(root: string, counts: FunctionCounts, targets: ReadonlySet<string>): Pick<MutationScore, 'byFunction' | 'files' | 'disabled'> {
  const files = [...targets].sort();
  const disabled = files.filter((f) => {
    try {
      return /(\/\/|\/\*)\s?Stryker disable/.test(readFileSync(path.join(root, f), 'utf8'));
    } catch {
      return false;
    }
  });
  return { byFunction: counts, files, ...(disabled.length > 0 ? { disabled } : {}) };
}

/** The unreached places inside the rule's scope, if any; a cache entry from before they were kept has none to show. */
function reached(places: UnreachedPlace[] | undefined, scope: string[] | undefined): { unreached?: UnreachedPlace[] } {
  const own = (places ?? []).filter((p) => !scope || survivorInScope(p, scope));
  return own.length > 0 ? { unreached: own } : {};
}

/** Share of Stryker's first run spent outside the tests themselves (0 when the run took no time). */
export function setupShare(r: FirstRun): number {
  const total = r.netMs + r.overheadMs;
  return total === 0 ? 0 : r.overheadMs / total;
}

/** From this share on, each mutant mostly pays test-file setup: the progress line says what helps, verify lists the rule. */
export const SETUP_HINT_SHARE = 0.5;

function firstRunLine(r: FirstRun): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const share = setupShare(r);
  const count = r.mutants === null ? '' : `${r.mutants} mutants; `;
  const hint = share >= SETUP_HINT_SHARE ? '; each mutant pays the setup again; cheaper fixtures or fewer test files for this rule speed it up' : '';
  return `${count}first run: tests ${secs(r.netMs)}, setup ${secs(r.overheadMs)} (${Math.round(share * 100)}% setup)${hint}`;
}
