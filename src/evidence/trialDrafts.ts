import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'tinyglobby';
import { permissionsNonDefault } from '../adapters/permissions.js';
import { vitestAdapter } from '../adapters/vitest.js';
import { loadConfig } from '../config.js';
import { MAIN_SUITE, evidenceDraftsName, listSuites } from '../suites.js';
import type { CliResult } from '../verify.js';
import { prepareFailed, runPrepare } from '../verify/prepare.js';
import { removeStaleTrialFiles, trialRun, type TrialRunner } from './trial.js';
import { isEvidenceFilePath } from './writer.js';

const NL = String.fromCharCode(10);
const firstLine = (s: string): string => s.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? '';

/**
 * `lemmata trial`: run the evidence drafts waiting for review (`.lemmata/drafts/evidence[-<suite>]/<specId>/`) against
 * the current code, the way `evidence --trial` runs a new batch, and list every test that does not pass. No model
 * call; the drafts are not changed (edit them, run this again, then `lock --accept`). Like the trial, this runs
 * unreviewed tests on this machine with only basic system environment variables: it is not isolation.
 */
export async function runDraftTrial(
  root: string,
  deps: { runner?: TrialRunner },
  opts: { spec?: string; suite?: string },
): Promise<CliResult> {
  const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg + NL });
  try {
    const config = await loadConfig(root);
    const suites = listSuites(config);
    const suite = suites.find((s) => s.name === (opts.suite ?? MAIN_SUITE));
    if (!suite) return fail(`lemmata: unknown suite "${opts.suite}"; known suites: ${suites.map((s) => s.name).join(', ')}`);
    if (!suite.trial) {
      return fail(`lemmata: suite ${suite.name} never runs unreviewed tests (it has no runtime import guard); review its drafts by reading them`);
    }
    const leftovers = await removeStaleTrialFiles(root, suites.filter((s) => s.trial).map((s) => s.evidenceDir));
    const draftsRoot = path.join(root, '.lemmata', 'drafts', evidenceDraftsName(suite.name));
    const specs = (await readdir(draftsRoot, { withFileTypes: true }).catch(() => []))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    if (opts.spec !== undefined && !specs.includes(opts.spec)) {
      return fail(`lemmata: no evidence drafts for spec "${opts.spec}"; specs with drafts: ${specs.join(', ') || '(none)'}`);
    }
    const chosen = opts.spec === undefined ? specs : [opts.spec];
    if (chosen.length === 0) return { exitCode: 0, summary: `lemmata trial: no evidence drafts to run (.lemmata/drafts/${evidenceDraftsName(suite.name)}/ is empty)${NL}` };

    const err = await runPrepare(root, config);
    if (err !== null) return { exitCode: 1, summary: `lemmata: ${prepareFailed(err, { tail: true })}${NL}` };
    const runner = deps.runner ?? vitestAdapter;
    const lines: string[] = [];
    let bad = false;
    for (const specId of chosen) {
      const dir = path.join(draftsRoot, specId);
      const rels = (await glob(['**/*'], { cwd: dir, onlyFiles: true })).filter(isEvidenceFilePath).sort();
      const files = await Promise.all(rels.map(async (p) => ({ path: p, content: await readFile(path.join(dir, ...p.split('/')), 'utf8') })));
      const t = await trialRun(root, suite.evidenceDir, specId, files, runner, {
        verify: config.verify,
        allowBuiltins: config.evidence.allowBuiltins,
        ...(permissionsNonDefault(config.evidence.permissions) ? { permissions: config.evidence.permissions } : {}),
      });
      if (t === null) {
        lines.push(`${specId}: no draft tests`);
        continue;
      }
      if (t.kind === 'error') {
        bad = true;
        lines.push(`${specId}: could not run: ${t.message}`);
      } else {
        lines.push(`${specId}: ${t.passed} of ${t.total} ${t.total === 1 ? 'test' : 'tests'} pass`);
        for (const e of t.typeErrors) lines.push(`  type error ${e.file}:${e.line}: ${e.message}`);
        for (const l of t.loadFailures) lines.push(`  did not load ${l.file}: ${firstLine(l.message)}`);
        for (const f of t.failing) lines.push(`  fail ${f.file} "${f.name}": ${firstLine(f.message)}`);
        for (const r of t.refused) lines.push(`  refused at run time (${r.why}): ${r.file ?? 'no draft named'}`);
        for (const e of t.runErrors) lines.push(`  run error: ${firstLine(e)}`);
        if (t.passed < t.total || t.typeErrors.length + t.loadFailures.length + t.refused.length + t.runErrors.length > 0) bad = true;
      }
      if (t.leftover !== undefined) {
        bad = true;
        lines.push(`  warning: ${t.leftover}`);
      }
    }
    return {
      exitCode: bad ? 1 : 0,
      summary:
        [
          ...lines,
          ...(leftovers.length > 0
            ? [`warning: could not remove leftovers of an interrupted trial (they hold unreviewed tests; delete them): ${leftovers.join(', ')}`]
            : []),
          'The drafts ran against the current code with only basic system environment variables. This is not isolation: the tests can read any file your account can read.',
        ].join(NL) + NL,
    };
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
}
