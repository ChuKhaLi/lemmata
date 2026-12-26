import { randomInt } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { angularAdapter } from './adapters/angular.js';
import { judgeInsideRepo, witnessModulePath } from './adapters/guardSettings.js';
import { packageAdapter } from './adapters/packageRoot.js';
import { launcherLine } from './reexec.js';
import { permissionFlag, permissionLine, runningNodeFlags, sigusr1Supported, type NodeFlags } from './adapters/permissions.js';
import { AdapterError, type LanguageAdapter, type RunResult, type TypeErrorEntry } from './adapters/types.js';
import { sigusr1Line, vitestAdapter } from './adapters/vitest.js';
import { loadConfig, suiteFiles, type Config } from './config.js';
import type { Cheat, CheatCode } from './evidence/cheats.js';
import { loadContract } from './evidence/contract.js';
import type { RunDeps } from './proof/run.js';
import { proveRules, type ProofStatus } from './proof/verify.js';
import { matchFindings, normalizeFindingText, toBaseline } from './evidence/findings.js';
import { ruleIdsInSource } from './evidence/ruleIds.js';
import type { MutationScore } from './evidence/mutation.js';
import { openMutationCache } from './evidence/mutationCache.js';
import { brokenFromLoadFailures, brokenFromTypeErrors, mutationCandidates, mutationPhase, posix, SETUP_HINT_SHARE, setupShare } from './verify/phases.js';
import type { BrokenFile } from './grade/grade.js';
import { allowBuiltinsViolation, checkLock, permissionsViolation, computeLock, packageNameViolations, readLock, testTargetViolations, writeLock } from './lock/lock.js';
import type { Color, RuleStatus } from './grade/grade.js';
import type { Level, Rule, RuleSet } from './rules/schema.js';
import { listSuites, MAIN_SUITE, suiteOfPath, suiteOfRule, type Suite } from './suites.js';
import { emptyRun, gradeSuites } from './verify/suites.js';
import { fold, scanReach } from './verify/reach.js';
import { prepareFailed, runAllPrepares } from './verify/prepare.js';
import { byPlace, cheatLine, META_WITNESS_LINE, renderMarkdown, renderSummary, suiteWitnessLine } from './report/render.js';
import { reliesOn } from './report/relies.js';
import { loadRuleSets } from './rules/store.js';
import { activeRules, isSuperseded, ruleKey, supersedeState, type SupersedeState } from './rules/supersede.js';
import { collectSite, type SiteInput, type SiteResult } from './conformance/collect.js';
import { applyConformance, gradeConformance, type ConformanceGrade } from './conformance/grade.js';
import { ranAtMs } from './conformance/results.js';
import { exampleOutcomes, freshInputs, lockedReference, meantToDiffer, measureStrength, openStatus, readReference } from './conformance/reference.js';
import { noGenerated, type CaseFile } from './conformance/schema.js';
import type { Program } from './reference/tree.js';
import { casesHash, handedCases, loadCases } from './conformance/store.js';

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

/** `N cheat(s):` and one `  cheat <code> at <file>:<line>[ — <text>]` line each; empty when there are none. */
function cheatBlock(cheats: readonly Cheat[]): string {
  const lines = [...new Set([...cheats].sort(byPlace).map(cheatLine))];
  if (lines.length === 0) return '';
  let out = `${lines.length} cheat${lines.length === 1 ? '' : 's'}:` + String.fromCharCode(10);
  for (const l of lines) out += `  ${l}` + String.fromCharCode(10);
  return out;
}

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

/**
 * cache: read and write the per-rule mutation score cache (opt-in; never when CI is set).
 * acceptTimeouts: serve a cached timeout from its first strike (only acts with the cache).
 * freshSeed: draw the fresh conformance inputs of an earlier run again (default: new ones each run).
 */
export async function verify(
  root: string,
  adapter: LanguageAdapter = vitestAdapter,
  opts: { cache?: boolean; mutation?: boolean; acceptTimeouts?: boolean; freshSeed?: number } = {},
): Promise<CliResult> {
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
    ...(opts.mutation === false ? { mutation: false } : {}),
    ...(opts.acceptTimeouts === true ? { acceptTimeouts: true } : {}),
    conformance: true,
    proofs: true,
    ...(opts.freshSeed === undefined ? {} : { freshSeed: opts.freshSeed }),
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
   * acceptTimeouts: serve a cached timeout from its first strike (default false; only `verify` sets it).
   * conformance: collect and grade the implementation sites of config.conformance (default false; only `verify` sets
   * it: invert's reverted trees change no site, and their harnesses may be heavy).
   * freshSeed: the seed of the fresh conformance inputs (default: a new one).
   * proofs: prove the functions rules are linked to (default false; only `verify` sets it); an object replaces how the
   * solver is found and run (tests).
   */
  opts: { mutation?: boolean; only?: string[]; adapters?: Record<string, LanguageAdapter>; nodeVersion?: string; nodeFlags?: NodeFlags; launcher?: Parameters<typeof launcherLine>[0]; cache?: boolean; acceptTimeouts?: boolean; prepareMs?: number; onProgress?: (line: string) => void; conformance?: boolean; freshSeed?: number; proofs?: boolean | RunDeps } = {},
): Promise<VerifyRun> {
  // The static scan's cheats (approved findings left out), kept for the summary when the test runner then fails.
  let scanned: Cheat[] = [];
  try {
    const config = await loadConfig(root);
    const sets = await loadRuleSets(root);
    if (sets.length === 0) {
      return failRun(`lemmata: no rule sets found in ${join(root, '.lemmata', 'rules')}; nothing to verify.`);
    }
    const state = supersedeState(sets);
    // Evidence tags bare ids: one counts as superseded only when every set that has it has it superseded.
    const supersededId = (id: string): boolean => {
      const owners = sets.filter((set) => set.rules.some((r) => r.id === id));
      return owners.length > 0 && owners.every((set) => isSuperseded(state, set.specId, id));
    };
    const superseded = (set: RuleSet) =>
      set.rules.filter((r) => isSuperseded(state, set.specId, r.id)).map((rule) => ({ rule, by: state.superseded.get(ruleKey(set.specId, rule.id))! }));
    // Before any test runs: an unknown rule id or a case file that does not load stops the run.
    const conformancePlan = opts.conformance === true ? await planConformance(root, config, sets, state, opts.only) : [];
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
    const scan = await scanReach(root, config);
    const { files, helpers, texts, all, reach, importers, importerRuleIds } = scan;
    // Reached-module findings the lock's baseline approved are not cheats; they are only counted in the summary.
    // Runtime refusals (added below) are never matched against the baseline.
    const approvedFindings = matchFindings(scan.reachedFindings, (await readLock(root))?.approvedFindings ?? []).approved;
    const approvedSet = new Set<Cheat>(approvedFindings);
    const cheats = scan.cheats.filter((c) => !approvedSet.has(c));
    scanned = [...cheats];
    const isHelper = new Set(helpers);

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
    // A file whose rule ids are all superseded is not run; a file that also names an active rule, or names none, is.
    const supersededOnly = (f: string): boolean => {
      const ids = ruleIdsInSource(texts.get(f)!);
      return ids.length > 0 && ids.every(supersededId);
    };
    const selected = runnable
      .filter((f) => only === null || ruleIdsInSource(texts.get(f)!).some((id) => only.has(id)))
      .filter((f) => !supersededOnly(f));
    // Known to grading, so a cheat naming no rule in one of them is that file's alone (no orphan tainting every rule).
    // A superseded-only file that a run test reaches still executes inside that run: its rule-less cheats stay orphans.
    const selectedSet = new Set(selected);
    const skipped = new Set(
      files.filter((f) => supersededOnly(f) && ![...(importers.get(fold(f)) ?? [])].some((t) => t !== f && selectedSet.has(t))),
    );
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
    // From the files' text, not from the run: evidence that registers no test must not make its rule an assumption.
    const named = new Set(files.flatMap((f) => ruleIdsInSource(texts.get(f)!)));
    let proofs: Map<string, ProofStatus> | undefined;
    const gradeAll = (mutation: Map<string, MutationScore> | null) =>
      sets.map((set) => ({
        set,
        statuses: gradeSuites({
          rules: activeRules(set, state),
          suites,
          runs,
          suiteOf,
          cheats,
          lock,
          config,
          broken,
          mutation,
          skipped,
          named,
          ...(proofs ? { proofs } : {}),
          mutationRequested: opts.mutation !== false,
        }).map((s) =>
          // A marker naming a rule that no longer exists silences nothing: the rule is graded, and says why.
          state.dangling.has(ruleKey(set.specId, s.rule.id)) ? { ...s, reasons: [...s.reasons, 'superseded-by-missing'] } : s,
        ),
      }));
    let graded = gradeAll(null);
    const meta = config.verify.witness === 'meta';
    // Only main can have a mutation runner; other suites' rules are never candidates.
    const mainStatuses = (): RuleStatus[] => graded.flatMap((g) => g.statuses).filter((s) => suiteOf(s.rule).name === MAIN_SUITE);
    // Meta mode: no mutation runner in the Workers pool, so each L3 candidate carries the reason instead.
    const cache = opts.cache === true ? openMutationCache(root) : null;
    const mutationStart = Date.now();
    // Rules whose Stryker first run went mostly to test-file setup (imports, beforeAll, fixtures): one entry per rule.
    const setupHeavy = new Map<string, number>();
    const scores =
      opts.mutation === false
        ? null
        : !mainSuite.mutation
          ? metaUnavailable(mutationCandidates(mainStatuses()))
          : await mutationPhase(root, adapters.get(MAIN_SUITE)!, runs.get(MAIN_SUITE)!, mainStatuses(), config, cache, {
              onProgress: opts.onProgress,
              acceptTimeouts: opts.acceptTimeouts === true,
              scopes: await lockedScopes(root, graded.map(({ set }) => set)),
              onFirstRun: (id, r) => {
                const share = setupShare(r);
                if (share >= SETUP_HINT_SHARE) setupHeavy.set(id, share);
              },
            });
    const mutationMs = scores === null ? null : Date.now() - mutationStart;
    let cacheWarning = '';
    try {
      await cache?.save();
    } catch (e) {
      cacheWarning = `mutation cache not saved: ${(e as Error).message}`;
    }
    const proofStart = Date.now();
    if (opts.proofs) proofs = await proveRules(root, config, sets, state, { ...(opts.only ? { only: opts.only } : {}), adapter: adapters.get(MAIN_SUITE)!, ...(opts.onProgress ? { onProgress: opts.onProgress } : {}), ...(typeof opts.proofs === 'object' ? { deps: opts.proofs } : {}) });
    const proofMs = proofs && proofs.size > 0 ? Date.now() - proofStart : null;
    if (scores || proofs) graded = gradeAll(scores);
    const conformanceStart = Date.now();
    const conformance = await collectConformance(root, config, conformancePlan, opts.freshSeed ?? randomInt(2 ** 32), opts.onProgress);
    const conformanceMs = conformancePlan.length > 0 ? Date.now() - conformanceStart : null;
    if (conformance.size > 0) {
      graded = graded.map((g) => ({
        ...g,
        statuses: g.statuses.map((s) => {
          const c = conformance.get(s.rule.id);
          return c ? applyConformance(s, c, config) : s;
        }),
      }));
    }
    const targets = graded.map(({ set }) => reportPath(root, set.specId));
    // A runner: vitest suite runs under the import guard; an angular suite does not.
    const guardedSuites = new Set(suites.filter((s) => s.name !== MAIN_SUITE && s.runner === 'vitest').map((s) => s.name));
    // Suites other than main that have rules, run or not: their witness and guard are weaker than main's.
    const withRules = new Set(sets.flatMap((set) => activeRules(set, state).map((r) => suiteOf(r).name)));
    // File-mode vitest and ng test children run under Node's permission model when this Node has it (meta mode is the
    // Workers pool: tests run in workerd); without it they run unrestricted, the run-time process guard only.
    const sandboxed = suites.some((s) => (s.runner === 'angular' || s.witness === 'file') && selected.some(inSuite(s)));
    const unrestricted = sandboxed && permissionFlag(opts.nodeFlags ?? runningNodeFlags) === null;
    const trusted = {
      approvedFindings: approvedFindings.length,
      buildOutputs: config.verify.buildOutputs,
      allowBuiltins: config.evidence.allowBuiltins,
      unrestricted,
      mutationSkipped: opts.mutation === false,
    };
    await mkdir(join(root, '.lemmata', 'reports'), { recursive: true });
    for (const [i, { set, statuses }] of graded.entries()) {
      // Per report: another set's suites say nothing about this one.
      const own = suites.filter((s) => statuses.some((x) => suiteOf(x.rule).name === s.name));
      const relied = reliesOn({
        ...trusted,
        statuses,
        metaSuites: own.filter((s) => s.witness === 'meta').map((s) => s.name),
        unguardedSuites: own.filter((s) => s.name !== MAIN_SUITE && !guardedSuites.has(s.name)).map((s) => s.name),
      });
      const conformanceRules = config.conformance ? { conformanceRules: config.conformance.rules } : {};
      await writeFile(targets[i]!, renderMarkdown(set, statuses, { witness: config.verify.witness, guardedSuites, superseded: superseded(set), reliesOn: relied, ...conformanceRules }));
    }
    // A broken or missing lock fails the run on its own: with every rule superseded or removed by a hand edit,
    // nothing is graded to turn red.
    const lockLine =
      lock === 'missing'
        ? 'lock missing: not-locked (no .lemmata/lock.json); run lemmata lock --accept'
        : lock.length > 0
          ? `lock broken: ${[...new Set(lock.map((v) => `lock:${v.change}:${v.path}`))].sort().join(', ')}; restore the files or run lemmata lock --accept --allow-changes`
          : null;
    const red = lockLine !== null || graded.some(({ statuses }) => statuses.some((s) => s.color === 'red'));
    let summary = renderSummary(
      graded.map((g) => ({ ...g, superseded: superseded(g.set).length })),
      { blocking: lockLine === null ? [] : [lockLine] },
    );
    if (cacheWarning) summary += cacheWarning + String.fromCharCode(10);
    if (setupHeavy.size > 0) {
      const list = [...setupHeavy].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, s]) => `${id} ${Math.round(s * 100)}%`);
      summary += `mostly test-file setup (each mutant pays it again): ${list.join(', ')}` + String.fromCharCode(10);
    }
    if (opts.mutation === false && !meta) summary += 'mutation: skipped (--no-mutation); L3 needs a run with mutation' + String.fromCharCode(10);
    if (meta) {
      summary += META_WITNESS_LINE + String.fromCharCode(10);
      if (opts.mutation !== false) summary += 'mutation: not available in the Workers pool (verify.witness: meta)' + String.fromCharCode(10);
    }
    // Whenever a set has rules of a non-main suite (run or not), say how that suite's evidence is witnessed and guarded.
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
    const nApproved = approvedFindings.length;
    if (nApproved > 0) summary += `${nApproved} approved finding${nApproved === 1 ? '' : 's'} in reached modules` + String.fromCharCode(10);
    summary += cheatBlock(cheats);
    // The evidence children get --disable-sigusr1 when this Node has it; without it SIGUSR1 can open the inspector.
    const nodeVersion = opts.nodeVersion ?? process.version;
    const nodeFlags = opts.nodeFlags ?? runningNodeFlags;
    if (selected.length > 0 && !sigusr1Supported(nodeFlags)) summary += sigusr1Line(nodeVersion) + String.fromCharCode(10);
    // POSIX without process.execve: the CLI's launcher (no --disable-sigusr1) is still alive as the evidence's ancestor.
    const launcher = launcherLine(opts.launcher);
    if (selected.length > 0 && launcher !== null) summary += launcher + String.fromCharCode(10);
    if (unrestricted) summary += permissionLine(nodeVersion) + String.fromCharCode(10);
    // The judge is the code under test when the CLI runs from inside the repo it checks (lemmata checking itself).
    const judge = witnessModulePath();
    if (judgeInsideRepo(root, judge)) summary += `WARNING: the judge runs from inside the repo it checks: ${judge}` + String.fromCharCode(10);
    if (files.length === 0) summary += `WARNING: no evidence files under ${suites.map((s) => s.evidenceDir).join(', ')}` + String.fromCharCode(10);
    const statuses = new Map(graded.flatMap((g) => g.statuses).map((s: RuleStatus) => [s.rule.id, { color: s.color, achieved: s.achieved, reasons: s.reasons }] as const));
    summary += timeLine({ prepare: opts.prepareMs ?? null, typecheck: typecheckMs, tests: testsMs, mutation: mutationMs, proofs: proofMs, conformance: conformanceMs }) + String.fromCharCode(10);
    return { result: { exitCode: red ? 1 : 0, summary }, statuses };
  } catch (e) {
    if (e instanceof AdapterError) {
      return failRun(`lemmata: test runner problem: ${e.message}` + String.fromCharCode(10) + cheatBlock(scanned));
    }
    return failRun(`lemmata: ${(e as Error).message}`);
  }
}

/**
 * Each rule's scope from its spec's locked contract; a spec without a locked contract has none. An invalid contract
 * throws, and that includes a scope keyed on another spec's rule (the schema refuses it). A key of the spec's own
 * prefix naming a rule the spec no longer has is still skipped, so one spec's contract never scopes another's rule.
 */
async function lockedScopes(root: string, sets: { specId: string; rules: { id: string }[] }[]): Promise<Map<string, string[]>> {
  const scopes = new Map<string, string[]>();
  const specOf = new Map(sets.flatMap(({ specId, rules }) => rules.map((r) => [r.id, specId] as const)));
  for (const { specId, rules } of sets) {
    const c = await loadContract(root, specId, 'locked');
    const own = new Set(rules.map((r) => r.id));
    for (const [rule, entries] of Object.entries(c?.scopes ?? {})) {
      if (own.has(rule)) scopes.set(rule, entries);
      // Another spec's rule would be scoped by nobody: say so rather than ignore it. A key naming no rule at all
      // (a rule since dropped) is skipped.
      else if (specOf.has(rule)) {
        throw new Error(`Invalid contract file .lemmata/contracts/${specId}.contract.yaml: scopes.${rule}: ${rule} is not a rule of spec ${specId} (it belongs to ${specOf.get(rule)})`);
      }
    }
  }
  return scopes;
}

/** reference: the rule's locked reference function, if it has one. */
type ConformancePlan = { ruleId: string; siteIds: string[]; cases: CaseFile | null; reference: Program | null };

/**
 * The rules of config.conformance to grade, in id order, each with its locked cases. A rule id no rule set has throws
 * (a typo or a dropped rule would otherwise go ungraded unseen); a superseded rule is skipped, like its evidence.
 * A locked case file that does not load throws naming it: grading cannot proceed without the oracle.
 */
async function planConformance(root: string, config: Config, sets: RuleSet[], state: SupersedeState, only: string[] | undefined): Promise<ConformancePlan[]> {
  const rules = config.conformance?.rules ?? {};
  const known = new Set(sets.flatMap((set) => set.rules.map((r) => r.id)));
  const unknown = Object.keys(rules).filter((id) => !known.has(id)).sort();
  if (unknown.length > 0) throw new Error(`conformance.rules names ${unknown.length === 1 ? 'a rule' : 'rules'} no rule set has: ${unknown.join(', ')}`);
  const active = new Set(sets.flatMap((set) => activeRules(set, state).map((r) => r.id)));
  const plan: ConformancePlan[] = [];
  for (const ruleId of Object.keys(rules).sort()) {
    if (!active.has(ruleId) || (only !== undefined && !only.includes(ruleId))) continue;
    const cases = await loadCases(root, ruleId, 'locked');
    const reference = await lockedReference(root, ruleId, cases);
    plan.push({ ruleId, siteIds: rules[ruleId]!, cases, reference });
  }
  return plan;
}

const DAY_MS = 86_400_000;

/** `conformance R-x api: ran in 3s` / `... ios: reported 2d ago` / `... web: error <detail>`. */
function progressLine(ruleId: string, r: SiteResult, ms: number, now: number): string {
  const what =
    'problem' in r
      ? `${r.problem} ${r.detail}`
      : r.via === 'ran'
        ? `ran in ${Math.round(ms / 1000)}s`
        : `reported ${Math.max(0, Math.floor((now - ranAtMs(r.result)) / DAY_MS))}d ago`;
  return `conformance ${ruleId} ${r.site}: ${what}`;
}

/** Each (rule, site) pair collected once, sites one after another (harnesses can be heavy), then graded per rule. */
async function collectConformance(
  root: string,
  config: Config,
  plan: ConformancePlan[],
  freshSeed: number,
  onProgress: ((line: string) => void) | undefined,
): Promise<Map<string, ConformanceGrade>> {
  const grades = new Map<string, ConformanceGrade>();
  const conf = config.conformance;
  if (!conf) return grades;
  for (const p of plan) {
    const hash = p.cases === null ? null : casesHash(p.cases);
    const results: SiteResult[] = [];
    const running = p.siteIds.filter((id) => conf.sites[id]!.run !== undefined);
    const differ = new Set(p.cases === null ? [] : meantToDiffer(p.cases));
    const exempt = (id: string): boolean => p.cases !== null && noGenerated(p.cases, id) !== undefined;
    const freshSites = running.filter((id) => !differ.has(id) && !exempt(id));
    const fresh =
      p.reference !== null && p.cases!.probes !== undefined && conf.freshInputs > 0 && running.length > 0
        ? freshInputs(p.reference, p.cases!, freshSeed, freshSites.length > 0 ? conf.freshInputs : 0)
        : null;
    for (const id of p.siteIds) {
      const site = conf.sites[id]!;
      const start = Date.now();
      // With no locked cases a harness has nothing to run; a reported result is still read and listed.
      let cases: SiteInput['cases'];
      if (p.cases !== null && hash !== null) {
        const handed = handedCases(p.cases, freshSites.includes(id) ? fresh?.inputs : [], id);
        cases = { bytes: handed.bytes, hash, handedHash: handed.hash };
      }
      const r = await collectSite(root, id, site, { ruleId: p.ruleId, ...(cases ? { cases } : {}) }, conf.timeoutSeconds * 1000);
      onProgress?.(progressLine(p.ruleId, r, Date.now() - start, Date.now()));
      results.push(r);
    }
    const grade = gradeConformance({
      cases: p.cases,
      casesHash: hash,
      sites: conf.sites,
      siteIds: p.siteIds,
      results,
      now: Date.now(),
      maxReportAgeDays: conf.maxReportAgeDays,
      ...(p.reference !== null ? { finer: exampleOutcomes(p.reference, p.cases!) } : {}),
      ...(fresh ? { fresh: { inputs: fresh.inputs, sites: freshSites } } : {}),
    });
    // A `ran` result's file was a temp file, gone by now; a reported one is named so the reader can find it.
    const reported = new Map(results.flatMap((r) => ('via' in r && r.via === 'reported' ? [[r.site, r.file] as const] : [])));
    grade.status.sites = grade.status.sites.map((s) => {
      const file = reported.get(s.site);
      if (file === undefined) return s;
      const rel = relative(root, file);
      // A folder named ..ci inside the root is still inside it.
      const outside = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
      return { ...s, file: outside ? file : posix(rel) };
    });
    if (p.reference !== null) grade.status.open = openStatus(p.reference, (await readReference(root, p.ruleId, 'locked')) ?? '', p.cases!, { sites: conf.sites, siteIds: p.siteIds });
    if (p.reference !== null) grade.status.reference = measureStrength(p.reference, p.cases!, { sites: conf.sites, siteIds: p.siteIds });
    // The line of an exempt site says itself that it gets none.
    const differing = running.filter((id) => differ.has(id) && !exempt(id));
    if (fresh && freshSites.length + differing.length > 0) grade.status.fresh = { seed: freshSeed, count: fresh.inputs.length, sites: freshSites, differ: differing, dropped: fresh.dropped };
    grades.set(p.ruleId, grade);
  }
  return grades;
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

type RefusalKind = 'suite' | 'builtins' | 'package' | 'hand' | 'locked' | 'findings';
const REFUSAL_TEXT: Record<RefusalKind, string> = {
  suite: 'changed evidence or test setup of a suite without a runtime import guard',
  builtins: 'a changed evidence.allowBuiltins or evidence.permissions',
  package: 'a changed package name',
  hand: 'locked rules or contracts edited by hand',
  locked: 'other locked files (config, evidence or protected setup) changed since the lock',
  findings: 'new or changed findings in reached modules',
};

/** How a reached-module finding is listed for review: `finding: <file>:<line> <code> — <text>`. */
const findingLine = (c: Cheat): string => `finding: ${c.file}:${c.line} ${c.code} — ${normalizeFindingText(c.text ?? '')}`;

const isRulesOrContract = (p: string): boolean => p.startsWith('.lemmata/rules/') || p.startsWith('.lemmata/contracts/');

/** The refusal header lists only the kinds of change actually present. */
function refusalReasons(kinds: ReadonlySet<RefusalKind>): string {
  const parts = (Object.keys(REFUSAL_TEXT) as RefusalKind[]).filter((k) => kinds.has(k)).map((k) => REFUSAL_TEXT[k]);
  if (parts.length <= 1) return parts.join('');
  if (parts.length === 2) return `${parts[0]} or ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
}

/**
 * Hash and write lock.json. Without allowChanges it refuses edits since the prior lock that could weaken checking unseen;
 * strict (a re-lock with nothing promoted) refuses an edit to any locked file, config, evidence and protected setup
 * included. `approved`: paths the caller already had approved.
 */
export async function lockAccept(root: string, opts: { allowChanges?: boolean; approved?: ReadonlySet<string>; strict?: boolean } = {}): Promise<CliResult> {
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
      } else if (change && prior && (opts.strict || path.startsWith('.lemmata/rules/') || path.startsWith('.lemmata/contracts/'))) {
        // A hand edit to a locked rules or contract file can narrow a scope or lower a target_level unseen; with
        // strict, so can an edit to config (mutationThreshold), evidence or protected setup.
        unguarded.push(`${path} (${change})`);
        kinds.add(isRulesOrContract(path) ? 'hand' : 'locked');
      }
    }
    // Deleting a locked rules or contract file by hand silently drops its rules or scopes (strict: any locked file).
    for (const path of Object.keys(old)) {
      if (!Object.hasOwn(lock.files, path) && !opts.approved?.has(path) && (opts.strict || path.startsWith('.lemmata/rules/') || path.startsWith('.lemmata/contracts/'))) {
        unguarded.push(`${path} (removed)`);
        kinds.add(isRulesOrContract(path) ? 'hand' : 'locked');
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
    // Reached-module findings (the evidence as it is now, promoted drafts included) against the approved baseline.
    // A first lock records them all and lists them; after it, a new or changed one needs approval. `approved` paths
    // never exempt a finding; baseline entries no longer found drop out of the new baseline.
    // Only findings a baseline can hold are listed: one without an approvable code or a source line stays a cheat at
    // verify whatever is approved here (each fingerprintable finding matches the baseline built from all of them).
    const { reachedFindings } = await scanReach(root, config);
    const baseline = toBaseline(reachedFindings);
    const approvable = matchFindings(reachedFindings, baseline).approved;
    const firstLock: string[] = [];
    if (prior) {
      for (const c of matchFindings(approvable, prior.approvedFindings ?? []).fresh.sort(byPlace)) {
        unguarded.push(findingLine(c));
        kinds.add('findings');
      }
    } else {
      firstLock.push(...approvable.sort(byPlace).map(findingLine));
    }
    lock.approvedFindings = baseline;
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
    const recorded = firstLock.length > 0 ? ['recorded as approved at first lock — read each:', ...firstLock.map((f) => `  ${f}`)].map((l) => l + '\n').join('') : '';
    return { exitCode: 0, summary: `${approved}${recorded}Locked ${Object.keys(lock.files).length} files.\n` };
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
}
