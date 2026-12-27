#!/usr/bin/env node
import { resolve } from 'node:path';
import { Command, CommanderError } from 'commander';
import { loadConfig } from './config.js';
import { createClaudeClient } from './llm/claude.js';
import { CostMeter } from './llm/meter.js';
import type { LlmClient } from './llm/types.js';
import { runEvidence } from './evidence/command.js';
import { runTrial } from './trial.js';
import { draftCases } from './conformance/draft.js';
import { draftProofs } from './proof/draft.js';
import { runInit } from './init/command.js';
import { runInvert } from './invert/command.js';
import { runSeed } from './seed/command.js';
import { acceptDrafts, lockDraft } from './lock/draft.js';
import { runCheckPlan } from './plan/check.js';
import { defaultReviewers } from './review/review.js';
import { superpowersAdapter } from './specs/superpowers.js';
import { checkSuperseded } from './supersede/check.js';
import { reexecWithSigusr1Disabled } from './reexec.js';
import { addTrialFlags } from './trialFlag.js';
import { verify, type CliResult } from './verify.js';
import { rootDir } from './root.js';

function finish(r: CliResult): void {
  (r.exitCode === 2 ? process.stderr : process.stdout).write(r.summary);
  process.exitCode = r.exitCode;
}

const program = new Command();
// Set before adding commands so subcommands inherit it: usage errors must exit 2, not 1.
program.exitOverride();
program.name('lemmata').description('Check AI-written code against locked spec rules');

program
  .command('verify')
  .option('--root <dir>', 'repository root', '.')
  .option('--cache', 'read and write the per-rule mutation score cache (outside the repo; ignored when CI is set)')
  .option('--no-mutation', 'skip mutation testing: rules grade at most L2 (a quick check; the cache is left as it is)')
  .option('--accept-timeouts', 'with --cache, serve a rule whose last run timed out from the cache instead of running it again')
  .option('--fresh-seed <n>', 'try the fresh conformance inputs of an earlier run again (its report names the seed)')
  .action(async (o: { root: string; cache?: boolean; mutation: boolean; acceptTimeouts?: boolean; freshSeed?: string }) => {
    const freshSeed = o.freshSeed === undefined ? undefined : Number(o.freshSeed);
    if (freshSeed !== undefined && !(/^\d+$/.test(o.freshSeed!) && freshSeed < 2 ** 32)) return finish({ exitCode: 2, summary: 'lemmata: --fresh-seed takes a whole number from 0 to 4294967295\n' });
    if (o.acceptTimeouts && !o.cache) return finish({ exitCode: 2, summary: 'lemmata: --accept-timeouts only applies with --cache\n' });
    finish(await verify(rootDir(o.root), undefined, { cache: o.cache === true, mutation: o.mutation, acceptTimeouts: o.acceptTimeouts === true, ...(freshSeed === undefined ? {} : { freshSeed }) }));
  });

type LockOpts = { accept?: boolean; allowChanges?: boolean; keepDrafts?: boolean; checkSuperseded?: boolean; spec?: string; root: string };

async function lock(o: LockOpts): Promise<CliResult> {
  const root = rootDir(o.root);
  if (o.checkSuperseded && o.accept) return { exitCode: 2, summary: 'lemmata: --check-superseded writes proposals only; run it without --accept\n' };
  if (o.allowChanges && !o.accept) return { exitCode: 2, summary: 'lemmata: --allow-changes only applies with --accept\n' };
  if (o.keepDrafts && !o.accept) return { exitCode: 2, summary: 'lemmata: --keep-drafts only applies with --accept\n' };
  try {
    if (o.accept) return await acceptDrafts(root, { allowChanges: o.allowChanges === true, keepDrafts: o.keepDrafts === true, spec: o.spec });
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    // API backend: throws before any call when the model has no price.
    const extractor = createClaudeClient(config, meter);
    if (o.checkSuperseded) return await checkSuperseded(root, { adapter: superpowersAdapter, extractor, reviewers: [], skipped: [], meter }, { spec: o.spec });
    const { reviewers, skipped } = defaultReviewers(config, meter);
    return await lockDraft(root, { adapter: superpowersAdapter, extractor, reviewers, skipped, meter }, { spec: o.spec });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}\n` };
  }
}

program
  .command('lock')
  .description('draft rules from specs with the LLM; with --accept, promote reviewed drafts to locked rules')
  .option('--accept', 'promote drafts to locked rules and hash them (no LLM calls)')
  .option('--allow-changes', 'with --accept: approve changes to or removal of already-locked rules, and changed evidence, setup files or test target of a suite without a runtime import guard (web)')
  .option('--keep-drafts', 'with --accept: promote no drafts, only re-lock already-locked files (e.g. an edited config) and leave every draft pending')
  .option(
    '--check-superseded',
    'for specs already locked: propose which locked rules of older specs the newer specs replace (.lemmata/drafts/<specId>.supersedes.yaml); drafts no rules',
  )
  .option('--spec <pathOrSpecId>', 'draft only this spec (repo-relative path); with --accept, promote only this spec\'s drafts (a specId, e.g. cover-cap); with --check-superseded, check this locked spec both ways')
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: LockOpts) => finish(await lock(o)));

async function checkPlanCmd(o: { plan?: string; spec?: string; root: string }): Promise<CliResult> {
  const root = rootDir(o.root);
  try {
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    // Built lazily, after the lock checks; the API backend throws when the model has no price.
    const llm = (): LlmClient => createClaudeClient(config, meter);
    return await runCheckPlan(root, { adapter: superpowersAdapter, llm, meter }, { plan: o.plan, spec: o.spec });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` };
  }
}

program
  .command('check-plan')
  .description('compare locked rules against an implementation plan and report rules it does not cover')
  .option('--plan <path>', 'check only this plan (repo-relative path)')
  .option('--spec <specId>', 'rule set to check against (default: the plan **Spec:** header)')
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: { plan?: string; spec?: string; root: string }) => finish(await checkPlanCmd(o)));

async function evidenceCmd(o: { spec?: string; rule?: string[]; trial?: boolean; suite?: string; survivors?: boolean; all?: boolean; root: string }): Promise<CliResult> {
  const root = rootDir(o.root);
  try {
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    // Built lazily, after the lock checks; the API backend throws when the model has no price.
    const llm = (): LlmClient => createClaudeClient(config, meter);
    return await runEvidence(root, { adapter: superpowersAdapter, llm, meter }, {
      spec: o.spec,
      rules: o.rule,
      trial: o.trial,
      suite: o.suite,
      survivors: o.survivors,
      all: o.all,
      onPlan: (line) => process.stderr.write(line),
    });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` };
  }
}

async function seedCmd(commits: string[], o: { force?: boolean; root: string }): Promise<CliResult> {
  const root = rootDir(o.root);
  try {
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    const llm = (): LlmClient => createClaudeClient(config, meter);
    return await runSeed(root, commits, { force: o.force === true }, { llm, meter });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` };
  }
}

program
  .command('seed')
  .description(
    'turn old fix commits into draft patches that bring each bug back at HEAD (.lemmata/seeds/; review, set status: approved, then invert --seeds)',
  )
  .argument('<commits...>', 'fix commits to seed')
  .option('--force', 'replace seeds already approved or rejected')
  .option('--root <dir>', 'repository root', '.')
  .action(async (commits: string[], o: { force?: boolean; root: string }) => finish(await seedCmd(commits, o)));

addTrialFlags(
  program
    .command('evidence')
    .description('draft rule-tagged evidence tests and an interface contract from locked rules (review, then lock --accept)')
    .option('--spec <specId>', 'draft evidence for this rule set only')
    .option('--rule <id...>', 'draft evidence for exactly these rule ids (even if already tagged)')
    .option('--suite <name>', 'draft evidence for the rules of this suite only (default: main)')
    .option('--all', 'draft every rule without evidence, not only the blocking ones (criticality in blockOn)')
    .option(
      '--survivors',
      "with --rule: draft <ruleId>.mutants.test.ts files aimed at each rule's surviving mutants from the last verify --cache (main suite only)",
    ),
)
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: { spec?: string; rule?: string[]; trial?: boolean; suite?: string; survivors?: boolean; all?: boolean; root: string }) =>
    finish(await evidenceCmd(o)),
  );

async function conformanceDraftCmd(o: { rule: string[]; reference?: boolean; sequence?: boolean; root: string }): Promise<CliResult> {
  const root = rootDir(o.root);
  try {
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    // API backend: throws before any call when the model has no price.
    return await draftCases(root, { llm: createClaudeClient(config, meter), meter }, o.rule, { reference: o.reference === true, sequence: o.sequence === true });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` };
  }
}

program
  .command('conformance')
  .description('shared cases that every implementation site of a rule must pass')
  .command('draft')
  .description('draft the case set of each rule with the LLM (.lemmata/drafts/<ruleId>.cases.json; review, then lock --accept)')
  .requiredOption('--rule <id...>', 'rules to draft cases for (each must have sites in conformance.rules)')
  .option('--reference', 'also draft a reference function per rule, which gives every probe its expected outcome; run again after an edit to refresh the review (no model call when the files are there)')
  .option('--sequence', 'ask for cases of several steps, compared step by step and at the end (without it the model decides from the rule)')
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: { rule: string[]; reference?: boolean; sequence?: boolean; root: string }) => finish(await conformanceDraftCmd(o)));

async function proofDraftCmd(o: { rule: string[]; function?: string; root: string }): Promise<CliResult> {
  const root = rootDir(o.root);
  try {
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    return await draftProofs(root, { llm: createClaudeClient(config, meter), meter }, o.rule, o.function === undefined ? {} : { function: o.function });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` };
  }
}

program
  .command('proof')
  .description('prove a function of the repo equal to the reference of a rule (L4; needs the z3-solver package)')
  .command('draft')
  .description('draft what is missing of the case set, reference and link of each rule with the LLM and try the proof (review, then lock --accept); no model call for files that are there')
  .requiredOption('--rule <id...>', 'rules to draft for')
  .option('--function <file#name>', "the function that decides the rule (default: the ones the rule's contract names); with one --rule only")
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: { rule: string[]; function?: string; root: string }) => finish(await proofDraftCmd(o)));

program
  .command('trial')
  .description(
    'try the drafts waiting for review (.lemmata/drafts/): whether lock --accept would take them, what the implementation sites answer to drafted cases, and which drafted tests do not pass; no model call, nothing is locked or changed',
  )
  .option('--spec <specId>', 'try the drafts of this spec only')
  .option('--suite <name>', 'run only the evidence drafts of this suite')
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: { spec?: string; suite?: string; root: string }) =>
    finish(await runTrial(rootDir(o.root), { onProgress: (line) => void process.stderr.write(`${line}\n`) }, { spec: o.spec, suite: o.suite })),
  );

async function initCmd(o: { spec?: string; expect?: string; root: string }): Promise<CliResult> {
  const root = rootDir(o.root);
  try {
    const config = await loadConfig(root);
    const meter = new CostMeter(root, config.costCeilingUsd);
    // Built lazily, after the spec checks; the API backend throws when the model has no price.
    const llm = (): LlmClient => createClaudeClient(config, meter);
    return await runInit(root, { adapter: superpowersAdapter, llm, meter }, { spec: o.spec, expect: o.expect === undefined ? undefined : resolve(o.expect) });
  } catch (e) {
    return { exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` };
  }
}

program
  .command('init')
  .description('audit existing code against spec rules (reads code and sends it to the model; writes reports under .lemmata/reports/init/ and appends to .lemmata/costs.jsonl)')
  .option('--spec <path|specId>', 'audit only this spec (repo-relative path or specId)')
  .option('--expect <file>', 'YAML list of known deviations (relative to the current directory); the summary reports how many were found')
  .option('--root <dir>', 'repository root', '.')
  .action(async (o: { spec?: string; expect?: string; root: string }) => finish(await initCmd(o)));

program
  .command('invert')
  .description('revert old fix commits (source only) in a throwaway worktree and report which rules turn red; with --seeds, apply approved seeds instead')
  .argument('[commits...]', 'fix commits to revert (not with --seeds)')
  .option('--seeds [manifest]', 'score approved seeds from the manifest (default .lemmata/seeds/seeds.yaml) instead of commits')
  .option('--mutation', 'run mutation testing in each verify run')
  .option('--at-commit', 'evaluate every commit at the commit itself (HEAD rules/evidence overlaid) instead of at HEAD; by default this is only the fallback when the reverse patch does not apply at HEAD')
  .option('--spec <specId>', "verify and score only this spec's rules (faster when the repo has several specs)")
  .option('--root <dir>', 'repository root', '.')
  .action(async (commits: string[], o: { seeds?: string | boolean; mutation?: boolean; atCommit?: boolean; spec?: string; root: string }) => {
    try {
      const seeds = o.seeds === undefined ? undefined : o.seeds === true ? '' : String(o.seeds);
      finish(await runInvert(rootDir(o.root), commits, { mutation: o.mutation === true, atCommit: o.atCommit === true, seeds, spec: o.spec }));
    } catch (e) {
      finish({ exitCode: 2, summary: `lemmata: ${(e as Error).message}${String.fromCharCode(10)}` });
    }
  });

// The evidence forks run under Node's permission model, this process does not: re-run it with --disable-sigusr1 so a
// fork cannot open its inspector with SIGUSR1 (POSIX). The re-run does the work; this process only waits.
if (!(await reexecWithSigusr1Disabled())) {
  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    if (!(e instanceof CommanderError)) throw e;
    // help/version exit 0; every other commander exit is a usage error (commander already printed it).
    process.exitCode = e.exitCode === 0 ? 0 : 2;
  }
}
