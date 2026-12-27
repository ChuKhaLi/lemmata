import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, type Config } from './config.js';
import type { SiteTally } from './conformance/grade.js';
import { gradeSites, NOT_TRIED } from './conformance/run.js';
import type { TrialRunner } from './evidence/trial.js';
import { runDraftTrial } from './evidence/trialDrafts.js';
import { previewDrafts, type DraftPlan } from './lock/draft.js';
import { failureLines } from './report/render.js';
import { evidenceDraftsName, listSuites, MAIN_SUITE, type Suite } from './suites.js';
import type { CliResult } from './verify.js';

const NL = '\n';
/** freshSeed: the seed of the fresh conformance inputs (default: a new one). */
export type TrialDeps = { runner?: TrialRunner; onProgress?: (line: string) => void; freshSeed?: number };

/**
 * `lemmata trial`: try everything waiting for review in `.lemmata/drafts/` before it is locked. The drafts go through
 * the checks of `lock --accept`, drafted cases through the real code of every `run` site, drafted evidence through
 * `runDraftTrial`. No model call; nothing is locked and no draft changes. With `suite`, only that suite's evidence.
 */
export async function runTrial(root: string, deps: TrialDeps, opts: { spec?: string; suite?: string }): Promise<CliResult> {
  if (opts.suite !== undefined) return runDraftTrial(root, deps, opts);
  if (!existsSync(join(root, '.lemmata'))) return { exitCode: 2, summary: `lemmata: no .lemmata/ folder in ${root}: run from the repository root (or pass --root)${NL}` };
  try {
    const config = await loadConfig(root);
    const spec = opts.spec === undefined ? {} : { spec: opts.spec };
    const plan = await previewDrafts(root, spec);
    const withEvidence = await suitesWithEvidence(root, config, opts.spec);
    const evidence = withEvidence.some((s) => s.name === MAIN_SUITE);
    if (!('refusal' in plan) && !plan.any) {
      return opts.spec === undefined
        ? { exitCode: 0, summary: `lemmata trial: no drafts to try (.lemmata/drafts/ is empty)${NL}` }
        : { exitCode: 2, summary: `lemmata: no drafts for spec "${opts.spec}" in .lemmata/drafts/ (give the specId written inside the draft, not a file name or path)${NL}` };
    }

    const lines: string[] = [];
    let bad = false;
    if ('refusal' in plan) {
      bad = true;
      lines.push('lock --accept would refuse the drafts (drafted case sets not tried):', ...indent(plan.refusal.trimEnd().split(NL)));
    } else {
      lines.push(plan.needs.length === 0 ? 'lock --accept would take the drafts' : 'lock --accept would take the drafts, with --allow-changes for:', ...indent(plan.needs), ...plan.notes);
      const sites = await trySites(root, config, plan, deps);
      lines.push(...sites.lines);
      bad = sites.bad;
      lines.push(...plan.links.map((id) => `${id}: the drafted link to the code is not tried here; verify proves it`));
      if (plan.evidence) lines.push('new findings in modules that the drafted tests are the first to reach show only at lock --accept');
    }
    lines.push(...withEvidence.filter((s) => s.name !== MAIN_SUITE).map((s) => `evidence drafts of suite ${s.name} not run here${s.trial ? `; run them with --suite ${s.name}` : ': review them by reading them'}`));
    const head: CliResult = { exitCode: bad ? 1 : 0, summary: lines.join(NL) + NL };
    if (!evidence) return head;
    const tests = await runDraftTrial(root, deps, spec);
    return { exitCode: bad && tests.exitCode === 0 ? 1 : tests.exitCode, summary: head.summary + tests.summary };
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${NL}` };
  }
}

/** Text of a harness on a terminal: one line, without control characters. */
const plain = (s: string): string => s.replace(/\p{Cc}+/gu, ' ');
const indent = (lines: string[]): string[] => lines.map((l) => `  ${l}`);
const names = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);

async function suitesWithEvidence(root: string, config: Config, spec: string | undefined): Promise<Suite[]> {
  const out: Suite[] = [];
  for (const s of listSuites(config)) {
    const specs = await names(join(root, '.lemmata', 'drafts', evidenceDraftsName(s.name)));
    if (spec === undefined ? specs.length > 0 : specs.includes(spec)) out.push(s);
  }
  return out;
}

/** Generated inputs without an expected outcome show no answer to be right: at most that sites agree. */
function comparedText(t: SiteTally): string {
  const parts = [
    [t.alike, 'answered like the other sites'],
    [t.unlike, 'unlike another site'],
    [t.unanswered, 'not answered'],
    [t.alone, 'compared with nothing'],
  ].flatMap(([n, what]) => (n === 0 ? [] : [`${n} ${what}`]));
  return parts.length === 0 ? '' : `; generated inputs, no expected outcome: ${parts.join(', ')}`;
}

async function trySites(root: string, config: Config, plan: DraftPlan, deps: TrialDeps): Promise<{ lines: string[]; bad: boolean }> {
  const lines: string[] = [];
  let bad = false;
  const conf = config.conformance;
  const freshSeed = deps.freshSeed ?? randomInt(2 ** 32);
  for (const r of plan.rules) {
    const siteIds = conf?.rules[r.ruleId] ?? [];
    if (!conf || siteIds.length === 0) {
      lines.push(`${r.ruleId}: no site to try the cases at`);
      continue;
    }
    const grade = await gradeSites(
      root,
      conf,
      { ruleId: r.ruleId, siteIds, cases: r.file, reference: r.program, source: r.source },
      { freshSeed, skipReported: true, ...(deps.onProgress ? { onProgress: deps.onProgress } : {}) },
    );
    const skipped = new Set(siteIds.filter((id) => conf.sites[id]!.run === undefined));
    lines.push(`${r.ruleId}:`);
    for (const s of grade.status.sites) {
      const t = Object.hasOwn(grade.tally, s.site) ? grade.tally[s.site] : undefined;
      if (skipped.has(s.site)) lines.push(`  ${s.site}: ${NOT_TRIED}`);
      else if (t === undefined) lines.push(`  ${s.site}: ${s.state}${s.detail === undefined ? '' : ` (${plain(s.detail)})`}`);
      else lines.push(`  ${s.site}: ${t.asked - t.wrong} of ${t.asked} answers right${comparedText(t)}${s.noGenerated === undefined ? '' : ` (examples only: ${s.noGenerated})`}`);
    }
    if (skipped.size === siteIds.length) lines.push('  no site was run: nothing here shows that the code keeps the rule');
    lines.push(...indent(failureLines(grade.status.failures, { show: plain, say: true })));
    // `verify` lets sites agree on an error; before a lock, a harness that cannot take an input is worth a look.
    if (Object.values(grade.tally).some((t) => t.unanswered > 0)) bad = true;
    if (grade.reasons.some((x) => ![...skipped].some((s) => x === `conformance-missing:${s}`))) bad = true;
  }
  return { lines, bad };
}
