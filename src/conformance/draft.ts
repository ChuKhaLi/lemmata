import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { loadConfig } from '../config.js';
import type { CostMeter } from '../llm/meter.js';
import { CostCeilingError, LlmError, type LlmClient } from '../llm/types.js';
import { tamperRefusal } from '../lock/draft.js';
import type { Rule, RuleSet } from '../rules/schema.js';
import { draftsDir, loadRuleSets } from '../rules/store.js';
import { isSuperseded, supersedeState } from '../rules/supersede.js';
import type { CliResult } from '../verify.js';
import { drawnFrom, expandProbes } from './probes.js';
import type { Site } from '../config.js';
import { endShape, inputShape } from './inputShape.js';
import { answerText, disagreementLine } from './lockReferences.js';
import { CASES_SYSTEM, casesRetry, casesUser, REFERENCE_SYSTEM, referenceRetry, referenceUser, type SiteLabel } from './prompt.js';
import { checkOpenPoint, chooseProbes, disagreements, measureStrength, openComments, openLine, openStatus, parseFor, referenceAnswer, readReference, referenceRel, type MissedMistake } from './reference.js';
import { CaseFileSchema, caseSiteProblems, leftAlone, MAX_MEANING, MAX_OPEN_POINTS, NONE_TO_COMPARE, noGenerated, oneLine, openCases, type CaseFile } from './schema.js';
import type { Sequence, SequenceAnswer } from './sequence.js';
import { canonicalJson, caseDraftPath, loadCases } from './store.js';

const NL = '\n';
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const draftRel = (ruleId: string): string => `.lemmata/drafts/${ruleId}.cases.json`;
const reviewRel = (ruleId: string): string => `.lemmata/drafts/${ruleId}.cases.review.md`;
const SAMPLE_PROBES = 5;


/**
 * What the model returns. Inputs, values and generators are free-form JSON, which structured output cannot describe
 * (recursive, open objects), so they travel as JSON text and are parsed and checked here.
 */
export const CasesAnswerSchema = z.object({
  outcomes: z.array(z.string()),
  /** The model is asked for it (the JSON schema requires it), but an answer without it is not thrown away. */
  valueMeaning: z.string().nullable().default(null),
  /** What a step can answer, for a rule about a history; null for one about single calls. */
  stepOutcomes: z.array(z.string()).nullable().default(null),
  examples: z.array(
    z.object({
      id: z.string(),
      inputJson: z.string(),
      expect: z.string(),
      tolerance: z.number().nullable(),
      sites: z.array(z.string()),
      notApplicable: z.array(z.object({ site: z.string(), reason: z.string() })),
    }),
  ),
  probes: z.object({ count: z.number(), generatorsJson: z.string(), notApplicable: z.array(z.object({ site: z.string(), reason: z.string() })).default([]) }).nullable(),
});
type CasesAnswer = z.infer<typeof CasesAnswerSchema>;

/** A fixed seed per rule, so drafting the same rule again gives the same probes. */
const seedOf = (ruleId: string): number => createHash('sha256').update(ruleId).digest().readUInt32BE(0);

/** The case file the answer describes, or why it is not one. */
function toCaseFile(ruleId: string, a: CasesAnswer, siteIds: string[]): { file: CaseFile } | { problems: string[] } {
  const problems: string[] = [];
  const json = (text: string, what: string): unknown => {
    try {
      return JSON.parse(text);
    } catch (e) {
      problems.push(`${what} is not JSON: ${(e as Error).message}`);
      return null;
    }
  };
  for (const e of a.examples) {
    // a tolerance only means something for a computed value; dropping it would hide what the model meant
    if (e.tolerance !== null && !e.expect.startsWith('value:')) problems.push(`case "${e.id}" gives a tolerance but expects "${e.expect}", not a value`);
  }
  const examples = a.examples.map((e) => ({
    id: e.id,
    input: json(e.inputJson, `case "${e.id}" input`),
    expect: e.expect.startsWith('value:')
      ? { value: json(e.expect.slice('value:'.length), `case "${e.id}" expected value`), ...(e.tolerance === null ? {} : { tolerance: e.tolerance }) }
      : e.expect,
    ...(e.sites.length > 0 ? { sites: e.sites } : {}),
    ...(e.notApplicable.length > 0 ? { notApplicable: Object.fromEntries(e.notApplicable.map((n) => [n.site, n.reason])) } : {}),
  }));
  const exempt = new Map<string, string>();
  for (const n of a.probes?.notApplicable ?? []) {
    const why = n.reason.replace(/[\s\p{C}]+/gu, ' ').trim();
    exempt.set(n.site, exempt.has(n.site) ? `${exempt.get(n.site)}; ${why}` : why);
  }
  const probes = a.probes === null ? undefined : { seed: seedOf(ruleId), count: a.probes.count, generators: json(a.probes.generatorsJson, 'probe generators'), ...(exempt.size > 0 ? { notApplicable: Object.fromEntries(exempt) } : {}) };
  if (problems.length > 0) return { problems };
  // Never a reason to throw a paid answer away: a person reads it in the review.
  const said = a.outcomes.includes('value') || (a.stepOutcomes ?? []).length > 0 ? (a.valueMeaning ?? '').replace(/\s+/g, ' ').trim() : '';
  const valueMeaning = said.length > MAX_MEANING ? `${said.slice(0, MAX_MEANING - 3)}...` : said;
  const steps = a.stepOutcomes !== null && a.stepOutcomes.length > 0 ? { stepOutcomes: a.stepOutcomes } : {};
  const parsed = CaseFileSchema.safeParse({ protocol: 1, rule: ruleId, outcomes: 'stepOutcomes' in steps ? ['value'] : a.outcomes, ...steps, ...(valueMeaning === '' ? {} : { valueMeaning }), examples, ...(probes ? { probes } : {}) });
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map((i) => (i.code === 'unrecognized_keys' ? `unknown key(s) ${i.keys.join(', ')}` : `${i.path.join('.')}: ${i.message}`)),
    };
  }
  const more = caseSiteProblems(parsed.data, siteIds);
  return more.length > 0 ? { problems: more } : { file: parsed.data };
}

const shownExpect = (e: CaseFile['examples'][number]['expect']): string =>
  typeof e === 'string' ? e : `value:${JSON.stringify(e.value)}${e.tolerance === undefined ? '' : ` ± ${e.tolerance}`}`;

function exampleLine(e: CaseFile['examples'][number], sequences: boolean): string {
  const scope = [
    ...(e.sites ? [`sites: ${e.sites.join(', ')}`] : []),
    ...Object.entries(e.notApplicable ?? {}).map(([s, why]) => `not applicable: ${s} - ${why}`),
    ...(e.offReference !== undefined ? [`off the reference: ${e.offReference}`] : []),
  ];
  const only = scope.length > 0 ? ` (${scope.join('; ')})` : '';
  if (!sequences || typeof e.expect !== 'object') return `- ${e.id}: ${JSON.stringify(e.input)} → ${shownExpect(e.expect)}${only}`;
  const { start, steps } = e.input as Sequence;
  const { steps: said, end } = e.expect.value as SequenceAnswer;
  return [
    `- ${e.id}${only}: start ${JSON.stringify(start)}`,
    ...steps.map((s, i) => `  ${i + 1}. ${JSON.stringify(s)} → ${said[i]}`),
    `  - end ${JSON.stringify(end)}${e.expect.tolerance === undefined ? '' : ` ± ${e.expect.tolerance}`}`,
  ].join(NL);
}

const MAX_MISSED = 20;
/** The model's answer for a reference. */
export const ReferenceAnswerSchema = z.object({
  source: z.string(),
  /** Per `// Open:` comment, an input on which the other reading gives another answer. */
  open: z.array(z.object({ comment: z.number(), inputJson: z.string(), otherExpect: z.string() })).default([]),
});
type OpenDraft = z.infer<typeof ReferenceAnswerSchema>['open'];

type ReferenceReview = { top: string[]; bottom: string[] };

const missedLine = (m: MissedMistake): string =>
  `- line ${m.line}: \`${m.from}\` → \`${m.to}\` — ${m.outside ? 'shown by' : 'add'} ${JSON.stringify(m.input)}: the reference says ${answerText(m.reference)}, the mistake says ${answerText(m.mistake)}${m.caughtByProbes ? ' (a probe catches it)' : ''}`;

/** What the review says about the reference: first what the person must decide, last the function itself. */
function reviewReference(rule: Rule, source: string, where: 'locked' | 'draft', file: CaseFile, conformance: { sites: Record<string, Site>; siteIds: string[] }, leftOut: string[] = []): ReferenceReview {
  const bottom = [`## Reference function (${referenceRel(rule.id, where)})`, '', '```ts', source.trimEnd(), '```', ''];
  const parsed = parseFor(rule.id, where, source);
  if ('problems' in parsed) return { top: ['## The reference cannot be used', '', ...parsed.problems.map((p) => `- ${p}`), ''], bottom };
  const top: string[] = [];
  const open = openComments(source).map((o) => `- line ${o.line}: ${o.text}`);
  const tried = openCases(file).map((o, i) => `- ${o.id}, ${file.openPoints![i]!.asks}: ${JSON.stringify(o.input)} — the reference says ${answerText(referenceAnswer(parsed.program, file, o.input))}, the other reading ${shownExpect(file.openPoints![i]!.other)}`);
  const status = openStatus(parsed.program, source, file, conformance);
  if (open.length > 0 || tried.length > 0) {
    top.push(`## The spec leaves this open (${open.length}): decide each`, '', 'The reference took one reading; a site may have taken another. Say in the spec what is right, correct the reference if it read it otherwise, and add an example.', '', ...open, '');
    if (tried.length > 0) top.push('Every site is tried with these inputs, on which the two readings part (`openPoints` in the case file):', '', ...tried, '');
    if (leftOut.length > 0) top.push(...leftOut.map((l) => `- ${l}`), '');
    if (status.tried < status.points) top.push(`${openLine(status)}. Decide it in the spec, or add \`"openPoints": [{ "asks": "<the text after Open:>", "input": <input>, "other": <what the other reading expects> }]\` to the case file.`, '');
  }
  const differ = disagreements(parsed.program, file);
  if (differ.length > 0) {
    top.push(
      `## Reference and examples disagree (${differ.length}): decide each`,
      '',
      'Read the spec and fix the side that is wrong. Where a site is meant to differ, give the example `"offReference": "<reason>"` and its `sites`.',
      '',
      ...differ.map((d) => `- ${disagreementLine(d)}`),
      '',
    );
  }
  const filled = chooseProbes(parsed.program, file);
  if ('problems' in filled) {
    top.push(`## The reference gives no outcome for ${filled.problems.length} generated input(s)`, '', ...filled.problems.slice(0, SAMPLE_PROBES).map((p) => `- ${p}`), '');
    return { top, bottom };
  }
  const s = measureStrength(parsed.program, filled.file, conformance, { suggest: true });
  const missed = s.missed;
  if (s.byExamples < s.total) {
    const inside = missed.filter((m) => !m.outside);
    const outside = missed.filter((m) => m.outside);
    const listed = (of: MissedMistake[]): string[] => [...of.slice(0, MAX_MISSED).map(missedLine), ...(of.length > MAX_MISSED ? [`- ... and ${of.length - MAX_MISSED} more`] : []), ''];
    top.push(
      `## Mistakes the examples would miss (${s.total - s.byExamples} of ${s.total})`,
      '',
      'Each line plants one mistake in the reference and gives an input that shows it.',
      '',
      ...(inside.length > 0 ? ['Check the outcome against the spec before you add it as an example:', '', ...listed(inside)] : []),
      ...(outside.length > 0 ? ['Only an input that the generators do not make shows these. If it cannot happen, leave them; if it can, widen the generators:', '', ...listed(outside)] : []),
    );
  } else {
    top.push('## Mistakes the examples would miss', '', `None of the ${s.total} planted mistakes.`, '');
  }
  if (s.same.length > 0) top.push(`No input showed a difference for ${s.same.length} more: ${s.same.map((m) => `line ${m.line} \`${m.from}\` → \`${m.to}\``).join('; ')}.`, '');
  if (s.probes !== null) top.push(`${s.probes[0]!.toUpperCase()}${s.probes.slice(1)}.`, '');
  if (s.untried > 0) top.push(`${s.untried} mistakes were not tried: the reference takes too many steps.`, '');
  return { top, bottom };
}

/** Which sites the generated inputs do not reach, and which they do though some example leaves them out. */
function siteNotes(f: CaseFile, sites: SiteLabel[], hasReference: boolean): string[] {
  if (!f.probes) return [];
  const alone = leftAlone(f, sites.map((s) => s.id), hasReference);
  return sites.flatMap(({ id }) => {
    if (id === alone) return [`${id} gets the generated inputs, but ${NONE_TO_COMPARE}: its examples alone check it. Draft a reference function (\`--reference\`).`, ''];
    const why = noGenerated(f, id);
    const left = f.examples.filter((e) => Object.hasOwn(e.notApplicable ?? {}, id));
    if (why !== undefined) {
      const own = f.examples.filter((e) => (e.sites === undefined || e.sites.includes(id)) && !left.includes(e)).length;
      return [`${id} gets no generated inputs, only the examples that apply to it (${own} of ${f.examples.length}): ${why}`, ''];
    }
    if (left.length === 0) return [];
    return [`${id} is left out of ${left.length} example(s) (${left[0]!.notApplicable![id]}), yet gets every generated input. If it cannot take them, add \`"notApplicable": { "${id}": "<reason>" }\` to \`probes\`; its examples alone then check it.`, ''];
  });
}

function renderReview(rule: Rule, sites: SiteLabel[], result: { file: CaseFile } | { problems: string[] }, costUsd: number, reference?: ReferenceReview): string {
  const out = [`# Case set review: ${rule.id}`, '', rule.statement, ''];
  const sitesSection = sites.length === 0 ? [] : ['## Sites', '', ...sites.map((s) => `- ${s.id}: ${s.label}`), ''];
  if ('problems' in result) {
    out.push(
      `Not drafted: the model's case set cannot be used (cost $${costUsd.toFixed(2)}). Run \`lemmata conformance draft --rule ${rule.id}\` again.`,
      '',
      '## Problems',
      '',
      ...result.problems.map((p) => `- ${p}`),
      '',
      ...sitesSection,
    );
    return out.join(NL);
  }
  const f = result.file;
  out.push(
    `Check every expected outcome: the examples are the oracle. Edit ${draftRel(rule.id)} where one is wrong, then run \`lemmata lock --accept\`.`,
    '',
    `${f.examples.length} examples · ${f.probes ? `${f.probes.count} probes (seed ${f.probes.seed})` : 'no probes'} · ${f.stepOutcomes ? `a step answers ${f.stepOutcomes.join(', ')}` : `outcomes ${f.outcomes.join(', ')}`} · cost $${costUsd.toFixed(2)}`,
    '',
    ...(!f.outcomes.includes('value')
      ? []
      : f.valueMeaning !== undefined
        ? [`${f.stepOutcomes ? 'An end' : 'A value'} is: ${f.valueMeaning.replace(/\.$/, '')}. Check that the examples, the reference and the link all mean this.`, '']
        : ['Nothing says what a value is: the examples, the reference and the link may each mean something else. Add one line to the case file, such as `"valueMeaning": "true when the change may be saved"`.', '']),
    ...siteNotes(f, sites, reference !== undefined),
    ...(reference?.top ?? []),
    '## Examples',
    '',
    ...f.examples.map((e) => exampleLine(e, f.stepOutcomes !== undefined)),
    '',
  );
  if (f.probes) {
    const sample = expandProbes(drawnFrom(f)!).slice(0, SAMPLE_PROBES);
    out.push(
      '## Probes',
      '',
      reference === undefined ? 'Generators (every site must give the same outcome for each probe):' : 'Generators (`lock --accept` shares the probes out by outcome, and every site must give the outcome of the reference):',
      '',
      '```json',
      JSON.stringify(f.probes.generators, null, 2),
      '```',
      '',
      reference === undefined ? `First ${sample.length} of ${f.probes.count} inputs:` : `${sample.length} inputs the generators make:`,
      '',
      ...sample.map((p) => `- ${p.id}: ${JSON.stringify(p.input)}`),
      '',
    );
  }
  out.push(...(reference?.bottom ?? []), ...sitesSection);
  return out.join(NL);
}

type Target = { rule: Rule; set: RuleSet; sites: SiteLabel[] };

/**
 * Draft a case set per rule with the model into .lemmata/drafts/, each with a review file; `lock --accept` locks it.
 * reference: also draft the rule's reference function, in a call that sees none of the examples. Files already there
 * (drafted, else locked) are used as they are, and the review is always written again from what is on disk.
 * withoutSites: a rule need have no sites (`proof draft`: its cases are for one function of the repo).
 * sequence: ask for cases of several steps; without it the model decides.
 * signatures: by rule id, what that function takes and gives, so that the input fits it; never what it does.
 */
export async function draftCases(root: string, deps: { llm: LlmClient; meter: CostMeter }, ruleIds: string[], opts: { reference?: boolean; withoutSites?: boolean; signatures?: ReadonlyMap<string, string>; sequence?: boolean } = {}): Promise<CliResult> {
  const refused = await tamperRefusal(root);
  if (refused) return refused;
  let targets: Target[];
  const specText = new Map<string, string>();
  let siteConfig: Record<string, Site> = {};
  try {
    const config = await loadConfig(root);
    siteConfig = config.conformance?.sites ?? {};
    const sets = await loadRuleSets(root);
    const state = supersedeState(sets);
    targets = [];
    for (const id of [...new Set(ruleIds)]) {
      const set = sets.find((s) => s.rules.some((r) => r.id === id));
      if (!set) return fail(`lemmata: ${id} is not a locked rule`);
      if (isSuperseded(state, set.specId, id)) return fail(`lemmata: ${id} is superseded; draft cases for the rule that replaces it`);
      const siteIds = config.conformance?.rules[id] ?? [];
      if (siteIds.length === 0 && opts.withoutSites !== true) return fail(`lemmata: ${id} has no sites in conformance.rules`);
      const sites = siteIds.map((s) => ({ id: s, label: config.conformance!.sites[s]!.label }));
      targets.push({ rule: set.rules.find((r) => r.id === id)!, set, sites });
      if (!specText.has(set.spec)) {
        try {
          specText.set(set.spec, (await readFile(join(root, set.spec), 'utf8')).replace(/\r\n/g, NL));
        } catch (e) {
          return fail(`lemmata: cannot read the spec of ${id} (${set.spec}): ${(e as Error).message}`);
        }
      }
    }
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }

  const lines: string[] = [];
  const done: string[] = [];
  let notDrafted = 0;
  /** Draft the reference unless there is one, then write the review from the case set and the reference on disk. */
  const addReference = async (t: Target, given: CaseFile, before: number): Promise<void> => {
    let file = given;
    const id = t.rule.id;
    await mkdir(draftsDir(root), { recursive: true });
    const review = (reference?: ReferenceReview): Promise<void> =>
      writeFile(join(root, reviewRel(id)), renderReview(t.rule, t.sites, { file }, deps.meter.spentUsd - before, reference), 'utf8');
    const conformance = { sites: siteConfig, siteIds: t.sites.map((s) => s.id) };
    for (const where of ['draft', 'locked'] as const) {
      const source = await readReference(root, id, where);
      if (source === null) continue;
      lines.push(`reference kept: ${referenceRel(id, where)}; review written again: ${reviewRel(id)}`);
      return review(reviewReference(t.rule, source, where, file, conformance));
    }
    const shape = inputShape(file);
    if ('problem' in shape) {
      notDrafted++;
      lines.push(`${id}: no reference drafted: ${shape.problem}`);
      return review({ top: ['## No reference function', '', shape.problem, ''], bottom: [] });
    }
    const end = file.stepOutcomes ? endShape(file) : null;
    if (end && 'problem' in end) {
      notDrafted++;
      lines.push(`${id}: no reference drafted: ${end.problem}`);
      return review({ top: ['## No reference function', '', end.problem, ''], bottom: [] });
    }
    const user = referenceUser(t.rule, { path: t.set.spec, text: specText.get(t.set.spec)! }, file.outcomes, shape.type, file.valueMeaning, end && file.stepOutcomes ? { stepOutcomes: file.stepOutcomes, end: end.type } : undefined);
    const ask = async (label: string, text: string): Promise<{ source: string; problems: string[]; open: OpenDraft }> => {
      const { data } = await deps.llm.call({ label, system: REFERENCE_SYSTEM, user: text, schema: ReferenceAnswerSchema });
      const source = data.source.trimEnd() + NL;
      const parsed = parseFor(id, 'draft', source);
      return { source, problems: 'problems' in parsed ? parsed.problems : [], open: data.open };
    };
    let got = await ask(`reference:${id}`, user);
    if (got.problems.length > 0) got = await ask(`reference:${id}:retry`, user + referenceRetry(got.source, got.problems));
    const leftOut: string[] = [];
    const read = parseFor(id, 'draft', got.source);
    if ('program' in read) {
      const isDraft = await exists(caseDraftPath(root, id));
      const comments = openComments(got.source);
      // Points already there, from a person or for an earlier reference, stay; they count only for their own comment.
      const had = file.openPoints ?? [];
      const points: NonNullable<CaseFile['openPoints']> = [];
      for (const o of got.open) {
        const asks = comments[o.comment - 1]?.text;
        if (asks === undefined) {
          leftOut.push(`an input for comment ${o.comment}, which is not there: left out`);
          continue;
        }
        const r = checkOpenPoint(read.program, file, o);
        const same = 'input' in r && [...had, ...points].some((p) => canonicalJson(p.input) === canonicalJson(r.input));
        const full = had.length + points.length >= MAX_OPEN_POINTS;
        if ('problem' in r) leftOut.push(`${asks}: left out, ${oneLine(r.problem)}`);
        else if (same || full) leftOut.push(`${asks}: left out, ${same ? 'another point has the same input' : `there are ${MAX_OPEN_POINTS} already`}`);
        else if (!isDraft) leftOut.push(`${asks}: left out, the case set is locked; add ${JSON.stringify({ asks, ...r })} to its openPoints`);
        else points.push({ asks, ...r });
      }
      const next = CaseFileSchema.safeParse({ ...file, openPoints: [...had, ...points] });
      if (points.length > 0 && !next.success) leftOut.push(`left out, they do not fit the case file: ${oneLine(next.error.issues[0]!.message)}`);
      else if (points.length > 0) {
        file = next.data!;
        await writeFile(caseDraftPath(root, id), JSON.stringify(file, null, 2) + NL, 'utf8');
        lines.push(`${id}: ${points.length} input(s) for what the spec leaves open -> ${draftRel(id)}`);
      }
    }
    // review first, like the case file: a reference is never promotable without the page that explains it
    await review(reviewReference(t.rule, got.source, 'draft', file, conformance, leftOut));
    if (got.problems.length > 0) {
      notDrafted++;
      lines.push(`${id}: no reference drafted, the model's file is outside the allowed syntax; see ${reviewRel(id)}`);
      return;
    }
    await writeFile(join(root, referenceRel(id, 'draft')), got.source, 'utf8');
    if (!done.includes(id)) done.push(id);
    lines.push(`${id}: reference function -> ${referenceRel(id, 'draft')}`);
  };
  const aborted = (e: unknown, i: number): CliResult => {
    if (!(e instanceof LlmError || e instanceof CostCeilingError)) throw e;
    return fail(
      [
        `lemmata: ${e.message}`,
        ...lines,
        ...(i < targets.length ? [`not done (nothing written for them): ${targets.slice(i).map((x) => x.rule.id).join(', ')}`] : []),
        `cost so far: $${deps.meter.spentUsd.toFixed(2)}`,
      ].join(NL),
    );
  };
  for (const [i, t] of targets.entries()) {
    const id = t.rule.id;
    const before = deps.meter.spentUsd;
    const hasDraft = await exists(caseDraftPath(root, id));
    if (hasDraft) lines.push(`draft kept: ${draftRel(id)} (delete it to re-draft)`);
    if (opts.reference === true) {
      let file: CaseFile | null;
      try {
        file = (hasDraft ? await loadCases(root, id, 'draft') : null) ?? (await loadCases(root, id, 'locked'));
      } catch (e) {
        notDrafted++;
        lines.push(`${id}: no reference drafted: ${(e as Error).message}`);
        continue;
      }
      if (file !== null) {
        const r = await addReference(t, file, before).catch((e: unknown) => aborted(e, i));
        if (r) return r;
        continue;
      }
    }
    if (hasDraft) continue;
    const user = casesUser(t.rule, { path: t.set.spec, text: specText.get(t.set.spec)! }, t.sites, opts.signatures?.get(id), opts.sequence === true);
    const siteIds = t.sites.map((s) => s.id);
    // Also before the second try: when that call fails, the review says what was wrong with the first.
    const attempt = async (label: string, text: string): Promise<{ answer: CasesAnswer; result: ReturnType<typeof toCaseFile> }> => {
      const { data } = await deps.llm.call({ label, system: CASES_SYSTEM, user: text, schema: CasesAnswerSchema });
      const made = toCaseFile(id, data, siteIds);
      await mkdir(draftsDir(root), { recursive: true });
      // review first: a lone case file must never be promotable after a failed review write
      await writeFile(join(root, reviewRel(id)), renderReview(t.rule, t.sites, made, deps.meter.spentUsd - before), 'utf8');
      return { answer: data, result: made };
    };
    let result: ReturnType<typeof toCaseFile>;
    try {
      const first = await attempt(`conformance:${id}`, user);
      result = first.result;
      if ('problems' in result) {
        try {
          ({ result } = await attempt(`conformance:${id}:retry`, user + casesRetry(first.answer, result.problems)));
        } catch (e) {
          if (!(e instanceof LlmError || e instanceof CostCeilingError)) throw e;
          // The first try is what this rule has; its review is written.
          notDrafted++;
          lines.push(`${id}: not drafted, the model's case set was refused and asking again failed (${e.message}); see ${reviewRel(id)}`);
          if (e instanceof CostCeilingError) return aborted(e, i + 1);
          continue;
        }
      }
    } catch (e) {
      return aborted(e, i);
    }
    if ('problems' in result) {
      notDrafted++;
      lines.push(`${id}: not drafted, the model's case set has ${result.problems.length} problem(s); see ${reviewRel(id)}`);
      continue;
    }
    await writeFile(caseDraftPath(root, id), JSON.stringify(result.file, null, 2) + NL, 'utf8');
    done.push(id);
    if (opts.sequence === true && result.file.stepOutcomes === undefined) lines.push(`${id}: the model drafted single calls, not sequences; read the review, or delete the draft and run again`);
    lines.push(`${id}: ${result.file.examples.length} examples, ${result.file.probes?.count ?? 0} probes -> ${draftRel(id)}`);
    if (opts.reference === true) {
      const r = await addReference(t, result.file, before).catch((e: unknown) => {
        lines.push(`${id}: no reference drafted`);
        return aborted(e, i + 1);
      });
      if (r) return r;
    }
  }
  return {
    exitCode: notDrafted > 0 ? 1 : 0,
    summary:
      [
        ...lines,
        ...(done.length > 0 ? ['Next: review .lemmata/drafts/*.cases.review.md, then run `lemmata lock --accept`.'] : []),
        `cost: $${deps.meter.spentUsd.toFixed(2)}`,
      ].join(NL) + NL,
  };
}
