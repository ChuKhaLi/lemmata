import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Site } from '../config.js';
import { constantsOf, plantMistakes, type Mistake } from '../reference/mistakes.js';
import { parseReference } from '../reference/parse.js';
import { run, type Answer } from '../reference/run.js';
import type { Program } from '../reference/tree.js';
import { sameValue, type OpenStatus } from './grade.js';
import { drawnFrom, expandProbes, probeStream } from './probes.js';
import { normaliseOutcome } from './results.js';
import { noGenerated, oneLine, withOpenCases, type CaseFile, type Expected, type Gen } from './schema.js';
import { answerProblem, inputProblem, otherHistories, sameSequence, stepKinds, type Sequence } from './sequence.js';
import { canonicalJson, casesPath } from './store.js';

export const REFERENCE_SUFFIX = '.reference.ts';
export const referenceRel = (ruleId: string, where: 'locked' | 'draft'): string => `.lemmata/${where === 'locked' ? 'conformance' : 'drafts'}/${ruleId}${REFERENCE_SUFFIX}`;

/** The reference file's text; null when there is none. */
export async function readReference(root: string, ruleId: string, where: 'locked' | 'draft'): Promise<string | null> {
  try {
    return (await readFile(join(root, referenceRel(ruleId, where)), 'utf8')).replace(/^\uFEFF/, '');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

const weight = (v: unknown): number => {
  if (typeof v === 'string') return Math.ceil(v.length / 50);
  if (typeof v !== 'object' || v === null) return 1;
  return Object.values(v).reduce((n: number, x) => n + weight(x), 1);
};

/** The reference's answer; an outcome the case file does not list is an error like any other. */
function answer(program: Program, file: CaseFile, input: unknown, spent?: { steps: number }): Answer {
  const a = run(program, input, spent);
  // Answers are compared and written out: a long one costs time that no step of the reference pays for.
  if (spent && 'value' in a) spent.steps += 4 * weight(a.value);
  if ('error' in a) return a;
  if (!file.outcomes.includes(a.outcome)) return { error: `the outcome ${a.outcome} is not in outcomes` };
  // An input that is no sequence comes only from the search for differences.
  const wrong = file.stepOutcomes ? (inputProblem(input) ?? answerProblem(a.value, (input as Sequence).steps.length, file.stepOutcomes)) : null;
  return wrong === null ? a : { error: wrong };
}

/**
 * Whether an answer satisfies an expected outcome that may be coarser than it: `reject:late` satisfies `reject`.
 * sequences: the values are answers to sequences, whose step texts must be the same after the map.
 */
export function satisfies(a: Answer, expect: Expected, map?: Site['outcomeMap'], sequences = false): boolean {
  if ('error' in a) return false;
  if (typeof expect !== 'string') {
    const same = (x: unknown, y: unknown): boolean => sameValue(x, y, expect.tolerance);
    return a.outcome === 'value' && (sequences ? sameSequence(a.value, expect.value, [map], same) : same(a.value, expect.value));
  }
  const [got, want] = [normaliseOutcome(a.outcome, map), normaliseOutcome(expect, map)];
  return got === want || got.startsWith(`${want}:`);
}

/** The reference's outcome on each example that names only a coarser one (`reject`), by case id. */
export function exampleOutcomes(program: Program, file: CaseFile): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of file.examples) {
    if (typeof e.expect !== 'string' || e.offReference !== undefined) continue;
    const a = answer(program, file, e.input);
    if ('outcome' in a && a.outcome !== e.expect && satisfies(a, e.expect)) out.set(e.id, a.outcome);
  }
  return out;
}

export type Disagreement = { caseId: string; input: unknown; expect: Expected; reference: Answer };

/** Examples whose expected outcome is not what the reference says; one marked `offReference` is meant to differ. */
export function disagreements(program: Program, file: CaseFile): Disagreement[] {
  return file.examples.flatMap((e) => {
    if (e.offReference !== undefined) return [];
    const reference = answer(program, file, e.input);
    return satisfies(reference, e.expect) ? [] : [{ caseId: e.id, input: e.input, expect: e.expect, reference }];
  });
}

/** The case file with every probe's outcome as the reference gives it, or with none when the rule has no reference. */
export function withProbeOutcomes(program: Program | null, file: CaseFile): { file: CaseFile } | { problems: string[] } {
  if (file.probeInputs === undefined) return { file };
  const problems: string[] = [];
  const probeInputs = file.probeInputs.map(({ expect: _old, ...p }) => {
    if (program === null) return p;
    const a = answer(program, file, p.input);
    if ('error' in a) {
      problems.push(`the reference gives no outcome for probe ${p.id} ${JSON.stringify(p.input)}: ${a.error}`);
      return p;
    }
    return { ...p, expect: a.outcome === 'value' ? { value: a.value } : a.outcome };
  });
  return problems.length > 0 ? { problems } : { file: { ...file, probeInputs } };
}

/** Inputs drawn to choose the probes from; enough for an outcome one input in a few hundred has. */
const MAX_DRAWN = 4000;
const MAX_DRAW_STEPS = 10_000_000;
/** Characters of input drawn, beyond which only the number of probes asked for is drawn. */
const MAX_DRAWN_TEXT = 5_000_000;

/**
 * The case file with its probes chosen and their outcomes filled in. Plain random inputs mostly stop at a rule's first
 * check, so with a reference the edge inputs are kept and the other probes go to the outcomes that have the fewest, as far
 * as the generators make inputs for them.
 */
export function chooseProbes(program: Program | null, file: CaseFile): { file: CaseFile } | { problems: string[] } {
  if (file.probes === undefined) return withProbeOutcomes(program, withOpenCases(file));
  if (program === null) return { file: withOpenCases({ ...file, probeInputs: expandProbes(drawnFrom(file)!) }) };
  const { chosen, repeats, problems } = draw(program, file, file.probes, { edges: true, known: [] });
  if (problems.length > 0) return { problems };
  // Generators with few possible inputs: the number of probes stays what the case set says.
  chosen.push(...repeats.slice(0, file.probes.count - chosen.length));
  return withProbeOutcomes(program, withOpenCases({ ...file, probeInputs: chosen.map((input, i) => ({ id: `p${i + 1}`, input })) }));
}

/** The reference's answer to one input, for a person to read. */
export const referenceAnswer = (program: Program, file: CaseFile, input: unknown): Answer => answer(program, file, input);

/** What the reference marks as left open by the spec: comments that start with `Open:`. */
export const openComments = (source: string): { line: number; text: string }[] =>
  source.split(/\r?\n/).flatMap((l, i) => {
    const m = /\/\/\s*Open:\s*(\S.*)$/i.exec(l);
    const text = m ? oneLine(m[1]!) : '';
    return text === '' ? [] : [{ line: i + 1, text }];
  });

/**
 * How many of the points the reference marks as open are really tried: by an input kept for that very comment, at a site
 * that gets it, and where the other reading would not pass for the reference's, not even after the site's outcomeMap.
 */
export function openStatus(program: Program, source: string, file: CaseFile, conformance: { sites: Record<string, Site>; siteIds: readonly string[] }): OpenStatus {
  const comments = openComments(source);
  const tells = (o: NonNullable<CaseFile['openPoints']>[number]): boolean => {
    const mine = answer(program, file, o.input);
    // Rules without sites have the cases for one function (L4), which is always asked.
    const maps = conformance.siteIds.length === 0 ? [undefined] : conformance.siteIds.filter((s) => (o.sites?.includes(s) ?? true) && noGenerated(file, s) === undefined).map((s) => conformance.sites[s]?.outcomeMap);
    return 'outcome' in mine && maps.some((m) => !satisfies(mine, o.other, m, file.stepOutcomes !== undefined));
  };
  return { points: comments.length, tried: comments.filter((c) => file.openPoints?.some((o) => o.asks === c.text && tells(o))).length };
}
/** `The spec leaves 2 points open (see the reference function), of which 1 is tried: for the rest this result says nothing` */
export const openLine = (o: OpenStatus): string =>
  `The spec leaves ${o.points} point${o.points === 1 ? '' : 's'} open (see the reference function), of which ${o.tried} ${o.tried === 1 ? 'is' : 'are'} tried${o.tried < o.points ? ': for the rest this result says nothing' : ''}`;

/**
 * A model's input for an open point, taken only when it shows something: it has the shape of the other inputs, and the
 * other reading gives another answer there than the reference.
 */
export function checkOpenPoint(program: Program, file: CaseFile, p: { inputJson: string; otherExpect: string }): { input: unknown; other: Expected } | { problem: string } {
  let input: unknown;
  let other: Expected;
  try {
    input = JSON.parse(p.inputJson);
    other = p.otherExpect.startsWith('value:') ? { value: JSON.parse(p.otherExpect.slice('value:'.length)) as unknown } : p.otherExpect;
  } catch (e) {
    return { problem: `not JSON: ${(e as Error).message}` };
  }
  const shaped = file.probes ? sameShape({ type: 'object', fields: file.probes.generators }, input) : file.examples.some((e) => like(e.input, input));
  if (!shaped) return { problem: 'the input does not have the shape of the others' };
  const mine = answer(program, file, input);
  if ('error' in mine) return { problem: `the reference gives no outcome: ${mine.error}` };
  if (!file.outcomes.includes(typeof other === 'string' ? other : 'value')) return { problem: `the other answer ${p.otherExpect} is not in outcomes` };
  const wrong = file.stepOutcomes && typeof other === 'object' ? answerProblem(other.value, (input as Sequence).steps.length, file.stepOutcomes) : null;
  if (wrong !== null) return { problem: `the other answer: ${wrong}` };
  return satisfies(mine, other, undefined, file.stepOutcomes !== undefined) ? { problem: 'both readings give the same' } : { input, other };
}

/** Whether a value is built like an example's: the same fields and types all the way down, and only steps it knows. */
function like(example: unknown, v: unknown): boolean {
  if (Array.isArray(example)) return Array.isArray(v) && (example.length === 0 || v.every((x) => example.some((e) => like(e, x))));
  if (isRecord(example)) return isRecord(v) && Object.keys(example).sort().join() === Object.keys(v).sort().join() && Object.keys(example).every((k) => (k === 'do' ? example[k] === v[k] : like(example[k], v[k])));
  return example === null || typeof example !== typeof v ? example === v : typeof v !== 'number' || Number.isFinite(v);
}

/** Whether a value is built like those of the generator, whatever its ranges: a harness must be able to read it. */
function sameShape(g: Gen, v: unknown): boolean {
  switch (g.type) {
    case 'string':
      return typeof v === 'string';
    case 'integer':
      return Number.isSafeInteger(v);
    case 'number':
      return Number.isFinite(v);
    case 'const':
      return typeof g.value === 'number' ? Number.isFinite(v) : fits(g, v);
    case 'object':
      return isRecord(v) && Object.keys(v).every((k) => Object.hasOwn(g.fields, k)) && Object.entries(g.fields).every(([k, f]) => Object.hasOwn(v, k) && sameShape(f, v[k]));
    case 'array':
      return Array.isArray(v) && v.every((x) => sameShape(g.items, x));
    case 'nullable':
      return v === null || sameShape(g.of, v);
    case 'oneOf':
      return g.of.some((x) => sameShape(x, v));
    default:
      return fits(g, v);
  }
}

export type FreshInput = { id: string; input: unknown; expect: Expected };

/**
 * Inputs for one run of `verify`, with the reference's answers: none is a locked one, and they are written nowhere, so
 * code that is right only on the locked inputs, or a harness that knows their answers, shows. dropped: why the reference
 * has no answer for some input drawn; that is its fault and no site's.
 */
export function freshInputs(program: Program, file: CaseFile, seed: number, count: number): { inputs: FreshInput[]; dropped: string[] } {
  if (file.probes === undefined || count === 0) return { inputs: [], dropped: [] };
  const known = [...file.examples, ...(file.probeInputs ?? [])];
  const { chosen, problems } = draw(program, file, { ...file.probes, seed, count }, { edges: false, known: known.map((c) => c.input) });
  const ids = new Set(known.map((c) => c.id));
  let prefix = 'fresh-';
  while ([...ids].some((id) => id.startsWith(prefix))) prefix = `x${prefix}`;
  const inputs = chosen.flatMap((input, i): FreshInput[] => {
    const a = answer(program, file, input);
    return 'error' in a ? [] : [{ id: `${prefix}${i + 1}`, input, expect: a.outcome === 'value' ? { value: a.value } : a.outcome }];
  });
  return { inputs, dropped: problems };
}

/** Sites some example says are meant to differ from the rule somewhere: random inputs would blame them by chance. */
export function meantToDiffer(file: CaseFile): Set<string> {
  return new Set(file.examples.flatMap((e) => [...(e.offReference === undefined ? [] : (e.sites ?? [])), ...Object.keys(e.notApplicable ?? {})]));
}

/** What an input is counted under when probes are shared out: its outcome, or each kind of step in it with what it got. */
const kindsOf = (file: CaseFile, input: unknown, a: { outcome: string; value?: unknown }): string[] => (file.stepOutcomes ? stepKinds(input, a.value) : [a.outcome]);

/** Up to `count` different inputs: the edge inputs first (unless left out), then those of the kind that has the fewest. */
function draw(
  program: Program,
  file: CaseFile,
  probes: { seed: number; count: number; generators: Record<string, Gen> },
  opts: { edges: boolean; known: unknown[] },
): { chosen: unknown[]; repeats: unknown[]; problems: string[] } {
  const { count } = probes;
  const spent = { steps: 0 };
  const known = new Set(opts.known.map(canonicalJson));
  const seen = new Set<string>();
  /** taken: how many chosen probes are of the kind; rest: inputs that also would be, in the order drawn. */
  type Group = { taken: number; rest: Drawn[]; next: number };
  type Drawn = { input: unknown; groups: Group[]; chosen: boolean };
  const byKind = new Map<string, Group>();
  const chosen: unknown[] = [];
  const repeats: unknown[] = [];
  const problems: string[] = [];
  const take = (one: Drawn): void => {
    one.chosen = true;
    chosen.push(one.input);
    for (const g of one.groups) g.taken++;
  };
  let drawn = 0;
  let text = 0;
  for (const { input, edge } of probeStream({ ...probes, ...(file.stepOutcomes ? { sequences: true } : {}) })) {
    if (drawn >= count && (drawn >= MAX_DRAWN || spent.steps > MAX_DRAW_STEPS || text > MAX_DRAWN_TEXT)) break;
    drawn++;
    const key = canonicalJson(input);
    text += key.length;
    if (known.has(key) || (edge && !opts.edges)) continue;
    if (seen.has(key)) {
      repeats.push(input);
      continue;
    }
    seen.add(key);
    const a = answer(program, file, input, spent);
    if ('error' in a) {
      problems.push(`the reference gives no outcome for the generated input ${JSON.stringify(input)}: ${a.error}`);
      continue;
    }
    const one: Drawn = { input, groups: [], chosen: false };
    for (const kind of kindsOf(file, input, a)) {
      let group = byKind.get(kind);
      if (!group) byKind.set(kind, (group = { taken: 0, rest: [], next: 0 }));
      one.groups.push(group);
    }
    if (edge && chosen.length < count) take(one);
    else for (const g of one.groups) g.rest.push(one);
  }
  while (chosen.length < count) {
    // An input of several kinds may have been taken for another of them.
    for (const g of byKind.values()) while (g.next < g.rest.length && g.rest[g.next]!.chosen) g.next++;
    const open = [...byKind.values()].filter((g) => g.next < g.rest.length);
    if (open.length === 0) break;
    const fewest = open.reduce((x, g) => (g.taken < x.taken ? g : x));
    take(fewest.rest[fewest.next]!);
  }
  return { chosen, repeats, problems };
}

const MAX_KINDS = 30;
/** `probes by step: edit → accept 21, edit → reject:closed 8; none reaches reject:odd`: how many probes have such a step. */
function stepsLine(file: CaseFile, stepOutcomes: string[]): string | null {
  const counts = new Map<string, number>();
  const reached = new Set<string>();
  for (const p of file.probeInputs ?? []) {
    if (typeof p.expect !== 'object') continue;
    for (const s of (p.expect.value as { steps: string[] }).steps) reached.add(s);
    for (const k of stepKinds(p.input, p.expect.value)) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  const kinds = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`);
  const never = stepOutcomes.filter((o) => !reached.has(o) && !stepOutcomes.some((x) => x.startsWith(`${o}:`)));
  return `probes by step: ${kinds.slice(0, MAX_KINDS).join(', ')}${kinds.length > MAX_KINDS ? ` and ${kinds.length - MAX_KINDS} more` : ''}${never.length > 0 ? `; none reaches ${never.join(', ')}` : ''}`;
}

/** `probes by outcome: value 21, reject:late 22; none reaches reject:odd`; null when no probe has an outcome. */
export function probesLine(file: CaseFile): string | null {
  if (file.stepOutcomes) return stepsLine(file, file.stepOutcomes);
  const counts = new Map(file.outcomes.map((o) => [o, 0]));
  let any = false;
  for (const p of file.probeInputs ?? []) {
    if (p.expect === undefined) continue;
    any = true;
    const o = typeof p.expect === 'string' ? p.expect : 'value';
    counts.set(o, (counts.get(o) ?? 0) + 1);
  }
  if (!any) return null;
  const reached = [...counts].filter(([, n]) => n > 0).map(([o, n]) => `${o} ${n}`);
  // `reject` beside `reject:late` is only there for sites that cannot say more.
  const never = [...counts].filter(([o, n]) => n === 0 && !file.outcomes.some((x) => x.startsWith(`${o}:`))).map(([o]) => o);
  return `probes by outcome: ${reached.join(', ')}${never.length > 0 ? `; none reaches ${never.join(', ')}` : ''}`;
}

/** outside: the input is not one the rule's generators can make. */
export type MissedMistake = { line: number; from: string; to: string; input: unknown; reference: Answer; mistake: Answer; outside: boolean; caughtByProbes: boolean };
/**
 * total: planted mistakes that change some answer. byExamples / caught: how many of them the examples alone, and all
 * cases, would catch. same: mistakes for which no input showed a difference, left out of total. untried: mistakes left
 * out because the reference is too slow to try them all. sites: of is total without the mistakes a site's outcomeMap
 * cannot tell from the right answer. probes: see `probesLine`.
 */
export type Strength = {
  total: number;
  caught: number;
  byExamples: number;
  same: { line: number; from: string; to: string }[];
  untried: number;
  sites: { site: string; caught: number; of: number }[];
  missed: MissedMistake[];
  probes: string | null;
};

/** Counted in steps, not time, so the same files give the same numbers on every machine. */
const MAX_STRENGTH_STEPS = 20_000_000;
/** Changed inputs tried, for the examples and again for the probes. */
const MAX_CHANGED = 2000;

type Case = { input?: unknown; expect: Expected; sites?: string[] | undefined; notApplicable?: Record<string, string> | undefined };

/**
 * Plants one mistake at a time and asks whether a site making it would fail a case. suggest: also find an input for each
 * mistake only the probes catch (for the review); otherwise `missed` holds just those nothing catches.
 */
export function measureStrength(
  program: Program,
  file: CaseFile,
  conformance: { sites: Record<string, Site>; siteIds: readonly string[] },
  opts: { suggest?: boolean } = {},
): Strength {
  const spent = { steps: 0 };
  // An example meant to differ from the reference says nothing about a mistake in it.
  const examples: Case[] = file.examples.filter((e) => e.offReference === undefined);
  const nobody = conformance.siteIds.length > 0 && conformance.siteIds.every((s) => noGenerated(file, s) !== undefined);
  const probes: Case[] = (nobody ? [] : (file.probeInputs ?? [])).flatMap((p) => (p.expect === undefined ? [] : [{ ...p, expect: p.expect, notApplicable: file.probes?.notApplicable }]));
  const pool = searchPool(program, file, spent);
  const out: Strength = { total: 0, caught: 0, byExamples: 0, same: [], untried: 0, sites: conformance.siteIds.map((site) => ({ site, caught: 0, of: 0 })), missed: [], probes: probesLine(file) };
  const mistakes = plantMistakes(program, file.outcomes, file.stepOutcomes);
  const right = (a: Answer, expect: Expected, map?: Site['outcomeMap']): boolean => satisfies(a, expect, map, file.stepOutcomes !== undefined);

  for (const [i, m] of mistakes.entries()) {
    if (spent.steps > MAX_STRENGTH_STEPS) {
      out.untried = mistakes.length - i;
      break;
    }
    const memo = new Map<Case, Answer>();
    const says = (c: Case): Answer => {
      let a = memo.get(c);
      if (a === undefined) memo.set(c, (a = answer(m.program, file, c.input, spent)));
      return a;
    };
    const byExamples = examples.some((c) => !right(says(c), c.expect));
    const caught = byExamples || probes.some((c) => !right(says(c), c.expect));
    if (!caught || (opts.suggest === true && !byExamples)) {
      const shown = findDifference(m, file, pool, spent);
      if (shown !== null) out.missed.push({ line: m.line, from: m.from, to: m.to, ...shown, caughtByProbes: caught });
      else if (!caught) {
        // The search was cut short, so "no difference" would be a guess.
        if (spent.steps > MAX_STRENGTH_STEPS) {
          out.untried = mistakes.length - i;
          break;
        }
        out.same.push({ line: m.line, from: m.from, to: m.to });
        continue;
      }
    }
    out.total++;
    if (byExamples) out.byExamples++;
    if (caught) out.caught++;
    for (const s of out.sites) {
      const map = conformance.sites[s.site]?.outcomeMap;
      const applies = (c: Case): boolean => (c.sites === undefined || c.sites.includes(s.site)) && !(c.notApplicable && Object.hasOwn(c.notApplicable, s.site));
      const own = [...examples, ...probes].filter(applies);
      if (own.some((c) => !right(says(c), c.expect, map))) {
        s.caught++;
        s.of++;
      } else if (!own.some((c) => !right(says(c), c.expect))) s.of++;
    }
  }
  return out;
}

type Candidate = { input: unknown; reference: Answer; key: string; outside: boolean };

function findDifference(m: Mistake, file: CaseFile, pool: () => Generator<Candidate>, spent: { steps: number }): Pick<MissedMistake, 'input' | 'reference' | 'mistake' | 'outside'> | null {
  let fallback: ReturnType<typeof findDifference> = null;
  for (const c of pool()) {
    if (c.outside && fallback !== null) continue;
    const mistake = answer(m.program, file, c.input, spent);
    if (canonicalJson(mistake) === c.key) continue;
    const found = { input: c.input, reference: c.reference, mistake, outside: c.outside };
    if (!c.outside) return found;
    fallback = found;
  }
  return fallback;
}

/**
 * Inputs that may tell a mistake from the reference, best suggestions first: the examples' own inputs, examples with one
 * part changed, the probes, then fresh generated inputs and changed probes. Changed parts go beyond the generators, or a
 * range that is too narrow would hide the very mistakes it lets through; they have a share of the search, so many
 * examples never crowd the rest out. Computed once, as far as needed; inputs the reference rejects are left out.
 */
function searchPool(program: Program, file: CaseFile, spent: { steps: number }): () => Generator<Candidate> {
  const known: Candidate[] = [];
  const source = (function* (): Generator<unknown> {
    const constants = constantsOf(program);
    const probes = (file.probeInputs ?? []).map((p) => p.input);
    const changed = (inputs: unknown[]): Generator<unknown> => inTurn(inputs.map((x) => variations(x, constants, numbersIn(x))), MAX_CHANGED);
    yield* file.examples.map((e) => e.input);
    if (file.stepOutcomes) yield* inTurn(file.examples.map((e) => otherHistories(e.input)), MAX_CHANGED);
    yield* changed(file.examples.map((e) => e.input));
    yield* probes;
    if (file.stepOutcomes) yield* inTurn(probes.map(otherHistories), MAX_CHANGED);
    if (file.probes) {
      let n = 0;
      for (const { input } of probeStream({ ...drawnFrom(file)!, seed: (file.probes.seed ^ 0x9e3779b9) >>> 0 })) {
        if (++n > 300) break;
        yield input;
      }
    }
    yield* changed(probes);
  })();
  const seen = new Set<string>();
  const generators = file.probes?.generators;
  const next = (): Candidate | null => {
    while (spent.steps <= MAX_STRENGTH_STEPS) {
      const { value: input, done } = source.next();
      if (done) return null;
      const key = canonicalJson(input);
      if (seen.has(key)) continue;
      seen.add(key);
      spent.steps += Math.ceil(key.length / 50);
      const reference = answer(program, file, input, spent);
      if ('error' in reference) continue;
      return { input, reference, key: canonicalJson(reference), outside: generators !== undefined && !fits({ type: 'object', fields: generators }, input) };
    }
    return null;
  };
  return function* () {
    for (let i = 0; ; i++) {
      if (i === known.length) {
        const c = next();
        if (c === null) return;
        known.push(c);
      }
      yield known[i]!;
    }
  };
}

/** One from each in turn, so the first few do not use up the limit. */
function* inTurn(sources: Generator<unknown>[], limit: number): Generator<unknown> {
  let live = sources;
  for (let n = 0; live.length > 0; ) {
    const next: Generator<unknown>[] = [];
    for (const s of live) {
      const { value, done } = s.next();
      if (done) continue;
      if (++n > limit) return;
      yield value;
      next.push(s);
    }
    live = next;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function numbersIn(v: unknown): number[] {
  if (typeof v === 'number') return [v];
  if (typeof v !== 'object' || v === null) return [];
  return Object.values(v).flatMap(numbersIn);
}

const MAX_TEXT = 5000;
const MAX_LIST = 200;

/** Copies of `v` with exactly one part changed, so each makes a pair with the original. */
function* variations(v: unknown, constants: { numbers: number[]; strings: string[] }, others: number[]): Generator<unknown> {
  if (typeof v === 'number') {
    for (const c of new Set([v, ...constants.numbers, ...others])) for (const n of [c, c - 1, c + 1]) if (n !== v && Number.isSafeInteger(n)) yield n;
  } else if (typeof v === 'boolean') {
    yield !v;
  } else if (typeof v === 'string') {
    for (const s of constants.strings) yield* [s, s + v, v + s];
    yield* ['', v + 'a'];
    for (const c of constants.numbers) for (const n of [c, c - 1, c + 1]) if (n >= 0 && n <= MAX_TEXT) yield v.slice(0, n).padEnd(n, 'a');
  } else if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) for (const x of variations(v[i], constants, others)) yield v.map((y, j) => (i === j ? x : y));
    yield [];
    if (v.length > 0) for (const c of new Set([v.length, ...constants.numbers])) for (const n of [c, c - 1, c + 1]) if (n > 0 && n <= MAX_LIST) yield Array.from({ length: n }, (_, i) => v[i] ?? v[0]);
  } else if (isRecord(v)) {
    for (const key of Object.keys(v)) {
      for (const x of variations(v[key], constants, others)) {
        const copy: Record<string, unknown> = {};
        for (const k of Object.keys(v)) Object.defineProperty(copy, k, { value: k === key ? x : v[k], enumerable: true, writable: true, configurable: true });
        yield copy;
      }
    }
  }
}

const CHARS: Record<string, RegExp> = { alnum: /^[a-zA-Z0-9]*$/, ascii: /^[ -~]*$/, email: /^[^@]+@[^@]+$/ };

/** Whether a generator can make this value (its `edge` values included). */
function fits(g: Gen, v: unknown): boolean {
  if ('edge' in g && g.edge?.some((e) => e === v)) return true;
  switch (g.type) {
    case 'string':
      return typeof v === 'string' && v.length >= (g.minLength ?? 0) && v.length <= Math.max(g.minLength ?? 0, g.maxLength ?? 16) && (CHARS[g.chars ?? 'alnum']?.test(v) ?? true);
    case 'integer':
      return Number.isInteger(v) && (v as number) >= g.min && (v as number) <= g.max;
    case 'number':
      return typeof v === 'number' && v >= g.min && v <= g.max;
    case 'boolean':
      return typeof v === 'boolean';
    case 'enum':
      return g.values.some((x) => canonicalJson(x) === canonicalJson(v));
    case 'const':
      return canonicalJson(g.value) === canonicalJson(v);
    case 'object':
      return isRecord(v) && Object.keys(v).every((k) => Object.hasOwn(g.fields, k)) && Object.entries(g.fields).every(([k, f]) => Object.hasOwn(v, k) && fits(f, v[k]));
    case 'array':
      return Array.isArray(v) && v.length >= (g.minItems ?? 0) && v.length <= Math.max(g.minItems ?? 0, g.maxItems ?? 4) && v.every((x) => fits(g.items, x));
    case 'nullable':
      return v === null || fits(g.of, v);
    case 'oneOf':
      return g.of.some((x) => fits(x, v));
  }
}

/** `cases catch 18/18 planted mistakes (examples alone 16/18; 1 more showed no difference); web's cases catch 12/18` */
export function strengthLine(s: Strength): string {
  const notes = [
    `examples alone ${s.byExamples}/${s.total}`,
    ...(s.same.length > 0 ? [`${s.same.length} more showed no difference`] : []),
    ...(s.untried > 0 ? [`${s.untried} not tried: the reference takes too many steps`] : []),
  ];
  const weaker = s.sites.filter((x) => x.caught < Math.min(x.of, s.caught)).map((x) => `; ${x.site}'s cases catch ${x.caught}/${x.of}`);
  return `cases catch ${s.caught}/${s.total} planted mistakes (${notes.join('; ')})${weaker.join('')}`;
}

/**
 * The locked reference of a rule, checked against its locked cases; null when it has none. Throws when the two do not
 * belong together: locking writes the probe outcomes from the reference, so one of them was changed since.
 */
export async function lockedReference(root: string, ruleId: string, file: CaseFile | null): Promise<Program | null> {
  const source = await readReference(root, ruleId, 'locked');
  const stored = (file?.probeInputs ?? []).some((p) => p.expect !== undefined);
  const bad = (why: string): never => {
    throw new Error(`Invalid case file ${casesPath(root, ruleId)}: ${why}; run \`lemmata lock --accept --allow-changes\` after reading the change`);
  };
  if (source === null) return stored ? bad(`its probes have outcomes but ${referenceRel(ruleId, 'locked')} is gone`) : null;
  if (file === null) throw new Error(`${referenceRel(ruleId, 'locked')} has no locked case set`);
  const parsed = parseFor(ruleId, 'locked', source, { types: false });
  if ('problems' in parsed) throw new Error(`Invalid reference function: ${parsed.problems.join('; ')}`);
  if (disagreements(parsed.program, file).length > 0) bad('an example does not agree with the reference function');
  const filled = withProbeOutcomes(parsed.program, file);
  if ('problems' in filled) return bad(filled.problems[0]!);
  return canonicalJson(filled.file) === canonicalJson(file) ? parsed.program : bad('its probe outcomes are not those of the reference function');
}

/** Parse the reference and hold it against the case set: the one way in for the review, the lock and verify. */
export function parseFor(ruleId: string, where: 'locked' | 'draft', source: string, opts: { types?: boolean } = {}): { program: Program } | { problems: string[] } {
  const p = parseReference(source, opts);
  return 'problems' in p ? { problems: p.problems.map((x) => `${referenceRel(ruleId, where)}: ${x}`) } : p;
}
