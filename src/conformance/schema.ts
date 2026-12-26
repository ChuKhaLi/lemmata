import { z } from 'zod';
import { RULE_ID_PATTERN } from '../rules/schema.js';
import { answerProblem, generatorProblem, inputProblem } from './sequence.js';

/** Site ids go into result file names and reasons (`conformance-wrong:<site>:<case>`). */
export const SITE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** `accept`, `reject`, `reject:<code>` or `value`; the case file declares which of these its rule uses. */
export const OUTCOME_PATTERN = /^(accept|reject|value|reject:[A-Za-z0-9_][A-Za-z0-9._-]*)$/;

export type Gen =
  | { type: 'string'; minLength?: number; maxLength?: number; chars?: 'alnum' | 'ascii' | 'unicode' | 'email'; edge?: string[] }
  | { type: 'integer'; min: number; max: number; edge?: number[] }
  | { type: 'number'; min: number; max: number; edge?: number[] }
  | { type: 'boolean' }
  | { type: 'enum'; values: unknown[] }
  | { type: 'object'; fields: Record<string, Gen> }
  | { type: 'array'; items: Gen; minItems?: number; maxItems?: number }
  | { type: 'const'; value: unknown }
  /** null, or what the other generator makes. */
  | { type: 'nullable'; of: Gen }
  /** What one of the others makes, each as likely: the different steps of a sequence, say. */
  | { type: 'oneOf'; of: Gen[] };

const count = z.number().int().min(0);
/** More probes would make every harness run slow; also bounds the expansion lemmata does when locking. */
export const MAX_PROBES = 1000;

export const GenSchema: z.ZodType<Gen> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z
      .object({
        type: z.literal('string'),
        minLength: count.optional(),
        maxLength: count.optional(),
        chars: z.enum(['alnum', 'ascii', 'unicode', 'email']).optional(),
        edge: z.array(z.string()).optional(),
      })
      .strict(),
    z.object({ type: z.literal('integer'), min: z.number().int(), max: z.number().int(), edge: z.array(z.number().int()).optional() }).strict(),
    z.object({ type: z.literal('number'), min: z.number().finite(), max: z.number().finite(), edge: z.array(z.number().finite()).optional() }).strict(),
    z.object({ type: z.literal('boolean') }).strict(),
    z.object({ type: z.literal('enum'), values: z.array(z.unknown()).min(1) }).strict(),
    z.object({ type: z.literal('object'), fields: z.record(GenSchema) }).strict(),
    z.object({ type: z.literal('array'), items: GenSchema, minItems: count.optional(), maxItems: count.optional() }).strict(),
    z.object({ type: z.literal('const'), value: z.unknown() }).strict(),
    z.object({ type: z.literal('nullable'), of: GenSchema }).strict(),
    z.object({ type: z.literal('oneOf'), of: z.array(GenSchema).min(1) }).strict(),
  ]).superRefine((g, ctx) => {
    // z.unknown() also accepts a missing key; a const must say its value, even if that is null.
    const order = (lo: number | undefined, hi: number | undefined, path: string, message: string) => {
      if (lo !== undefined && hi !== undefined && lo > hi) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };
    if (g.type === 'integer' || g.type === 'number') order(g.min, g.max, 'max', 'max must not be below min');
    if (g.type === 'string') order(g.minLength, g.maxLength, 'maxLength', 'maxLength must not be below minLength');
    if (g.type === 'array') order(g.minItems, g.maxItems, 'maxItems', 'maxItems must not be below minItems');
    if (g.type === 'const' && !('value' in g)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['value'], message: 'const generator needs a value' });
  }),
) as z.ZodType<Gen>;

export const MAX_MEANING = 300;
export const MAX_OPEN_POINTS = 20;
const ONE_LINE = /^[^\s\p{C}][^\p{C}\u2028\u2029]*$/u;
const siteId = z.string().regex(SITE_ID_PATTERN, 'site id must match ^[a-z0-9][a-z0-9-]*$');
const caseId = z.string().min(1);

const ExpectSchema = z.union([z.string(), z.object({ value: z.unknown(), tolerance: z.number().nonnegative().optional() }).strict()]);

const ExampleSchema = z
  .object({
    id: caseId,
    input: z.unknown(),
    expect: ExpectSchema,
    sites: z.array(siteId).min(1).optional(),
    notApplicable: z.record(siteId, z.string().min(1)).optional(),
    /** Why these sites are meant to differ from the rule's reference function here. */
    offReference: z.string().min(1).optional(),
  })
  .strict();

/**
 * expect: what the rule's reference function answers, written by lemmata when locking; absent without a reference.
 * open: made from openPoints.
 */
const ProbeInputSchema = z.object({ id: caseId, input: z.unknown(), open: z.literal(true).optional(), sites: z.array(siteId).min(1).optional(), expect: ExpectSchema.optional() }).strict();

export const CaseFileSchema = z
  .object({
    protocol: z.literal(1),
    rule: z.string().regex(RULE_ID_PATTERN, 'rule must be a rule id'),
    outcomes: z.array(z.string().regex(OUTCOME_PATTERN, 'outcome must be accept, reject, reject:<code> or value')).min(1),
    /** What the value of a `value` outcome is, never which one an input gets: the calls for the reference and the link see it. */
    valueMeaning: z.string().max(MAX_MEANING).regex(/^\S[^\r\n]*$/, 'valueMeaning must be one line of text').optional(),
    /** What a step can answer; its presence makes this a set of sequences (see sequence.ts). */
    stepOutcomes: z.array(z.string().regex(OUTCOME_PATTERN, 'a step outcome must be accept, reject or reject:<code>').refine((o) => o !== 'value', 'a step cannot answer a value; put it into end')).min(1).optional(),
    examples: z.array(ExampleSchema),
    /**
     * Inputs on which two readings of the spec part; each becomes one of probeInputs. asks: the text of the `// Open:`
     * comment in the reference it is there for. other: what the reading the reference did not take would answer.
     */
    openPoints: z
      .array(z.object({ asks: z.string().max(MAX_MEANING).regex(ONE_LINE, 'asks must be one line of text, without control characters'), input: z.unknown(), other: ExpectSchema, sites: z.array(siteId).min(1).optional() }).strict())
      .max(MAX_OPEN_POINTS)
      .optional(),
    probes: z
      .object({
        seed: z.number().int().min(0).max(4294967295),
        count: count.max(MAX_PROBES, `probes.count must be at most ${MAX_PROBES}`),
        generators: z.record(GenSchema),
        /** Sites that get no generated inputs, each with the reason: only their examples check them. */
        notApplicable: z.record(siteId, z.string().regex(ONE_LINE, 'the reason must be one line of text, without control characters')).optional(),
      })
      .strict()
      .optional(),
    probeInputs: z.array(ProbeInputSchema).optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.valueMeaning !== undefined && !f.outcomes.includes('value')) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['valueMeaning'], message: 'valueMeaning needs "value" in outcomes' });
    const seen = new Set<string>();
    const ids: [string, (string | number)[]][] = [
      ...f.examples.map((e, i): [string, (string | number)[]] => [e.id, ['examples', i, 'id']]),
      ...(f.probeInputs ?? []).map((p, i): [string, (string | number)[]] => [p.id, ['probeInputs', i, 'id']]),
    ];
    // z.unknown() also accepts a missing key; every case must carry its input, even if that is null.
    f.examples.forEach((e, i) => {
      if (!('input' in e)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['examples', i, 'input'], message: `case "${e.id}" has no input` });
    });
    (f.probeInputs ?? []).forEach((p, i) => {
      if (!('input' in p)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['probeInputs', i, 'input'], message: `case "${p.id}" has no input` });
    });
    (f.openPoints ?? []).forEach((o, i) => {
      const why = !('input' in o) ? 'has no input' : f.stepOutcomes ? inputProblem(o.input) : null;
      if (why !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['openPoints', i, 'input'], message: `open point ${i + 1}: ${why}` });
    });
    for (const [id, path] of ids) {
      if (seen.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `duplicate case id "${id}"` });
      seen.add(id);
    }
    if (f.stepOutcomes !== undefined) {
      const add = (path: (string | number)[], message: string): void => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
      if (f.outcomes.length !== 1 || f.outcomes[0] !== 'value') add(['outcomes'], 'with stepOutcomes, outcomes must be ["value"]');
      const generators = f.probes ? generatorProblem(f.probes.generators) : null;
      if (generators !== null) add(['probes', 'generators'], generators);
      for (const [list, name] of [[f.examples, 'examples'], [f.probeInputs ?? [], 'probeInputs']] as const) {
        list.forEach((c, i) => {
          const input = inputProblem(c.input);
          if (input !== null) return add([name, i, 'input'], `case "${c.id}": ${input}`);
          if (typeof c.expect !== 'object') return;
          const answer = answerProblem(c.expect.value, (c.input as { steps: unknown[] }).steps.length, f.stepOutcomes!);
          if (answer !== null) add([name, i, 'expect'], `case "${c.id}": ${answer}`);
        });
      }
    }
    f.examples.forEach((e, i) => {
      // Without sites one line would overrule the reference everywhere.
      if (e.offReference !== undefined && e.sites === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['examples', i, 'offReference'], message: `case "${e.id}" has offReference, so it must name its sites` });
      }
    });
    const expecting = [
      ...f.examples.map((e, i) => ({ id: e.id, expect: e.expect, at: ['examples', i] as (string | number)[] })),
      ...(f.probeInputs ?? []).flatMap((p, i) => (p.expect === undefined ? [] : [{ id: p.id, expect: p.expect, at: ['probeInputs', i] as (string | number)[] }])),
    ];
    expecting.forEach((e) => {
      if (typeof e.expect === 'object' && !('value' in e.expect)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...e.at, 'expect', 'value'], message: `case "${e.id}" expects a value but gives none` });
      }
      // A bare 'value' says nothing about which value; the object form carries it.
      if (e.expect === 'value') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...e.at, 'expect'], message: `case "${e.id}" must give the expected value as { value: ... }` });
        return;
      }
      const wanted = typeof e.expect === 'string' ? e.expect : 'value';
      if (!f.outcomes.includes(wanted)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...e.at, 'expect'], message: `case "${e.id}" expects "${wanted}", which is not in outcomes` });
      }
    });
  });

export type CaseFile = z.infer<typeof CaseFileSchema>;

type ProbeInput = NonNullable<CaseFile['probeInputs']>[number];
/** The open points as cases: `open-1`, ... An id another case has already is left to it. */
export function openCases(file: Pick<CaseFile, 'examples' | 'openPoints' | 'probeInputs'>): ProbeInput[] {
  let prefix = 'open-';
  const taken = [...file.examples, ...(file.probeInputs ?? []).filter((p) => p.open !== true)].map((c) => c.id);
  while (taken.some((id) => id.startsWith(prefix))) prefix = `x${prefix}`;
  return (file.openPoints ?? []).map((o, i) => ({ id: `${prefix}${i + 1}`, input: o.input, open: true as const, ...(o.sites ? { sites: o.sites } : {}) }));
}

/** The case file with exactly the cases its openPoints make now; its other probeInputs stay. */
export function withOpenCases(file: CaseFile): CaseFile {
  const own = (file.probeInputs ?? []).filter((p) => p.open !== true);
  const probeInputs = [...own, ...openCases(file)];
  const { probeInputs: had, ...rest } = file;
  return had === undefined && probeInputs.length === 0 ? file : probeInputs.length === 0 && had!.length > 0 ? rest : { ...file, probeInputs };
}

/** Text of a model or a file as one line that a case file, a review and a terminal may hold. */
export function oneLine(s: string, max = MAX_MEANING): string {
  const line = s.replace(/[\s\p{C}]+/gu, ' ').trim();
  if (line.length <= max) return line;
  let out = '';
  for (const c of line) {
    if (out.length + c.length > max - 3) break; // whole characters: half of one is no text
    out += c;
  }
  return `${out}...`;
}

/** Why a site gets no generated inputs, locked or fresh; undefined when it gets them like every other. */
export function noGenerated(file: Pick<CaseFile, 'probes'>, site: string): string | undefined {
  const why = file.probes?.notApplicable;
  return why !== undefined && Object.hasOwn(why, site) ? why[site] : undefined;
}

export const NONE_TO_COMPARE = 'without a reference function no other site is left to compare them with';
/** The site whose generated inputs show nothing: it alone gets them, and no reference function says what is right. */
export function leftAlone(file: Pick<CaseFile, 'probes'>, siteIds: readonly string[], hasReference: boolean): string | undefined {
  const left = siteIds.filter((s) => noGenerated(file, s) === undefined);
  return !hasReference && left.length === 1 && left.length < siteIds.length ? left[0] : undefined;
}

/**
 * What makes a case set unusable for the sites registered for its rule: a case naming a site the rule does not have,
 * or a site no example applies to (the grader would give it conformance-no-cases).
 */
export function caseSiteProblems(file: CaseFile, siteIds: readonly string[]): string[] {
  const problems: string[] = [];
  const known = new Set(siteIds);
  const unknown = (id: string, names: string[]) => {
    for (const s of names) if (!known.has(s)) problems.push(`case "${id}" names site "${s}", which is not a site of ${file.rule}`);
  };
  for (const e of file.examples) unknown(e.id, [...(e.sites ?? []), ...Object.keys(e.notApplicable ?? {})]);
  for (const p of file.probeInputs ?? []) unknown(p.id, p.sites ?? []);
  file.openPoints?.forEach((o, i) => unknown(`open point ${i + 1}`, o.sites ?? []));
  for (const s of Object.keys(file.probes?.notApplicable ?? {})) if (!known.has(s)) problems.push(`probes.notApplicable names site "${s}", which is not a site of ${file.rule}`);
  problems.push(...offReferenceProblems(file, siteIds));
  for (const s of siteIds) {
    const reached = file.examples.some((e) => (e.sites === undefined || e.sites.includes(s)) && !(e.notApplicable && Object.hasOwn(e.notApplicable, s)));
    if (!reached) problems.push(`no example applies to site ${s}`);
  }
  return problems;
}

/** An example meant to differ from the reference must leave some site following it, or it overrules it everywhere. */
export function offReferenceProblems(file: CaseFile, siteIds: readonly string[]): string[] {
  return file.examples
    .filter((e) => e.offReference !== undefined && siteIds.every((s) => e.sites?.includes(s)))
    .map((e) => `case "${e.id}" has offReference for every site of the rule; change the reference instead`);
}
export type Example = CaseFile['examples'][number];
export type Expected = Example['expect'];
