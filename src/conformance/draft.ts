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
import { expandProbes } from './probes.js';
import { CASES_SYSTEM, casesUser, type SiteLabel } from './prompt.js';
import { CaseFileSchema, caseSiteProblems, type CaseFile } from './schema.js';
import { caseDraftPath } from './store.js';

const NL = '\n';
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const draftRel = (ruleId: string): string => `.lemmata/drafts/${ruleId}.cases.json`;
const reviewRel = (ruleId: string): string => `.lemmata/drafts/${ruleId}.cases.review.md`;
/** Probe counts above this would make every harness run slow; the prompt asks for 20 to 100. */
const MAX_PROBES = 1000;
const SAMPLE_PROBES = 5;

/**
 * What the model returns. Inputs, values and generators are free-form JSON, which structured output cannot describe
 * (recursive, open objects), so they travel as JSON text and are parsed and checked here.
 */
export const CasesAnswerSchema = z.object({
  outcomes: z.array(z.string()),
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
  probes: z.object({ count: z.number(), generatorsJson: z.string() }).nullable(),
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
  const examples = a.examples.map((e) => ({
    id: e.id,
    input: json(e.inputJson, `case "${e.id}" input`),
    expect: e.expect.startsWith('value:')
      ? { value: json(e.expect.slice('value:'.length), `case "${e.id}" expected value`), ...(e.tolerance === null ? {} : { tolerance: e.tolerance }) }
      : e.expect,
    ...(e.sites.length > 0 ? { sites: e.sites } : {}),
    ...(e.notApplicable.length > 0 ? { notApplicable: Object.fromEntries(e.notApplicable.map((n) => [n.site, n.reason])) } : {}),
  }));
  const probes = a.probes === null ? undefined : { seed: seedOf(ruleId), count: a.probes.count, generators: json(a.probes.generatorsJson, 'probe generators') };
  if (problems.length > 0) return { problems };
  const parsed = CaseFileSchema.safeParse({ protocol: 1, rule: ruleId, outcomes: a.outcomes, examples, ...(probes ? { probes } : {}) });
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map((i) => (i.code === 'unrecognized_keys' ? `unknown key(s) ${i.keys.join(', ')}` : `${i.path.join('.')}: ${i.message}`)),
    };
  }
  const more = caseSiteProblems(parsed.data, siteIds);
  if (parsed.data.probes && parsed.data.probes.count > MAX_PROBES) more.push(`probes.count ${parsed.data.probes.count} is above ${MAX_PROBES}`);
  return more.length > 0 ? { problems: more } : { file: parsed.data };
}

const shownExpect = (e: CaseFile['examples'][number]['expect']): string =>
  typeof e === 'string' ? e : `value:${JSON.stringify(e.value)}${e.tolerance === undefined ? '' : ` ± ${e.tolerance}`}`;

function exampleLine(e: CaseFile['examples'][number]): string {
  const scope = [
    ...(e.sites ? [`sites: ${e.sites.join(', ')}`] : []),
    ...Object.entries(e.notApplicable ?? {}).map(([s, why]) => `not applicable: ${s} - ${why}`),
  ];
  return `- ${e.id}: ${JSON.stringify(e.input)} → ${shownExpect(e.expect)}${scope.length > 0 ? ` (${scope.join('; ')})` : ''}`;
}

function renderReview(rule: Rule, sites: SiteLabel[], result: { file: CaseFile } | { problems: string[] }, costUsd: number): string {
  const out = [`# Case set review: ${rule.id}`, '', rule.statement, ''];
  const sitesSection = ['## Sites', '', ...sites.map((s) => `- ${s.id}: ${s.label}`), ''];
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
    `${f.examples.length} examples · ${f.probes ? `${f.probes.count} probes (seed ${f.probes.seed})` : 'no probes'} · outcomes ${f.outcomes.join(', ')} · cost $${costUsd.toFixed(2)}`,
    '',
    '## Examples',
    '',
    ...f.examples.map(exampleLine),
    '',
  );
  if (f.probes) {
    const sample = expandProbes({ ...f.probes, count: Math.min(f.probes.count, SAMPLE_PROBES) });
    out.push(
      '## Probes',
      '',
      'Generators (every site must give the same outcome for each probe):',
      '',
      '```json',
      JSON.stringify(f.probes.generators, null, 2),
      '```',
      '',
      `First ${sample.length} of ${f.probes.count} inputs:`,
      '',
      ...sample.map((p) => `- ${p.id}: ${JSON.stringify(p.input)}`),
      '',
    );
  }
  out.push(...sitesSection);
  return out.join(NL);
}

type Target = { rule: Rule; set: RuleSet; sites: SiteLabel[] };

/** Draft a case set per rule with the model into .lemmata/drafts/, each with a review file; `lock --accept` locks it. */
export async function draftCases(root: string, deps: { llm: LlmClient; meter: CostMeter }, ruleIds: string[]): Promise<CliResult> {
  const refused = await tamperRefusal(root);
  if (refused) return refused;
  let targets: Target[];
  const specText = new Map<string, string>();
  try {
    const config = await loadConfig(root);
    const sets = await loadRuleSets(root);
    const state = supersedeState(sets);
    targets = [];
    for (const id of [...new Set(ruleIds)]) {
      const set = sets.find((s) => s.rules.some((r) => r.id === id));
      if (!set) return fail(`lemmata: ${id} is not a locked rule`);
      if (isSuperseded(state, set.specId, id)) return fail(`lemmata: ${id} is superseded; draft cases for the rule that replaces it`);
      const siteIds = config.conformance?.rules[id];
      if (siteIds === undefined || siteIds.length === 0) return fail(`lemmata: ${id} has no sites in conformance.rules`);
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
  for (const [i, t] of targets.entries()) {
    const id = t.rule.id;
    if (await exists(caseDraftPath(root, id))) {
      lines.push(`draft kept: ${draftRel(id)} (delete it to re-draft)`);
      continue;
    }
    const before = deps.meter.spentUsd;
    let answer: CasesAnswer;
    try {
      ({ data: answer } = await deps.llm.call({
        label: `conformance:${id}`,
        system: CASES_SYSTEM,
        user: casesUser(t.rule, { path: t.set.spec, text: specText.get(t.set.spec)! }, t.sites),
        schema: CasesAnswerSchema,
      }));
    } catch (e) {
      if (!(e instanceof LlmError || e instanceof CostCeilingError)) throw e;
      return fail(
        [
          `lemmata: ${e.message}`,
          ...(done.length > 0 ? [`drafts written: ${done.join(', ')}`] : []),
          `not done (nothing written for them): ${targets.slice(i).map((x) => x.rule.id).join(', ')}`,
          `cost so far: $${deps.meter.spentUsd.toFixed(2)}`,
        ].join(NL),
      );
    }
    const result = toCaseFile(id, answer, t.sites.map((s) => s.id));
    await mkdir(draftsDir(root), { recursive: true });
    // review first: a lone case file must never be promotable after a failed review write
    await writeFile(join(root, reviewRel(id)), renderReview(t.rule, t.sites, result, deps.meter.spentUsd - before), 'utf8');
    if ('problems' in result) {
      notDrafted++;
      lines.push(`${id}: not drafted, the model's case set has ${result.problems.length} problem(s); see ${reviewRel(id)}`);
      continue;
    }
    await writeFile(caseDraftPath(root, id), JSON.stringify(result.file, null, 2) + NL, 'utf8');
    done.push(id);
    lines.push(`${id}: ${result.file.examples.length} examples, ${result.file.probes?.count ?? 0} probes -> ${draftRel(id)}`);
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
