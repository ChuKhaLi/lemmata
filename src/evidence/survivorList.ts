import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'tinyglobby';
import type { Config } from '../config.js';
import { MAIN_SUITE, suiteOfPath } from '../suites.js';
import { directTargets } from './imports.js';
import { openMutationCache, ruleCacheKey, scopedCacheKey } from './mutationCache.js';
import { scopeMutateRanges } from './scope.js';
import { ruleIdsInSource, ruleTestFacts } from './ruleIds.js';
import type { FunctionCounts } from './scope.js';
import type { SurvivorRecord } from './survivors.js';

export type CurrentSurvivors =
  | { ok: true; score: { covered: number; killed: number }; survivors: SurvivorRecord[]; counts: FunctionCounts; targets: Set<string> }
  | { ok: false; reason: string };

const posix = (p: string): string => p.split(path.sep).join('/');

/**
 * The rule's test files as verify's mutation phase sees them, without a test run: the main suite's `*.test.ts(x)`
 * evidence files with a test or suite whose name carries `[ruleId]`. Verify takes the files whose outcomes carry the
 * id (vitest full names: describe titles plus the test title), so a file that names the rule only in a comment or a
 * plain string does not count, and a file tagging it through a describe does. Repo-relative posix, sorted.
 */
export async function ruleTestFiles(root: string, config: Config, ruleId: string): Promise<string[]> {
  // The same listing verify makes of the evidence dir; a file there that belongs to another suite never runs in main.
  const listed = (await glob([`${config.evidenceDir}/**/*`], { cwd: root, onlyFiles: true, dot: true, ignore: ['**/node_modules/**'] }))
    .map(posix)
    .filter((f) => /\.test\.tsx?$/.test(f) && (suiteOfPath(config, f)?.name ?? MAIN_SUITE) === MAIN_SUITE);
  const out: string[] = [];
  for (const f of listed) {
    let text: string;
    try {
      text = await readFile(path.join(root, f), 'utf8');
    } catch {
      continue;
    }
    if (ruleIdsInSource(text).includes(ruleId) && ruleTestFacts(f, text, ruleId).taggedTest) out.push(f);
  }
  return [...new Set(out)].sort();
}

/**
 * The survivor list `verify --cache` stored for the rule, if it is still current (with `scope`, the rule's locked scope
 * entries, the list of a run narrowed to it is found too): the cache entry must carry the key
 * verify would compute now (the rule's test files, their direct targets, everything they reach, config, versions)
 * and a survivor list. Anything else (never scored, a timeout, an older entry, or something changed since) is refused.
 */
export async function currentSurvivors(root: string, config: Config, ruleId: string, scope?: string[]): Promise<CurrentSurvivors> {
  const stale: CurrentSurvivors = {
    ok: false,
    reason: `no current survivor list for ${ruleId}: run lemmata verify --cache first (code, tests or config changed since, or it was never scored)`,
  };
  const files = await ruleTestFiles(root, config, ruleId);
  if (files.length === 0) return stale;
  const perFile = directTargets(root, files, config.evidenceDir, config.verify.tsconfig);
  const targets = new Set<string>();
  for (const f of files) for (const t of perFile.get(f) ?? []) targets.add(t);
  const key = ruleCacheKey(root, files, config, targets);
  if (key === null) return stale;
  const cache = openMutationCache(root);
  // A scoped rule's run is narrowed to its scope and cached under that key (as verify computes it); a scored
  // whole-target run from before the scope still serves it, as in verify.
  const mutate = scope ? scopeMutateRanges(root, scope, targets) : [];
  const scoped = mutate.length > 0 ? cache.get(ruleId, scopedCacheKey(key, mutate)) : null;
  const hit = scoped?.survivors ? scoped : cache.get(ruleId, key);
  if (!hit || hit.unavailable || !hit.survivors || !hit.counts) return stale;
  return { ok: true, score: { covered: hit.covered, killed: hit.killed }, survivors: hit.survivors, counts: hit.counts, targets };
}
