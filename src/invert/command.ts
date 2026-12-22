import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { loadConfig } from '../config.js';
import { ContractSchema } from '../evidence/contract.js';
import { listCovered } from '../lock/lock.js';
import { existsSync } from 'node:fs';
import { ASSUMPTION, type Color } from '../grade/grade.js';
import { readLock } from '../lock/lock.js';
import { LEVELS, type Level } from '../rules/schema.js';
import { verifyRun, type CliResult, type VerifyRun } from '../verify.js';
import { applyForward, applyReverse, commitSubject, createWorktree, isCleanCheckout, isRepoTop, overlayFromCommit, removeFiles, resolveCommit, sourceDiffWithPaths, sweepStaleWorktrees, type Worktree } from './git.js';
import { detectInstall, runInstall } from './install.js';
import { linkNodeModules, unlinkAll } from './link.js';
import { loadRuleSets } from '../rules/store.js';
import { checkSeed, seedExclude, suiteExclude } from '../seed/checks.js';
import { listSuites } from '../suites.js';
import { loadManifest, patchFile, type SeedEntry } from '../seed/manifest.js';
import { seedScope } from '../seed/scope.js';
import { prepareFailed, runAllPrepares, runPrepare } from '../verify/prepare.js';

export type InvertOutcome = 'caught' | 'not-caught' | 'does-not-apply' | 'no-source-changes' | 'breaks-evidence' | 'error';
export type InvertRow = {
  commit: string;
  subject: string;
  outcome: InvertOutcome;
  changed: { ruleId: string; from: Color; to: Color; fromLevel: Level; toLevel: Level; reasons: string[] }[];
  detail: string;
  /** Where the commit was evaluated: HEAD, or at the fix commit itself (with that baseline's red count). */
  where: string;
  /** Evidenced rules whose evidence could not load, type-check or run at the evaluated tree: they could never turn red. */
  unmeasured: string[];
  ms: number;
};

/** The slice of `process` the signal forwarding uses; injectable so tests can emit a fake signal. */
export type SignalProc = {
  pid: number;
  on(sig: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  removeListener(sig: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  kill(pid: number, sig: string): unknown;
};

type Deps = { verifyRun?: typeof verifyRun; install?: typeof runInstall; prepare?: typeof runPrepare; proc?: SignalProc };
type Statuses = Map<string, { color: Color; achieved: Level; reasons: string[] }>;

const NL = String.fromCharCode(10);
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: `lemmata: ${msg}${NL}` });
const firstLine = (s: string): string => s.trim().split(NL)[0] ?? '';
const cell = (s: string): string => s.split('|').join('/').split(NL).join(' ').trim();
const lvl = (l: Level): number => LEVELS.indexOf(l);

/**
 * Rules that went non-red -> red or lost achieved level; rules missing on either side are ignored. So is an assumed
 * rule: nothing checks it, so only something run-wide can turn it red and that says nothing about the revert. A lock
 * violation is kept, since `classify` finds it through the changed rules.
 */
function compare(base: Statuses, after: Statuses): InvertRow['changed'] {
  const out: InvertRow['changed'] = [];
  for (const [ruleId, b] of base) {
    const a = after.get(ruleId);
    if (!a) continue;
    if (b.color === 'assumed' && !a.reasons.some((r) => r.startsWith('lock:'))) continue;
    if ((b.color !== 'red' && a.color === 'red') || lvl(a.achieved) < lvl(b.achieved)) {
      out.push({ ruleId, from: b.color, to: a.color, fromLevel: b.achieved, toLevel: a.achieved, reasons: [...a.reasons] });
    }
  }
  return out;
}

const MEASURED: InvertOutcome[] = ['caught', 'not-caught', 'breaks-evidence'];

/**
 * The score counts only commits evaluated at HEAD: at the commit itself much of HEAD's evidence cannot
 * run (it calls later code), so those rows are reported apart, as are rows that measured nothing.
 */
export function scoreLine(rows: InvertRow[]): string {
  const head = rows.filter((r) => r.where === 'HEAD' && MEASURED.includes(r.outcome));
  const atCommit = rows.filter((r) => r.where.startsWith('at ') && MEASURED.includes(r.outcome));
  const other = rows.length - head.length - atCommit.length;
  const caught = (rs: InvertRow[]) => rs.filter((r) => r.outcome === 'caught').length;
  const apart = [
    ...(atCommit.length > 0 ? [`${atCommit.length} evaluated at the commit itself (${caught(atCommit)} caught there)`] : []),
    ...(other > 0 ? [`${other} other (no source changes, does not apply or error)`] : []),
  ];
  return `${caught(head)}/${head.length} caught at HEAD${apart.length > 0 ? `; not in the score: ${apart.join(', ')}` : ''}`;
}

/** Score for --seeds: approved seeds measured at HEAD; drafts, rejected and rows that measured nothing apart. */
export function seedScoreLine(rows: InvertRow[], notApproved: number): string {
  const measured = rows.filter((r) => MEASURED.includes(r.outcome));
  const caught = measured.filter((r) => r.outcome === 'caught').length;
  const other = rows.length - measured.length;
  const apart = [
    ...(notApproved > 0 ? [`${notApproved} draft or rejected`] : []),
    ...(other > 0 ? [`${other} other (does not apply or error)`] : []),
  ];
  return `${caught}/${measured.length} seeds caught at HEAD${apart.length > 0 ? `; not in the score: ${apart.join(', ')}` : ''}`;
}

const COMMIT_INTRO = (head: string): string[] => [
  `Baseline: HEAD ${head}. Each fix commit has its source changes reverted (current tests and rules kept) and verify re-run.`,
  'A commit whose reverse patch does not apply at HEAD is evaluated at the commit itself ("at <sha>"): HEAD\'s locked rules, evidence, contract modules and package files are overlaid on it, and the baseline is the verify run there.',
];
const SEED_INTRO = (head: string): string[] => [
  `Baseline: HEAD ${head}. Each approved seed (.lemmata/seeds/) is checked again, applied at HEAD, and verify re-run.`,
];

function renderReport(rows: InvertRow[], head: string, score: string, intro: string[]): string {
  const lines = [
    '# lemmata invert',
    '',
    ...intro,
    'Rules present in only one of the two runs are ignored.',
    '',
    score,
    '',
    'A row is "breaks-evidence" when the revert only made the evidence fail to load, type-check or run (for example it removes a function the evidence imports) and no test failed: that is not a catch and is not counted in "caught".',
    '',
    'Every rule that changed is confirmed before it counts: rerun alone with the change it must still be red (or lower), and rerun alone with the change undone it must be back to the baseline. A rule that fails either check is "flaky (not counted)" in the detail and is left out of the outcome.',
    '',
    'A rule is "not measurable" when its evidence could not load, type-check or run at the evaluated tree (for example it calls code added after the commit): it could never turn red, so not-caught says nothing about it.',
    '',
    '| commit | subject | outcome | evaluated | rules changed | not measurable | detail | time |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const changed = r.changed.map((c) => `${c.ruleId} ${c.from} -> ${c.to} (${c.fromLevel} -> ${c.toLevel})${c.reasons.length > 0 ? ` [${c.reasons.slice(0, 3).join(', ')}${c.reasons.length > 3 ? ', ...' : ''}]` : ''}`).join(', ');
    const unmeasured = r.unmeasured.length > 0 ? r.unmeasured.join(', ') : '—';
    lines.push(`| ${r.commit} | ${cell(r.subject)} | ${r.outcome} | ${cell(r.where)} | ${cell(changed)} | ${cell(unmeasured)} | ${cell(firstLine(r.detail))} | ${(r.ms / 1000).toFixed(1)}s |`);
  }
  // A detail's further lines (a failed build's output tail, a git error) go under the table, one block per row.
  const outputs = rows
    .map((r) => ({ commit: r.commit, rest: r.detail.trim().split(NL).slice(1).join(NL).trimEnd() }))
    .filter((o) => o.rest.trim() !== '');
  if (outputs.length > 0) {
    lines.push('', '## Output', '');
    for (const o of outputs) {
      // A fence longer than any backtick run in the output, so the block cannot be closed early.
      const run = Math.max(2, ...(o.rest.match(/`+/g) ?? []).map((m) => m.length));
      const fence = '`'.repeat(run + 1);
      lines.push(`### ${o.commit}`, fence + 'text', o.rest, fence, '');
    }
  }
  lines.push('');
  return lines.join(NL);
}

export async function runInvert(
  root: string,
  commits: string[],
  /** seeds: manifest path relative to the root ('' = .lemmata/seeds/seeds.yaml); scores approved seeds instead of commits. */
  /** spec: verify and score only that spec's rules (faster on repos with several specs). */
  opts: { mutation?: boolean; atCommit?: boolean; seeds?: string; spec?: string },
  deps: Deps = {},
): Promise<CliResult> {
  const rawVerify = deps.verifyRun ?? verifyRun;
  /** Narrowed to `--spec` once the config is read; the whole repo otherwise. */
  let verifyFn: typeof verifyRun = rawVerify;
  const installFn = deps.install ?? runInstall;
  const prepareFn = deps.prepare ?? runPrepare;
  const proc: SignalProc = deps.proc ?? process;
  if (opts.seeds !== undefined && commits.length > 0) return fail('--seeds and commits are mutually exclusive');
  if (opts.seeds === undefined && commits.length === 0) return fail('invert needs at least one commit');
  if (!(await isRepoTop(root))) return fail(`${root} is not the top level of a git repository`);
  // Worktrees an earlier, killed run left behind (their junctions unlinked first). Best effort: never blocks a run.
  await sweepStaleWorktrees(root).catch(() => undefined);

  const config = await loadConfig(root);
  /** invert --spec: the seed check only protects the imports of this spec's evidence, the only evidence that runs. */
  let specRules: string[] | undefined;
  if (opts.spec !== undefined) {
    const sets = await loadRuleSets(root);
    const set = sets.find((s) => s.specId === opts.spec);
    if (!set) return fail(`unknown spec "${opts.spec}"; locked specs: ${sets.map((s) => s.specId).join(', ') || '(none)'}`);
    const scope = set.rules.map((r) => r.id);
    specRules = scope;
    const inScope = new Set(scope);
    // Every run (baseline, inverted, confirm) runs only this spec's evidence and compares only its rules.
    verifyFn = async (dir, adapter, o = {}) => {
      const run = await rawVerify(dir, adapter, { ...o, only: o.only ?? scope });
      return run.statuses ? { ...run, statuses: new Map([...run.statuses].filter(([id]) => inScope.has(id))) } : run;
    };
  }
  let seeds: SeedEntry[] | null = null;
  if (opts.seeds !== undefined) {
    try {
      seeds = await loadManifest(root, opts.seeds === '' ? undefined : opts.seeds);
    } catch (e) {
      return fail((e as Error).message);
    }
  }
  const shas: string[] = [];
  for (const c of commits) {
    try {
      shas.push(await resolveCommit(root, c));
    } catch {
      return fail(`commit "${c}" does not resolve to a commit in this repository`);
    }
  }
  const lock = await readLock(root);
  if (!lock || Object.keys(lock.files).length === 0) return fail('no locked rules; run lemmata lock --accept first');
  if (!(await isCleanCheckout(root, [...Object.keys(lock.files), '.lemmata/lock.json']))) {
    return fail('uncommitted change to a locked file; commit or revert it first (invert compares against HEAD)');
  }

  // Resolved once: a commit made during a long run must not make baseline and inverted runs compare different trees.
  let headSha: string;
  try {
    headSha = await resolveCommit(root, 'HEAD');
  } catch {
    return fail('HEAD does not resolve to a commit in this repository');
  }

  const live = new Set<Worktree>();
  const handlers: [('SIGINT' | 'SIGTERM'), () => void][] = [];
  const detach = (): void => {
    for (const [s, fn] of handlers.splice(0)) proc.removeListener(s, fn);
  };
  /** node_modules junctions made in each worktree (invert.linkNodeModules); removed before the tree is deleted. */
  const treeLinks = new Map<string, string[]>();
  const dispose = async (wt: Worktree): Promise<void> => {
    await unlinkAll(treeLinks.get(wt.dir) ?? []);
    treeLinks.delete(wt.dir);
    await wt.cleanup();
  };
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    const fn = (): void => {
      void Promise.allSettled([...live].map((w) => dispose(w))).finally(() => {
        detach();
        proc.kill(proc.pid, sig);
      });
    };
    handlers.push([sig, fn]);
    proc.on(sig, fn);
  }

  const withTree = async <T>(ref: string, fn: (wt: Worktree) => Promise<T>): Promise<T> => {
    const wt = await createWorktree(root, ref);
    live.add(wt);
    try {
      return await fn(wt);
    } finally {
      await dispose(wt).catch(() => undefined);
      live.delete(wt);
    }
  };
  /** Link or install packages, then run `verify.prepare` (a build needs node_modules). Null when ready, else the error text. */
  const prep = async (dir: string, afterRevert = false): Promise<string | null> => {
    const err = await installPackages(dir);
    return err ?? (await prepareOnly(dir, afterRevert));
  };
  const installPackages = async (dir: string): Promise<string | null> => {
    if (config.invert.linkNodeModules) {
      // Reuse the main checkout's installed packages: no install per worktree.
      treeLinks.set(dir, [...(treeLinks.get(dir) ?? []), ...(await linkNodeModules(root, dir))]);
      return null;
    }
    const command = detectInstall(dir, config.invert.install);
    if (command) {
      const r = await installFn(dir, command, config.invert.timeoutMs);
      if (!r.ok) return r.error;
    }
    // A package root with its own lockfile (not a workspace member) gets no node_modules from the root install.
    for (const [name, s] of Object.entries(config.suites)) {
      if (s.runner !== 'vitest') continue;
      const pkgDir = join(dir, s.root);
      const own = detectInstall(pkgDir, null);
      if (!own) continue;
      const r = await installFn(pkgDir, own, config.invert.timeoutMs);
      if (!r.ok) return `${name} suite (${s.root}): ${r.error}`;
    }
    return null;
  };
  const hasSuitePrepare = Object.values(config.suites).some((s) => s.runner === 'vitest' && s.prepare !== null);
  /** Only `verify.prepare` and the vitest suites' prepares (in their package dirs): after the source of a tree changed (the revert, or undoing it). Never inside verifyRun. */
  const prepareOnly = async (dir: string, afterRevert = false): Promise<string | null> => {
    if (config.verify.prepare === null && !hasSuitePrepare) return null;
    const err = await runAllPrepares(dir, config, prepareFn);
    // With the output tail: a row's table cell shows only the first line, the report lists the rest under the table.
    return err === null ? null : prepareFailed(err, { suffix: afterRevert ? ' after revert' : '', tail: true });
  };
  const isPrepareError = (e: string): boolean => e.startsWith('prepare failed');
  /** Words a prep error for a row: an install error says so, a prepare error already does. */
  const installOrPrepare = (e: string, suffix = ''): string => (isPrepareError(e) ? e : `install failed${suffix}: ${firstLine(e)}`);

  const lockPaths = [...Object.keys(lock.files), '.lemmata/lock.json'];
  const PM_FILES = ['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'pnpm-workspace.yaml'];
  // A lock: reason is never "cannot load": it means a protected file changed, which is an error (see lockAt).
  const LOAD_REASON = /^(evidence-load-failed|type-error|run-error)/;
  const BREAKS_REASON = LOAD_REASON;
  /** The first lock violation in a baseline, if any: nothing measured against that baseline can be trusted. */
  const lockAt = (statuses: NonNullable<VerifyRun['statuses']>): string | null =>
    [...statuses.values()].flatMap((s) => s.reasons).find((r) => r.startsWith('lock:')) ?? null;
  /**
   * A revert whose every changed rule only lost evidence load/type/run (every reason is such a reason or no-evidence)
   * broke the evidence; it proves nothing. A lock: reason means a protected or locked file changed: an error, never a catch.
   */
  const classify = (row: InvertRow): void => {
    const changed = row.changed;
    if (changed.length === 0) {
      row.outcome = 'not-caught';
      return;
    }
    const lockReason = changed.flatMap((c) => c.reasons).find((r) => r.startsWith('lock:'));
    if (lockReason !== undefined) {
      row.outcome = 'error';
      row.detail = `lock violation in the reverted tree: ${lockReason}`;
      return;
    }
    const loadOnly = (c: InvertRow['changed'][number]): boolean =>
      c.reasons.some((r) => BREAKS_REASON.test(r)) && c.reasons.every((r) => BREAKS_REASON.test(r) || r === 'no-evidence');
    row.outcome = changed.every(loadOnly) ? 'breaks-evidence' : 'caught';
  };
  /**
   * A rule that turns red in a full verify under load is not proof. Each changed rule is rerun alone in the changed
   * tree (it must still be changed against `ref`), then alone with the change undone (it must be back to `ref`).
   * The rest are flaky: dropped from `changed`, named in the detail, and the row is classified again.
   * Rows that are not caught or breaks-evidence (an error, a lock violation) are left as they are.
   */
  const confirm = async (dir: string, ref: Statuses, row: InvertRow, undo: () => Promise<{ ok: true } | { ok: false; error: string }>): Promise<void> => {
    if (row.outcome !== 'caught' && row.outcome !== 'breaks-evidence') return;
    const only = row.changed.map((c) => c.ruleId);
    const v = { mutation: opts.mutation === true, only };
    const changedIn = async (): Promise<Set<string> | null> => {
      const run = await verifyFn(dir, undefined, v);
      return run.statuses ? new Set(compare(ref, run.statuses).map((c) => c.ruleId)) : null;
    };
    const withChange = await changedIn();
    const undone = await undo();
    if (!undone.ok) throw new Error(`cannot undo the change to confirm the catch: ${undone.error}`);
    // The tree's source changed back: rebuild so the rerun does not see the other side's build.
    const rebuilt = await prepareOnly(dir);
    if (rebuilt !== null) throw new Error(rebuilt);
    const without = await changedIn();
    const flaky: string[] = [];
    row.changed = row.changed.filter((c) => {
      const why =
        withChange === null ? 'verify failed when rerun alone with the change'
        : !withChange.has(c.ruleId) ? 'green when rerun alone with the change'
        : without === null ? 'verify failed when rerun alone without the change'
        : without.has(c.ruleId) ? 'red when rerun alone without the change'
        : null;
      if (why !== null) flaky.push(`${c.ruleId} (${why})`);
      return why === null;
    });
    if (flaky.length === 0) return;
    row.detail = [row.detail, `flaky (not counted): ${flaky.join(', ')}`].filter((s) => s !== '').join('; ');
    classify(row);
  };
  /**
   * When every evidenced rule is red because its evidence cannot load, type-check or run, nothing can be
   * measured against this baseline. A rule with no evidence file is red on its own; a rule whose evidence
   * failed to load carries no-evidence too, so those are kept.
   */
  /** Evidenced rules that are red because their evidence cannot load, type-check or run. */
  const unmeasurable = (statuses: NonNullable<VerifyRun['statuses']>): string[] =>
    [...statuses]
      .filter(([, s]) => s.color === 'red' && s.reasons.some((r) => LOAD_REASON.test(r)))
      .map(([id]) => id)
      .sort();
  const evidenceNotRunning = (statuses: NonNullable<VerifyRun['statuses']>): string | null => {
    const ev = [...statuses.values()].filter((s) => !s.reasons.some((r) => r === 'no-evidence' || r === ASSUMPTION) || s.reasons.some((r) => LOAD_REASON.test(r)));
    if (ev.length === 0 || !ev.every((s) => s.color === 'red' && s.reasons.some((r) => LOAD_REASON.test(r)))) return null;
    const why = ev.flatMap((s) => s.reasons).find((r) => LOAD_REASON.test(r)) ?? 'evidence is red';
    return `every evidenced rule is red (${why.slice(0, 200)})`;
  };
  const pmSnapshot = async (dir: string): Promise<string> => {
    const parts: string[] = [];
    for (const f of PM_FILES) parts.push(f + ':' + (await readFile(join(dir, f)).then((b) => createHash('sha1').update(b).digest('hex'), () => '-')));
    return parts.join(NL);
  };

  /**
   * Evaluate in ONE worktree at the commit itself: overlay HEAD's locked files, contract modules and package files,
   * install, verify (baseline "at c"), reverse-apply the source diff there, verify again, compare.
   */
  const evaluateAtCommit = async (sha: string, patch: string, touchedPaths: string[], row: InvertRow): Promise<void> => {
    const short = sha.slice(0, 8);
    const broken = (why: string): void => {
      row.outcome = 'error';
      row.detail = `evidence does not run at ${short}: ${why}`;
    };
    row.where = `at ${short}`;
    await withTree(sha, async (wt) => {
      const overlaid = await overlayFromCommit(wt.dir, headSha, [...lockPaths, ...PM_FILES]);
      // Whatever the lock covers at c but HEAD's lock does not, and package files HEAD lacks, must not survive the overlay.
      const keep = new Set(lockPaths);
      const stale = [
        ...(await listCovered(wt.dir, config)).filter((p) => !keep.has(p)),
        ...PM_FILES.filter((f) => !overlaid.includes(f) && existsSync(join(wt.dir, f))),
      ];
      const { removed, skipped } = await removeFiles(wt.dir, stale);
      const modules: string[] = [];
      for (const p of overlaid.filter((f) => /^\.lemmata\/contracts\/[^/]+\.contract\.yaml$/.test(f))) {
        try {
          const parsed = ContractSchema.parse(parse(await readFile(join(wt.dir, p), 'utf8')));
          modules.push(...parsed.entries.filter((e) => e.origin === 'proposed').map((e) => e.module));
        } catch (e) {
          return broken(`cannot read locked contract ${p}: ${firstLine((e as Error).message)}`);
        }
      }
      const touched = new Set(touchedPaths);
      const kept = [...new Set(modules)].filter((m) => touched.has(m));
      const moduleFiles = await overlayFromCommit(wt.dir, headSha, [...new Set(modules)].filter((m) => !touched.has(m)));
      overlaid.push(...moduleFiles);
      const overlay = `overlaid ${overlaid.length} file(s) from HEAD${removed.length > 0 ? `, removed ${removed.length} stale` : ''}${skipped.length > 0 ? `, skipped ${skipped.length} unsafe path(s)` : ''}${kept.length > 0 ? `; kept the commit's own version of proposed module(s) it touches: ${kept.join(', ')}` : ''}`;

      const err = await prep(wt.dir);
      if (err) return broken(installOrPrepare(err));
      const first = await verifyFn(wt.dir, undefined, { mutation: opts.mutation === true });
      if (!first.statuses) return broken(`verify failed: ${firstLine(first.result.summary)}`);
      const at = first.statuses;
      const red = [...at.values()].filter((s) => s.color === 'red').length;
      row.where = `at ${short} (${red}/${at.size} red)`;
      const atLock = lockAt(at);
      if (atLock) {
        row.outcome = 'error';
        row.detail = `lock violation at ${short} after the overlay: ${atLock.slice(0, 200)}`;
        return;
      }
      const notRunning = evidenceNotRunning(at);
      if (notRunning) return broken(notRunning);
      row.unmeasured = unmeasurable(at);

      const pmBefore = await pmSnapshot(wt.dir);
      const applied = await applyReverse(wt.dir, patch);
      if (!applied.ok) {
        row.outcome = 'does-not-apply';
        row.detail = `does not apply at HEAD or at ${short}: ${applied.error}`;
        return;
      }
      // Package files changed: link/install again; the build is rerun after every revert, changed or not.
      const err2 = (await pmSnapshot(wt.dir)) !== pmBefore ? await prep(wt.dir, true) : await prepareOnly(wt.dir, true);
      if (err2) return broken(installOrPrepare(err2, ' after revert'));
      const run = await verifyFn(wt.dir, undefined, { mutation: opts.mutation === true });
      if (!run.statuses) {
        row.detail = `verify failed after revert: ${firstLine(run.result.summary)}`;
        return;
      }
      row.changed = compare(at, run.statuses);
      row.detail = overlay;
      classify(row);
      await confirm(wt.dir, at, row, () => applyForward(wt.dir, patch));
    });
  };

  try {
    const baseline = await withTree(headSha, async (wt) => {
      const err = await prep(wt.dir);
      if (err) return { error: err } as const;
      return { run: await verifyFn(wt.dir, undefined, { mutation: opts.mutation === true }) } as const;
    });
    if ('error' in baseline) {
      const e = baseline.error ?? '';
      return fail(isPrepareError(e) ? `baseline ${e}` : `baseline install failed: ${e}`);
    }
    if (!baseline.run.statuses) return { exitCode: 2, summary: baseline.run.result.summary };
    const base = baseline.run.statuses;
    const headLock = lockAt(base);
    if (headLock) return fail(`lemmata invert: lock violation at HEAD (${headSha.slice(0, 8)}): ${headLock.slice(0, 200)}`);
    // A baseline whose evidence cannot run would report every commit as not-caught: stop instead.
    const baseBroken = evidenceNotRunning(base);
    if (baseBroken) return fail(`lemmata invert: evidence does not run at HEAD (${headSha.slice(0, 8)}): ${baseBroken}`);
    const headUnmeasured = unmeasurable(base);

    if (seeds !== null) {
      const sourceOpts = {
        exts: config.init.sourceExtensions,
        exclude: seedExclude(config),
        evidenceDirs: listSuites(config).map((x) => x.evidenceDir),
        tsconfig: config.verify.tsconfig,
        onlyRules: specRules,
      };
      const approved = seeds.filter((e) => e.status === 'approved');
      const rows: InvertRow[] = [];
      for (const e of approved) {
        const t0 = Date.now();
        const row: InvertRow = { commit: `seed ${e.id}`, subject: e.subject, outcome: 'error', changed: [], detail: '', where: 'HEAD (seed)', unmeasured: headUnmeasured, ms: 0 };
        try {
          const patch = await readFile(patchFile(root, e.id), 'utf8').catch(() => null);
          if (patch === null) row.detail = `patch file missing: .lemmata/seeds/${e.id}.patch`;
          else {
            // A hand-edited seed is checked again: only its allowed source files, applies, no new type errors.
            // The allowed set is recomputed from the fix commit and narrowed by `files`: editing the
            // manifest can narrow a seed's scope, never widen it.
            const sha = await resolveCommit(root, e.commit).catch(() => null);
            if (sha === null) throw new Error(`seed commit ${e.commit} does not resolve in this repository`);
            const scope = (await seedScope(root, sha, sourceOpts)).allowed;
            const chk = await checkSeed(root, patch, e.files.filter((f) => scope.includes(f)), sourceOpts);
            if (!chk.ok) {
              const moved = chk.problems.every((p) => p.startsWith('does not apply at HEAD'));
              row.outcome = moved ? 'does-not-apply' : 'error';
              row.detail = `${moved ? '' : 'seed check failed: '}${chk.problems.join('; ')}`;
            } else {
              await withTree(headSha, async (wt) => {
                const applied = await applyForward(wt.dir, patch);
                if (!applied.ok) {
                  row.outcome = 'does-not-apply';
                  row.detail = applied.error;
                  return;
                }
                const err = await prep(wt.dir);
                if (err) {
                  row.detail = err;
                  return;
                }
                const run = await verifyFn(wt.dir, undefined, { mutation: opts.mutation === true });
                if (!run.statuses) {
                  row.detail = `verify failed after the seed: ${firstLine(run.result.summary)}`;
                  return;
                }
                row.changed = compare(base, run.statuses);
                classify(row);
                await confirm(wt.dir, base, row, () => applyReverse(wt.dir, patch));
              });
            }
          }
        } catch (err) {
          row.outcome = 'error';
          row.detail = (err as Error).message;
        }
        row.ms = Date.now() - t0;
        rows.push(row);
      }
      const head = headSha.slice(0, 8);
      const dir = join(root, '.lemmata', 'reports');
      await mkdir(dir, { recursive: true });
      const score = seedScoreLine(rows, seeds.length - approved.length);
      await writeFile(join(dir, 'invert-seeds.md'), renderReport(rows, head, score, SEED_INTRO(head)));
      return {
        exitCode: 0,
        summary: [
          `lemmata invert: ${score}`,
          ...rows.map((r) => `  ${r.commit} ${r.outcome}${r.detail ? ` (${firstLine(r.detail)})` : ''} ${r.subject}`),
          'report: .lemmata/reports/invert-seeds.md',
          '',
        ].join(NL),
      };
    }

    const rows: InvertRow[] = [];
    for (const sha of shas) {
      const t0 = Date.now();
      const row: InvertRow = { commit: sha.slice(0, 8), subject: '', outcome: 'error', changed: [], detail: '', where: '-', unmeasured: [], ms: 0 };
      try {
        row.subject = await commitSubject(root, sha);
        const { patch, paths: touchedPaths } = await sourceDiffWithPaths(root, sha, {
          exts: config.init.sourceExtensions,
          exclude: suiteExclude(config),
        });
        if (patch === '') {
          row.outcome = 'no-source-changes';
          row.detail = 'only tests, docs or non-source files changed';
        } else {
          let settledAtHead = false;
          if (opts.atCommit !== true) {
            settledAtHead = await withTree(headSha, async (wt) => {
              // Applicability first: a commit that falls back to at-commit must not pay for a wasted install.
              const applied = await applyReverse(wt.dir, patch);
              if (!applied.ok) return false;
              const err = await prep(wt.dir, true);
              if (err) {
                row.detail = err;
                return true;
              }
              const run = await verifyFn(wt.dir, undefined, { mutation: opts.mutation === true });
              if (!run.statuses) {
                row.detail = `verify failed after revert: ${firstLine(run.result.summary)}`;
                return true;
              }
              row.changed = compare(base, run.statuses);
              classify(row);
              await confirm(wt.dir, base, row, () => applyForward(wt.dir, patch));
              return true;
            });
          }
          if (settledAtHead) {
            row.where = 'HEAD';
            row.unmeasured = headUnmeasured;
          }
          else await evaluateAtCommit(sha, patch, touchedPaths, row);
        }
      } catch (e) {
        row.outcome = 'error';
        row.detail = (e as Error).message;
      }
      row.ms = Date.now() - t0;
      rows.push(row);
    }

    const head = headSha.slice(0, 8);
    const dir = join(root, '.lemmata', 'reports');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'invert.md'), renderReport(rows, head, scoreLine(rows), COMMIT_INTRO(head)));
    const summary = [
      `lemmata invert: ${scoreLine(rows)}${rows.some((r) => r.outcome === 'breaks-evidence') ? ' (breaks-evidence rows only broke the evidence; they are not counted as caught)' : ''}`,
      ...rows.map(
        (r) =>
          `  ${r.commit} ${r.outcome}${r.unmeasured.length > 0 ? ` [${r.unmeasured.length} rule(s) not measurable]` : ''}${r.detail ? ` (${firstLine(r.detail)})` : ''} ${r.subject}`,
      ),
      'report: .lemmata/reports/invert.md',
      '',
    ].join(NL);
    return { exitCode: 0, summary };
  } finally {
    detach();
    await Promise.allSettled([...live].map((w) => w.cleanup()));
  }
}
