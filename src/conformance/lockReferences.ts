import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.js';
import type { Program } from '../reference/tree.js';
import { chooseProbes, disagreements, measureStrength, openLine, openStatus, parseFor, readReference, REFERENCE_SUFFIX, referenceRel, strengthLine, withProbeOutcomes, type Disagreement } from './reference.js';
import { hashFile } from '../lock/hash.js';
import { readLock } from '../lock/lock.js';
import { offReferenceProblems, withOpenCases, type CaseFile } from './schema.js';
import { canonicalJson, casesPath, loadCases } from './store.js';

const NL = '\n';
const CASES_SUFFIX = '.cases.json';
const casesRel = (ruleId: string): string => `.lemmata/conformance/${ruleId}${CASES_SUFFIX}`;
const idsWith = async (dir: string, suffix: string): Promise<string[]> =>
  (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(suffix)).map((n) => n.slice(0, -suffix.length)).sort();

export const referenceDraftIds = (root: string): Promise<string[]> => idsWith(join(root, '.lemmata', 'drafts'), REFERENCE_SUFFIX);

/** A rule whose cases or reference are drafted: its case set as it gets locked, and its reference. */
export type PlannedRule = { ruleId: string; file: CaseFile; program: Program | null; source: string };

export type ReferencePlan = {
  /** Why nothing may be locked; --allow-changes cannot approve these. */
  problems: string[];
  /** Case files and references to write, by repo-relative path. */
  writes: { rel: string; text: string }[];
  /** Changes to what is already locked, for the reader to approve. */
  approvals: string[];
  /** One strength line per rule whose cases or reference this accept changes. */
  notes: string[];
  rules: PlannedRule[];
};

export const disagreementLine = (d: Disagreement): string => {
  const expected = typeof d.expect === 'string' ? d.expect : `value ${JSON.stringify(d.expect.value)}`;
  return `${d.caseId}: ${JSON.stringify(d.input)} — example: ${expected} — reference: ${answerText(d.reference)}`;
};
export const answerText = (a: Disagreement['reference']): string => ('error' in a ? `error (${a.error})` : a.outcome === 'value' ? `value ${JSON.stringify(a.value)}` : a.outcome);

/**
 * What locking does to case files and references. Every way of locking goes through here, also when only a locked file
 * was edited by hand: the probe outcomes in a case file always come from the reference locked with it.
 *
 * cases: drafted case sets with their probes expanded. references: rule ids whose drafted reference is accepted.
 * refusal: why a rule cannot have locked cases (unknown, superseded, no sites), or null.
 */
export async function planReferences(
  root: string,
  config: Config,
  drafts: { cases: { ruleId: string; file: CaseFile }[]; references: string[] },
  refusal: (ruleId: string) => string | null,
): Promise<ReferencePlan> {
  const plan: ReferencePlan = { problems: [], writes: [], approvals: [], notes: [], rules: [] };
  const dir = join(root, '.lemmata', 'conformance');
  const drafted = new Map(drafts.cases.map((c) => [c.ruleId, c.file]));
  const touched = new Set([...drafted.keys(), ...drafts.references]);
  const ids = new Set([...touched, ...(await idsWith(dir, REFERENCE_SUFFIX)), ...(await idsWith(dir, CASES_SUFFIX))]);
  for (const id of [...ids].sort()) {
    const why = refusal(id);
    if (why !== null) {
      // Left-over files of a rule that is no longer graded are nobody's oracle; only a draft for one is a mistake.
      if (drafts.references.includes(id)) plan.problems.push(`${referenceRel(id, 'draft')}: ${why}`);
      continue;
    }
    await planRule(root, config, id, { file: drafted.get(id), reference: drafts.references.includes(id), touched: touched.has(id) }, plan);
  }
  return plan;
}

async function planRule(root: string, config: Config, id: string, draft: { file: CaseFile | undefined; reference: boolean; touched: boolean }, plan: ReferencePlan): Promise<void> {
  const lockedSource = await readReference(root, id, 'locked');
  const source = draft.reference ? await readReference(root, id, 'draft') : lockedSource;
  const disk = await readFile(casesPath(root, id), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  let before: CaseFile | null = null;
  let broken: string | null = null;
  try {
    if (disk !== null) before = await loadCases(root, id, 'locked');
  } catch (e) {
    broken = (e as Error).message;
  }
  const base = draft.file ?? before;
  if (base === null) {
    // A broken locked file with no reference is reported by verify, as before references existed.
    if (source !== null) plan.problems.push(broken ?? `${referenceRel(id, draft.reference ? 'draft' : 'locked')}: ${id} has no case set; draft one with \`lemmata conformance draft --rule ${id}\``);
    return;
  }

  let program: Program | null = null;
  if (source !== null) {
    const where = draft.reference ? 'draft' : 'locked';
    const parsed = parseFor(id, where, source);
    if ('problems' in parsed) {
      plan.problems.push(...parsed.problems);
      return;
    }
    program = parsed.program;
    // Other misfits (a site added since, say) are for verify to report: refusing them here would leave no way to lock.
    const misfits = offReferenceProblems(base, config.conformance?.rules[id] ?? []);
    if (misfits.length > 0) {
      plan.problems.push(...misfits.map((p) => `${id}: ${p}`));
      return;
    }
    const differ = disagreements(program, base);
    if (differ.length > 0) {
      plan.problems.push(`${id}: ${differ.length} example(s) and the reference disagree; fix one side, or give the example "offReference" with a reason and its sites:`, ...differ.map((d) => `  ${disagreementLine(d)}`));
      return;
    }
  }
  const had = lockedSource !== null || (before?.probeInputs ?? []).some((p) => p.expect !== undefined);
  // Locked probes whose outcomes still hold are left as they are: a newer lemmata choosing others is no change to
  // approve. A case file edited by hand may have new generators, so its probes are drawn again.
  const lockedHash = (await readLock(root))?.files[casesRel(id)];
  const edited = disk !== null && lockedHash !== (await hashFile(casesPath(root, id)));
  const kept = !draft.touched && !edited && before !== null ? withProbeOutcomes(program, before) : null;
  const holds = kept !== null && 'file' in kept && canonicalJson(kept.file) === canonicalJson(before);
  // What holds has its open cases already, with their outcomes; without a reference there are no outcomes to lose.
  const filled = holds ? { file: base } : program === null && !had && !draft.touched ? { file: withOpenCases(base) } : chooseProbes(program, base);
  if ('problems' in filled) {
    const shown = filled.problems.slice(0, 5);
    plan.problems.push(...shown.map((p) => `${id}: ${p}`), ...(filled.problems.length > shown.length ? [`${id}: ... and ${filled.problems.length - shown.length} more probes`] : []));
    return;
  }
  const after = filled.file;
  if (draft.touched) plan.rules.push({ ruleId: id, file: after, program, source: source ?? '' });

  // An exemption switches a check off, so it is named and never hides behind "cases changed".
  if (edited || canonicalJson(before?.probes?.notApplicable ?? {}) !== canonicalJson(base.probes?.notApplicable ?? {})) {
    const exempt = Object.entries(base.probes?.notApplicable ?? {}).map(([site, why]) => `${id}: ${site} gets no generated inputs: ${why}`);
    // The lock says whether this rule was locked before; the file may have been deleted since.
    if (lockedHash !== undefined) plan.approvals.push(...exempt.map((l) => `conformance: ${l}`));
    else plan.notes.push(...exempt);
  }

  const same = before !== null && canonicalJson(before) === canonicalJson(after);
  if (!same) {
    plan.writes.push({ rel: casesRel(id), text: JSON.stringify(after, null, 2) + NL });
    if (disk !== null && (before === null || canonicalJson(bare(before)) !== canonicalJson(bare(after)))) plan.approvals.push(`conformance: ${id} cases changed`);
  }
  if (draft.reference && source !== null && source !== lockedSource) plan.writes.push({ rel: referenceRel(id, 'locked'), text: source });

  // Counted on the probes that were locked: what the change of reference means for answers already given.
  const locked = before?.probeInputs ?? [];
  const changed = locked.filter((p) => {
    const now = withProbeOutcomes(program, { ...base, probeInputs: [p] });
    return 'problems' in now || canonicalJson(now.file.probeInputs![0]!.expect) !== canonicalJson(p.expect);
  }).length;
  const how = source === null ? (had ? 'removed' : null) : !had ? 'added' : source !== lockedSource || changed > 0 ? 'changed' : null;
  if (disk !== null && how !== null) plan.approvals.push(`conformance: ${id} reference ${how}; ${changed} of ${locked.length} probe outcomes change`);
  if (program !== null && (draft.touched || !same)) {
    const strength = measureStrength(program, after, { sites: config.conformance?.sites ?? {}, siteIds: config.conformance?.rules[id] ?? [] });
    const open = openStatus(program, source!, after, { sites: config.conformance?.sites ?? {}, siteIds: config.conformance?.rules[id] ?? [] });
    plan.notes.push(`${id}: ${strengthLine(strength)}`, ...(strength.probes === null ? [] : [`${id}: ${strength.probes}`]), ...(open.points > 0 ? [`${id}: ${openLine(open)}`] : []));
  }
}

/** The case file without what the reference put in it. */
const bare = (f: CaseFile): CaseFile => (f.probeInputs === undefined ? f : { ...f, probeInputs: f.probeInputs.map(({ expect: _e, ...p }) => p) });
