import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { glob } from 'tinyglobby';
import { angularAdapter } from './adapters/angular.js';
import { packageAdapter } from './adapters/packageRoot.js';
import { launcherLine } from './reexec.js';
import { permissionFlag, permissionLine, runningNodeFlags, sigusr1Supported, type NodeFlags } from './adapters/permissions.js';
import { AdapterError, type LanguageAdapter, type RunResult, type TypeErrorEntry } from './adapters/types.js';
import { sigusr1Line, vitestAdapter } from './adapters/vitest.js';
import { loadConfig, suiteFiles, type Config } from './config.js';
import { scanEvidenceFile, scanHelperFile, scanReachedModule, type Cheat, type CheatCode } from './evidence/cheats.js';
import { loadContract } from './evidence/contract.js';
import { reachableImports } from './evidence/imports.js';
import { ruleIdsInSource } from './evidence/ruleIds.js';
import type { MutationScore } from './evidence/mutation.js';
import { openMutationCache } from './evidence/mutationCache.js';
import { brokenFromLoadFailures, brokenFromTypeErrors, mutationCandidates, mutationPhase, posix } from './verify/phases.js';
import type { BrokenFile } from './grade/grade.js';
import { allowBuiltinsViolation, checkLock, permissionsViolation, computeLock, OS_JUNK, packageNameFor, packageNameViolations, readLock, rootPackageName, testTargetViolations, writeLock } from './lock/lock.js';
import type { Color, RuleStatus } from './grade/grade.js';
import type { Level, Rule } from './rules/schema.js';
import { listSuites, MAIN_SUITE, suiteOfPath, suiteOfRule, type Suite } from './suites.js';
import { emptyRun, gradeSuites } from './verify/suites.js';
import { prepareFailed, runAllPrepares } from './verify/prepare.js';
import { META_WITNESS_LINE, renderMarkdown, renderSummary, suiteWitnessLine } from './report/render.js';
import { loadRuleSets } from './rules/store.js';

export type CliResult = { exitCode: 0 | 1 | 2; summary: string };

/** `time: prepare 2.4s · typecheck 3.1s · tests 61.0s · mutation 900.2s`; a phase that did not run (null) is left out. */
export function timeLine(ms: Record<string, number | null>): string {
  const parts = Object.entries(ms)
    .filter((e): e is [string, number] => e[1] !== null)
    .map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`);
  return `time: ${parts.join(' · ')}`;
}

const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith('\n') ? msg : msg + '\n' });
const failRun = (msg: string): VerifyRun => ({ result: fail(msg), statuses: null });

/** Report file for a spec; throws if the resolved path would leave .lemmata/reports. */
export function reportPath(root: string, specId: string): string {
  const reports = resolve(root, '.lemmata', 'reports');
  const target = resolve(reports, `${specId}.md`);
  const rel = relative(reports, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.includes('/') || rel.includes(String.fromCharCode(92))) {
    throw new Error(`report path for specId "${specId}" escapes .lemmata/reports`);
  }
  return target;
}

export type VerifyRun = { result: CliResult; statuses: Map<string, { color: Color; achieved: Level; reasons: string[] }> | null };

/** cache: read and write the per-rule mutation score cache (opt-in; never when CI is set). */
export async function verify(root: string, adapter: LanguageAdapter = vitestAdapter, opts: { cache?: boolean } = {}): Promise<CliResult> {
  // The build the tests need runs once here, never inside verifyRun (invert calls that many times per tree).
  // A config that does not load is verifyRun's to report.
  const config = await loadConfig(root).catch(() => null);
  let prepareMs: number | undefined;
  if (config !== null) {
    const prepareStart = Date.now();
    const err = await runAllPrepares(root, config);
    if (err !== null) return { exitCode: 1, summary: `lemmata: ${prepareFailed(err, { tail: true })}${String.fromCharCode(10)}` };
    prepareMs = Date.now() - prepareStart;
  }
  return (await verifyRun(root, adapter, {
    cache: opts.cache === true && !process.env.CI,
    prepareMs,
    onProgress: (line) => void process.stderr.write(line + String.fromCharCode(10)),
  })).result;
}

export async function verifyRun(
  root: string,
  adapter: LanguageAdapter = vitestAdapter,
  /**
   * only: run just the test files that name one of these rule ids (the rest of the statuses are then meaningless).
   * adapters: per suite name, overriding `adapter` for main and `angularAdapter(suite)` for an angular suite.
   * nodeVersion: the Node version the evidence children run on (default process.version; tests), for the summary text.
   * nodeFlags: the flags that Node accepts (default process.allowedNodeEnvironmentFlags; tests), for the detection.
   * launcher: the process facts launcherLine reads (default process; tests).
   * cache: read and write the per-rule mutation score cache (default false; only `verify` sets it).
   */
  opts: { mutation?: boolean; only?: string[]; adapters?: Record<string, LanguageAdapter>; nodeVersion?: string; nodeFlags?: NodeFlags; launcher?: Parameters<typeof launcherLine>[0]; cache?: boolean; prepareMs?: number; onProgress?: (line: string) => void } = {},
): Promise<VerifyRun> {
  try {
    const config = await loadConfig(root);
    const sets = await loadRuleSets(root);
    if (sets.length === 0) {
      return failRun(`lemmata: no rule sets found in ${join(root, '.lemmata', 'rules')}; nothing to verify.`);
    }
    const suites = listSuites(config);
    const mainSuite = suites[0]!;
    const adapters = new Map<string, LanguageAdapter>(
      suites.map((s) => [
        s.name,
        opts.adapters?.[s.name] ??
          (s.name === MAIN_SUITE ? adapter : s.runner === 'vitest' ? packageAdapter(adapter, s.root!) : angularAdapter(s)),
      ]),
    );
    const suiteNameOf = (f: string): string => suiteOfPath(config, f)?.name ?? MAIN_SUITE;
    const inSuite = (s: Suite) => (f: string): boolean => suiteNameOf(f) === s.name;
    const lock = await checkLock(root, config);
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
    const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
    // Each suite resolves its tests' imports with its own tsconfig; the maps are keyed by test file, so they merge.
    const reach = new Map<string, Set<string>>();
    const opaque = new Map<string, Set<string>>();
    for (const s of suites) {
      const own = files.filter(inSuite(s));
      if (s.name !== MAIN_SUITE && own.length === 0) continue;
      const r = reachableImports(root, own, s.tsconfig);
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
    const isHelper = new Set(helpers);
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
    for (const [key, r] of canonical) {
      if (underEvidence(r) || !reachedKeys.has(key) || isBuildOutput(r)) continue;
      let text: string;
      try {
        text = await readFile(join(root, r), 'utf8');
      } catch {
        continue;
      }
      const ids = [...new Set([...importerRuleIds(r), ...ruleIdsInSource(text)])].sort();
      for (const c of scanReachedModule(r, text, { packageName: hasSuites ? packageNameFor(config, r, rootName, suiteNames) : null, allowBuiltins: config.evidence.allowBuiltins })) cheats.push({ ...c, ruleIds: ids });
    }

    // Typecheck each suite's evidence with its own tsconfig; keep only errors in that suite's own files.
    const typeErrors: TypeErrorEntry[] = [];
    const typecheckStart = Date.now();
    for (const s of suites) {
      const own = all.filter(inSuite(s));
      if (s.name !== MAIN_SUITE && own.length === 0) continue;
      const evidence = new Set(own);
      const errs = await adapters.get(s.name)!.typecheck(root, own, { tsconfig: s.tsconfig });
      typeErrors.push(...errs.filter((e) => evidence.has(posix(e.file))));
    }
    const typecheckMs = Date.now() - typecheckStart;
    const broken: BrokenFile[] = brokenFromTypeErrors(typeErrors, texts, (f) =>
      isHelper.has(f) ? importerRuleIds(f) : undefined,
    );
    const brokenPaths = new Set(broken.map((b) => b.file));
    const brokenHelperKeys = new Set(broken.filter((b) => isHelper.has(b.file)).map((b) => fold(b.file)));
    // A test reaching a broken helper is not run: its rules are already red through the helper.
    const runnable = files.filter(
      (f) => !brokenPaths.has(f) && ![...(reach.get(f) ?? [])].some((r) => brokenHelperKeys.has(fold(r))),
    );
    const only = opts.only === undefined ? null : new Set(opts.only);
    const selected = only === null ? runnable : runnable.filter((f) => ruleIdsInSource(texts.get(f)!).some((id) => only.has(id)));
    // Each suite runs its own selected files with its own adapter; a suite with nothing selected is not run.
    const runs = new Map<string, RunResult>();
    const testsStart = Date.now();
    for (const s of suites) {
      const own = selected.filter(inSuite(s));
      if (own.length === 0) {
        runs.set(s.name, emptyRun());
        continue;
      }
      const main = s.name === MAIN_SUITE;
      runs.set(
        s.name,
        await adapters.get(s.name)!.runTests(root, own, {
          witness: s.witness,
          vitestConfig: main ? config.verify.vitestConfig : s.vitestConfig,
          evidenceDir: s.evidenceDir,
          buildOutputs: main ? config.verify.buildOutputs : [],
          allowBuiltins: config.evidence.allowBuiltins,
          permissions: config.evidence.permissions,
        }),
      );
    }
    const testsMs = Date.now() - testsStart;
    // A refused import or witness call is a cheat on the rules whose tests reach the importer or caller; one that
    // cannot be attributed (outside the repo, nothing the tests reach, or a file whose tests name no rule) is an
    // orphan and taints every rule.
    const refusalCheat = (who: string | null, orphan: string, code: CheatCode, detail: string): Cheat => {
      let file = orphan;
      let ruleIds: string[] = [];
      if (who !== null) {
        if (files.includes(who)) {
          file = who;
          ruleIds = ruleIdsInSource(texts.get(who)!);
        } else if (importers.has(fold(who))) {
          file = who;
          ruleIds = importerRuleIds(who);
        }
      }
      if (ruleIds.length === 0) file = orphan;
      return { file, line: 1, code, detail, ruleIds };
    };
    const refusals = [...runs.values()].flatMap((r) => r.guardRefusals ?? []);
    for (const r of refusals) cheats.push(refusalCheat(r.importer, '(import guard)', 'runtime-refused-import', r.why));
    for (const r of runs.values()) {
      for (const w of r.witnessRefusals ?? []) cheats.push(refusalCheat(w.caller, '(witness sink)', 'runtime-refused-witness', w.why));
    }
    for (const r of runs.values()) broken.push(...brokenFromLoadFailures(r.loadFailures, texts));

    const suiteOf = (rule: Rule): Suite => suiteOfRule(config, rule);
    const gradeAll = (mutation: Map<string, MutationScore> | null) =>
      sets.map((set) => ({
        set,
        statuses: gradeSuites({
          rules: set.rules,
          suites,
          runs,
          suiteOf,
          cheats,
          lock,
          config,
          broken,
          mutation,
          mutationRequested: opts.mutation !== false,
        }),
      }));
    let graded = gradeAll(null);
    const meta = config.verify.witness === 'meta';
    // Only main can have a mutation runner; other suites' rules are never candidates.
    const mainStatuses = (): RuleStatus[] => graded.flatMap((g) => g.statuses).filter((s) => suiteOf(s.rule).name === MAIN_SUITE);
    // Meta mode: no mutation runner in the Workers pool, so each L3 candidate carries the reason instead.
    const cache = opts.cache === true ? openMutationCache(root) : null;
    const mutationStart = Date.now();
    const scores =
      opts.mutation === false
        ? null
        : !mainSuite.mutation
          ? metaUnavailable(mutationCandidates(mainStatuses()))
          : await mutationPhase(root, adapters.get(MAIN_SUITE)!, runs.get(MAIN_SUITE)!, mainStatuses(), config, cache, {
              onProgress: opts.onProgress,
              scopes: await lockedScopes(root, graded.map(({ set }) => set)),
            });
    const mutationMs = scores === null ? null : Date.now() - mutationStart;
    let cacheWarning = '';
    try {
      await cache?.save();
    } catch (e) {
      cacheWarning = `mutation cache not saved: ${(e as Error).message}`;
    }
    if (scores) graded = gradeAll(scores);
    const targets = graded.map(({ set }) => reportPath(root, set.specId));
    // A runner: vitest suite runs under the import guard; an angular suite does not.
    const guardedSuites = new Set(suites.filter((s) => s.name !== MAIN_SUITE && s.runner === 'vitest').map((s) => s.name));
    await mkdir(join(root, '.lemmata', 'reports'), { recursive: true });
    for (const [i, { set, statuses }] of graded.entries()) {
      await writeFile(targets[i]!, renderMarkdown(set, statuses, { witness: config.verify.witness, guardedSuites }));
    }
    const red = graded.some(({ statuses }) => statuses.some((s) => s.color === 'red'));
    let summary = renderSummary(graded);
    if (cacheWarning) summary += cacheWarning + String.fromCharCode(10);
    if (meta) {
      summary += META_WITNESS_LINE + String.fromCharCode(10);
      if (opts.mutation !== false) summary += 'mutation: not available in the Workers pool (verify.witness: meta)' + String.fromCharCode(10);
    }
    // Whenever a set has rules of a non-main suite (run or not), say how that suite's evidence is witnessed and guarded.
    const withRules = new Set(sets.flatMap((set) => set.rules.map((r) => suiteOf(r).name)));
    for (const s of suites) if (s.name !== MAIN_SUITE && withRules.has(s.name)) summary += suiteWitnessLine(s.name, guardedSuites.has(s.name)) + String.fromCharCode(10);
    if (refusals.length > 0) {
      summary += `import guard refused ${refusals.length} import(s):` + String.fromCharCode(10);
      for (const r of refusals) summary += `  ${r.importer ?? '(unknown)'} -> ${r.id} (${r.why})` + String.fromCharCode(10);
    }
    const witnessRefusals = [...runs.values()].flatMap((r) => r.witnessRefusals ?? []);
    if (witnessRefusals.length > 0) {
      summary += `witness sink refused ${witnessRefusals.length} call(s):` + String.fromCharCode(10);
      for (const w of witnessRefusals) summary += `  ${w.caller ?? '(unknown)'} (${w.why}) in ${w.file}` + String.fromCharCode(10);
    }
    // The evidence children get --disable-sigusr1 when this Node has it; without it SIGUSR1 can open the inspector.
    const nodeVersion = opts.nodeVersion ?? process.version;
    const nodeFlags = opts.nodeFlags ?? runningNodeFlags;
    if (selected.length > 0 && !sigusr1Supported(nodeFlags)) summary += sigusr1Line(nodeVersion) + String.fromCharCode(10);
    // POSIX without process.execve: the CLI's launcher (no --disable-sigusr1) is still alive as the evidence's ancestor.
    const launcher = launcherLine(opts.launcher);
    if (selected.length > 0 && launcher !== null) summary += launcher + String.fromCharCode(10);
    // File-mode vitest and ng test children run under Node's permission model when this Node has it (meta mode is the
    // Workers pool: tests run in workerd); without it they run unrestricted, the run-time process guard only.
    const sandboxed = suites.some((s) => (s.runner === 'angular' || s.witness === 'file') && selected.some(inSuite(s)));
    if (sandboxed && permissionFlag(nodeFlags) === null) summary += permissionLine(nodeVersion) + String.fromCharCode(10);
    if (files.length === 0) summary += `WARNING: no evidence files under ${suites.map((s) => s.evidenceDir).join(', ')}` + String.fromCharCode(10);
    const statuses = new Map(graded.flatMap((g) => g.statuses).map((s: RuleStatus) => [s.rule.id, { color: s.color, achieved: s.achieved, reasons: s.reasons }] as const));
    summary += timeLine({ prepare: opts.prepareMs ?? null, typecheck: typecheckMs, tests: testsMs, mutation: mutationMs }) + String.fromCharCode(10);
    return { result: { exitCode: red ? 1 : 0, summary }, statuses };
  } catch (e) {
    if (e instanceof AdapterError) return failRun(`lemmata: test runner problem: ${e.message}`);
    return failRun(`lemmata: ${(e as Error).message}`);
  }
}

/**
 * Each rule's scope from its spec's locked contract; a spec without a locked contract has none. A scope keyed on a rule
 * that is not one of the spec's own is ignored, so one spec's contract never scopes another spec's rule. An invalid
 * contract throws.
 */
async function lockedScopes(root: string, sets: { specId: string; rules: { id: string }[] }[]): Promise<Map<string, string[]>> {
  const scopes = new Map<string, string[]>();
  for (const { specId, rules } of sets) {
    const c = await loadContract(root, specId, 'locked');
    const own = new Set(rules.map((r) => r.id));
    for (const [rule, entries] of Object.entries(c?.scopes ?? {})) if (own.has(rule)) scopes.set(rule, entries);
  }
  return scopes;
}

function metaUnavailable(candidates: string[]): Map<string, MutationScore> | null {
  if (candidates.length === 0) return null;
  return new Map(candidates.map((id) => [id, { covered: 0, killed: 0, score: 0, unavailable: 'Workers pool (verify.witness: meta)' }]));
}

/** The reminder printed whenever files of a suite without a runtime import guard are accepted. */
export const unguardedReminder = (suite: string): string =>
  `${suite} suite evidence runs with no runtime import guard: read these files before relying on them`;

/**
 * Re-hash every covered file into lock.json. Files added or modified under a non-main suite's evidence dir (no
 * runtime import guard) need `allowChanges` and are listed with the reminder; `approved` paths were already
 * reviewed and listed by the caller (promoted drafts, approved edits).
 */
/**
 * The non-main suite a repo path belongs to for approval: a file under its evidence dir, or one of the files
 * ng test loads for it (setup files, tsconfigs, runner config, providers, file replacements, polyfills). Null otherwise.
 */
export function unguardedSuiteOf(root: string, config: Config): (path: string) => string | null {
  const files = new Map<string, string>();
  for (const [name, s] of Object.entries(config.suites)) if (s.runner === 'angular') for (const f of suiteFiles(root, s)) if (!files.has(f)) files.set(f, name);
  return (path) => {
    const s = suiteOfPath(config, path);
    if (s && s.name !== MAIN_SUITE && s.runner === 'angular') return s.name;
    return files.get(path) ?? null;
  };
}

type RefusalKind = 'suite' | 'builtins' | 'package' | 'hand';
const REFUSAL_TEXT: Record<RefusalKind, string> = {
  suite: 'changed evidence or test setup of a suite without a runtime import guard',
  builtins: 'a changed evidence.allowBuiltins or evidence.permissions',
  package: 'a changed package name',
  hand: 'locked rules or contracts edited by hand',
};

/** The refusal header lists only the kinds of change actually present. */
function refusalReasons(kinds: ReadonlySet<RefusalKind>): string {
  const parts = (Object.keys(REFUSAL_TEXT) as RefusalKind[]).filter((k) => kinds.has(k)).map((k) => REFUSAL_TEXT[k]);
  if (parts.length <= 1) return parts.join('');
  if (parts.length === 2) return `${parts[0]} or ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
}

export async function lockAccept(root: string, opts: { allowChanges?: boolean; approved?: ReadonlySet<string> } = {}): Promise<CliResult> {
  try {
    const config = await loadConfig(root);
    const lock = await computeLock(root, config);
    const prior = await readLock(root);
    const old = prior?.files ?? {};
    const unguarded: string[] = [];
    const hit = new Set<string>();
    const kinds = new Set<RefusalKind>();
    const suiteOf = unguardedSuiteOf(root, config);
    for (const [path, hash] of Object.entries(lock.files)) {
      if (opts.approved?.has(path)) continue;
      const change = !Object.hasOwn(old, path) ? 'added' : old[path] !== hash ? 'modified' : null;
      const suite = change ? suiteOf(path) : null;
      if (change && suite) {
        unguarded.push(`${path} (${change})`);
        kinds.add('suite');
        hit.add(suite);
      } else if (change && prior && (path.startsWith('.lemmata/rules/') || path.startsWith('.lemmata/contracts/'))) {
        // A hand edit to a locked rules or contract file can narrow a scope or lower a target_level unseen.
        unguarded.push(`${path} (${change})`);
        kinds.add('hand');
      }
    }
    // Deleting a locked rules or contract file by hand silently drops its rules or scopes.
    for (const path of Object.keys(old)) {
      if (!Object.hasOwn(lock.files, path) && !opts.approved?.has(path) && (path.startsWith('.lemmata/rules/') || path.startsWith('.lemmata/contracts/'))) {
        unguarded.push(`${path} (removed)`);
        kinds.add('hand');
      }
    }
    // A changed test target record re-points what ng test loads; a first lock has no record to compare.
    if (prior && !opts.approved?.has('angular.json')) {
      for (const { suite, violation } of testTargetViolations(prior, lock)) {
        unguarded.push(`${violation.path} (${violation.change})`);
        kinds.add('suite');
        hit.add(suite);
      }
    }
    // A renamed package re-scopes the Symbol.for keys reached modules may use; recording a name into a prior lock
    // that had none is approved the same way. A first lock (no prior) records it freely.
    if (prior) {
      for (const v of packageNameViolations(prior, lock, config)) {
        if (opts.approved?.has(v.path)) continue;
        unguarded.push(`${v.path} (${v.change})`);
        kinds.add('package');
        if (v.path === 'package.json') {
          for (const s of listSuites(config)) if (config.suites?.[s.name]?.runner === 'angular') hit.add(s.name);
        } else {
          const owner = listSuites(config).find((s) => s.root !== null && `${s.root}/package.json` === v.path);
          // a vitest suite runs under the runtime import guard: listed, but no reminder
          if (owner && config.suites?.[owner.name]?.runner === 'angular') hit.add(owner.name);
        }
      }
    }
    // A changed evidence.allowBuiltins changes which Node builtins reached modules may load: approved the same way.
    if (prior && !opts.approved?.has('.lemmata/config.yaml')) {
      const widened = allowBuiltinsViolation(prior, lock);
      if (widened) {
        unguarded.push(`${widened.path} (${widened.change})`);
        kinds.add('builtins');
      }
      // A changed evidence.permissions changes what the processes running evidence may do: approved the same way.
      const perms = permissionsViolation(prior, lock);
      if (perms) {
        unguarded.push(`${perms.path} (${perms.change})`);
        kinds.add('builtins');
      }
    }
    const reminders = listSuites(config)
      .filter((s) => hit.has(s.name))
      .map((s) => unguardedReminder(s.name));
    if (unguarded.length > 0 && !opts.allowChanges) {
      return fail(
        [
          `lemmata: refusing to lock ${refusalReasons(kinds)}; read each, then re-run with --allow-changes:`,
          ...unguarded.map((u) => `  ${u}`),
          ...reminders,
        ].join('\n'),
      );
    }
    await writeLock(root, lock);
    const approved = unguarded.length > 0 ? ['Changes approved:', ...unguarded.map((u) => `  ${u}`), ...reminders].map((l) => l + '\n').join('') : '';
    return { exitCode: 0, summary: `${approved}Locked ${Object.keys(lock.files).length} files.\n` };
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
}
