import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { CostCeilingError } from '../llm/types.js';
import { olderCandidates, runSupersedeCheck, tamperRefusal, type LockDeps } from '../lock/draft.js';
import type { RuleSet } from '../rules/schema.js';
import { draftsDir, loadRuleSets } from '../rules/store.js';
import { activeRules, isOlderSpec, specDate, supersedeState } from '../rules/supersede.js';
import type { SpecDoc } from '../specs/types.js';
import type { CliResult } from '../verify.js';
import type { Candidate } from './detect.js';
import { saveSupersedesDraft, supersedesDraftPath, supersedesReviewPath } from './store.js';

const NL = '\n';
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const posix = (p: string): string => p.split('\\').join('/').replace(/^\.\//, '');

type Pair = { newer: RuleSet; older: Candidate[] };

/**
 * `lock --check-superseded`: the superseded-rule check for specs already locked; writes no rule drafts. Without
 * `spec`, every locked spec against its older locked specs; with `spec` (path or specId), that spec against its
 * older specs and each newer locked spec against it. Proposals go to the newer spec's `.supersedes.yaml` and
 * `.supersedes.review.md`. Exit 1 when the model call failed for a spec, 2 on a refusal or the cost ceiling.
 */
export async function checkSuperseded(root: string, deps: LockDeps, opts: { spec?: string }): Promise<CliResult> {
  const refused = await tamperRefusal(root);
  if (refused) return refused;
  let locked: RuleSet[];
  try {
    locked = await loadRuleSets(root);
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  if (locked.length === 0) return fail('lemmata: no locked rules to check; run `lemmata lock`, then `lemmata lock --accept`, first.');
  // oldest first; undated specs are never compared, so their order does not matter
  const sorted = locked
    .map((s) => ({ s, date: specDate(s.spec) ?? '' }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map(({ s }) => s);
  const state = supersedeState(locked);
  let pairs: Pair[];
  if (opts.spec === undefined) {
    pairs = sorted.map((n) => ({ newer: n, older: olderCandidates(n.specId, n.spec, locked) }));
  } else {
    const want = posix(opts.spec);
    const x = locked.find((s) => s.specId === opts.spec || s.spec === want);
    if (!x) {
      return fail(`lemmata: spec "${opts.spec}" is not locked; locked specs: ${sorted.map((s) => `${s.specId} (${s.spec})`).join(', ')}`);
    }
    const asCandidate: Candidate = { specId: x.specId, specPath: x.spec, rules: activeRules(x, state) };
    pairs = [
      { newer: x, older: olderCandidates(x.specId, x.spec, locked) },
      ...sorted.filter((n) => isOlderSpec(x.spec, n.spec)).map((n) => ({ newer: n, older: [asCandidate] })),
    ];
  }
  pairs = pairs.filter((p) => p.older.length > 0);
  if (pairs.length === 0) {
    return { exitCode: 0, summary: `Nothing to compare: no pair of locked specs where one is dated before the other.${NL}cost: $0.00${NL}` };
  }

  const docs = await deps.adapter.listSpecs(root);
  const checked: string[] = [];
  const kept: string[] = [];
  const lines: string[] = [];
  let notRun = 0;
  let found = 0;
  for (const [i, { newer, older }] of pairs.entries()) {
    const id = newer.specId;
    if (await exists(supersedesDraftPath(root, id))) {
      kept.push(newer.spec);
      lines.push(`kept: .lemmata/drafts/${id}.supersedes.yaml (delete it to check ${id} again)`);
      continue;
    }
    const doc: SpecDoc = docs.find((d) => d.specId === id) ?? { path: newer.spec, specId: id, lines: [] };
    const before = deps.meter.spentUsd;
    let sup: Awaited<ReturnType<typeof runSupersedeCheck>>;
    try {
      sup = await runSupersedeCheck(doc, activeRules(newer, state), older, deps.extractor);
    } catch (e) {
      if (!(e instanceof CostCeilingError)) throw e;
      const notDone = [newer.spec];
      for (const p of pairs.slice(i + 1)) (await exists(supersedesDraftPath(root, p.newer.specId)) ? kept : notDone).push(p.newer.spec);
      return fail(
        [
          `lemmata: ${e.message}`,
          ...(checked.length > 0 ? [`checked: ${checked.join(', ')}`] : []),
          ...(kept.length > 0 ? [`kept (already pending): ${kept.join(', ')}`] : []),
          `not done (nothing written for them): ${notDone.join(', ')}`,
          `cost so far: $${deps.meter.spentUsd.toFixed(2)}`,
        ].join(NL),
      );
    }
    const review = supersedesReviewPath(root, id);
    const problems = sup.problems.length > 0 ? ['## Problems', '', ...sup.problems.map((p) => `- ${p}`), ''] : [];
    if (sup.lines.length > 0 || problems.length > 0) {
      const md = [
        `# Superseded-rule check: ${id}`,
        '',
        `Rules of ${newer.spec} compared with the locked rules of ${older.map((c) => c.specPath).join(', ')} · cost $${(deps.meter.spentUsd - before).toFixed(2)}`,
        '',
        ...sup.lines,
        ...problems,
      ];
      await mkdir(draftsDir(root), { recursive: true });
      await writeFile(review, md.join(NL), 'utf8');
    } else {
      await rm(review, { force: true });
    }
    await saveSupersedesDraft(root, id, sup.proposals);
    checked.push(newer.spec);
    if (sup.notRun !== undefined) {
      notRun++;
      lines.push(`${id}: check did not run: ${sup.notRun}`);
      continue;
    }
    found += sup.proposals.length + sup.partial;
    const issues = sup.problems.length > 0 ? `, ${sup.problems.length} problem(s)` : '';
    const target = sup.proposals.length > 0 ? `.lemmata/drafts/${id}.supersedes.yaml` : `.lemmata/drafts/${id}.supersedes.review.md`;
    lines.push(
      sup.proposals.length === 0 && sup.partial === 0
        ? `${id}: nothing replaced${issues}${issues ? ` -> ${target}` : ''}`
        : `${id}: ${sup.proposals.length} replaced rules proposed, ${sup.partial} to edit by hand${issues} -> ${target}`,
    );
  }
  return {
    exitCode: notRun > 0 ? 1 : 0,
    summary:
      [
        ...lines,
        ...(found > 0
          ? [
              'Next: review .lemmata/drafts/*.supersedes.review.md; keep an entry in a .supersedes.yaml to confirm it, delete it to reject it, then run `lemmata lock --accept --allow-changes`.',
            ]
          : []),
        `cost: $${deps.meter.spentUsd.toFixed(2)}`,
      ].join(NL) + NL,
  };
}
