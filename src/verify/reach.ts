import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { glob } from 'tinyglobby';
import type { Config } from '../config.js';
import { scanEvidenceFile, scanHelperFile, scanReachedModule, type Cheat } from '../evidence/cheats.js';
import { APPROVABLE } from '../evidence/findings.js';
import { reachableImports } from '../evidence/imports.js';
import { ruleIdsInSource } from '../evidence/ruleIds.js';
import { OS_JUNK, packageNameFor, rootPackageName } from '../lock/lock.js';
import { listSuites, MAIN_SUITE, suiteOfPath, type Suite } from '../suites.js';
import { posix } from './phases.js';

/**
 * The evidence files, the static reach graph and every cheat a scan of them finds; shared by verify and lock.
 * files: evidence test files; helpers: other .ts/.tsx evidence files; all: both; texts: their contents.
 * reachedFindings: the scanReachedModule cheats (also in cheats) a baseline may approve.
 * reach: the modules each test reaches; importers: per folded path, the tests that reach it.
 * importerRuleIds: the rule ids of the tests that reach a file.
 */
export type ReachScan = {
  files: string[];
  helpers: string[];
  texts: Map<string, string>;
  cheats: Cheat[];
  reachedFindings: Cheat[];
  all: string[];
  reach: Map<string, Set<string>>;
  importers: Map<string, Set<string>>;
  importerRuleIds: (f: string) => string[];
};

/** Path key for comparisons: case-folded on Windows. */
export const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

export async function scanReach(root: string, config: Config): Promise<ReachScan> {
  const suites = listSuites(config);
  const suiteNameOf = (f: string): string => suiteOfPath(config, f)?.name ?? MAIN_SUITE;
  const inSuite = (s: Suite) => (f: string): boolean => suiteNameOf(f) === s.name;
  const evidenceAll = [
    ...new Set(
      (
        await Promise.all(
          suites.map((s) =>
            glob([`${s.evidenceDir}/**/*`], { cwd: root, onlyFiles: true, dot: true, ignore: ['**/node_modules/**'] }),
          ),
        )
      )
        .flat()
        .map(posix),
    ),
  ].sort();
  // .ts/.tsx files are typechecked and scanned; anything else under the evidence dir cannot be, so it is a cheat.
  // OS junk and .gitkeep are exempt unless a test imports them (then they are reached and still flagged).
  const inert = (f: string): boolean => [...OS_JUNK, '.gitkeep'].includes(f.slice(f.lastIndexOf('/') + 1));
  const all = evidenceAll.filter((f) => /\.tsx?$/.test(f));
  const unscanned = evidenceAll.filter((f) => !/\.tsx?$/.test(f) && !inert(f));
  const isTest = (f: string): boolean => /\.test\.tsx?$/.test(f);
  const files = all.filter(isTest);
  const helpers = all.filter((f) => !isTest(f));
  const texts = new Map<string, string>();
  for (const f of all) texts.set(f, await readFile(join(root, f), 'utf8'));

  // Everything a test reaches is attributed to the rules of the tests that (transitively) import it;
  // an evidence file no test imports gets no rule ids, so a problem in it taints every rule (fail closed).
  // Each suite resolves its tests' imports with its own tsconfig; the maps are keyed by test file, so they merge.
  const reach = new Map<string, Set<string>>();
  const opaque = new Map<string, Set<string>>();
  for (const s of suites) {
    const own = files.filter(inSuite(s));
    // A suite with no tests reaches nothing; its tsconfig is not read (lock --accept scans a repo whose root
    // tsconfig may not parse when the main suite has no evidence).
    if (own.length === 0) continue;
    // Only a vitest runner pins lemmata/witness to the judge's module; an angular suite resolves it in the repo.
    const r = reachableImports(root, own, s.tsconfig, { witnessPinned: s.runner === 'vitest' });
    for (const [t, v] of r.reached) reach.set(t, v);
    for (const [t, v] of r.unscannable) opaque.set(t, v);
  }
  const importers = new Map<string, Set<string>>();
  const canonical = new Map<string, string>(evidenceAll.map((f) => [fold(f), f]));
  const reachedKeys = new Set<string>();
  const opaqueKeys = new Set<string>();
  for (const [byTest, keys] of [[reach, reachedKeys], [opaque, opaqueKeys]] as const) {
    for (const [test, reached] of byTest) {
      for (const r of reached) {
        const key = fold(r);
        if (!canonical.has(key)) canonical.set(key, r);
        keys.add(key);
        importers.set(key, (importers.get(key) ?? new Set()).add(test));
      }
    }
  }
  const importerRuleIds = (f: string): string[] =>
    [...new Set([...(importers.get(fold(f)) ?? [])].flatMap((t) => ruleIdsInSource(texts.get(t)!)))].sort();
  const underEvidence = (f: string): boolean => suites.some((s) => fold(f).startsWith(fold(`${s.evidenceDir}/`)));
  // Files `prepare` generates from repo source (verify.buildOutputs) are not evidence-controlled: skip
  // them entirely, but never anything under the evidence dir.
  const buildKeys = new Set<string>();
  if (config.verify.buildOutputs.length > 0) {
    for (const f of await glob(config.verify.buildOutputs, { cwd: root, dot: true, onlyFiles: true })) buildKeys.add(fold(posix(f)));
  }
  const isBuildOutput = (f: string): boolean => buildKeys.has(fold(posix(f))) && !underEvidence(f);

  const cheats: Cheat[] = [];
  for (const f of files) cheats.push(...scanEvidenceFile(f, texts.get(f)!));
  for (const h of helpers) {
    const ids = importerRuleIds(h);
    for (const c of scanHelperFile(h, texts.get(h)!, { allowBuiltins: config.evidence.allowBuiltins })) cheats.push({ ...c, ruleIds: ids });
  }
  // Files nothing can scan: non-TS files under the evidence dir, and modules tests reach outside the
  // repo, behind a .d.ts with a JS sibling, or in a non-TS source.
  const unscannedKeys = new Set([...unscanned.map(fold), ...opaqueKeys]);
  for (const key of [...unscannedKeys].sort()) {
    const u = canonical.get(key)!;
    if (isBuildOutput(u)) continue;
    cheats.push({ file: u, line: 1, code: 'unscanned-evidence-file', ruleIds: importerRuleIds(u) });
  }
  // Modules outside the evidence dir that tests reach must not register tests or load the test runtime.
  // Their type errors are not evidence problems and are not checked. With suites configured, the repo's
  // package name (pinned in lock.json) scopes the Symbol.for keys a reached module may keep an app store
  // under on globalThis; without suites there is no such exemption.
  const hasSuites = Object.keys(config.suites ?? {}).length > 0;
  const rootName = hasSuites ? await rootPackageName(root) : null;
  const suiteNames = new Map<string, string | null>();
  for (const [n, s] of Object.entries(config.suites ?? {})) {
    if (s.runner === 'vitest') suiteNames.set(n, await rootPackageName(join(root, s.root)));
  }
  const reachedFindings: Cheat[] = [];
  for (const [key, r] of canonical) {
    if (underEvidence(r) || !reachedKeys.has(key) || isBuildOutput(r)) continue;
    let text: string;
    try {
      text = await readFile(join(root, r), 'utf8');
    } catch {
      continue;
    }
    const ids = [...new Set([...importerRuleIds(r), ...ruleIdsInSource(text)])].sort();
    for (const c of scanReachedModule(r, text, { packageName: hasSuites ? packageNameFor(config, r, rootName, suiteNames) : null, allowBuiltins: config.evidence.allowBuiltins })) {
      const cheat = { ...c, ruleIds: ids };
      cheats.push(cheat);
      if (APPROVABLE.has(cheat.code)) reachedFindings.push(cheat);
    }
  }
  return { files, helpers, texts, cheats, reachedFindings, all, reach, importers, importerRuleIds };
}
