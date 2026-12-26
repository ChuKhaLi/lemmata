import { normaliseOutcome } from './results.js';
import type { Gen } from './schema.js';
import { canonicalJson } from './store.js';

/**
 * Everything that knows what a sequence is. A sequence set (`stepOutcomes` in the case file) has inputs
 * `{ start, steps: [{ do, ... }] }`, and the answer is the value `{ steps: [one text per step], end }`.
 */
export type Sequence = { start: unknown; steps: ({ do: string } & Record<string, unknown>)[] };
export type SequenceAnswer = { steps: string[]; end: unknown };
type Map = Record<string, string> | undefined;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasExactly = (v: Record<string, unknown>, a: string, b: string): boolean => Object.keys(v).length === 2 && Object.hasOwn(v, a) && Object.hasOwn(v, b);

/** Why an input is no sequence, or null. */
export function inputProblem(v: unknown): string | null {
  if (!isRecord(v) || !hasExactly(v, 'start', 'steps') || !Array.isArray(v.steps)) return 'the input of a sequence has exactly `start` and a list `steps`';
  const bad = v.steps.findIndex((s) => !isRecord(s) || typeof s.do !== 'string');
  return bad < 0 ? null : `step ${bad + 1} must be an object with a text field \`do\``;
}

/** Why a value is no answer to a sequence of this many steps, or null. */
export function answerProblem(v: unknown, steps: number, stepOutcomes: readonly string[]): string | null {
  if (!isRecord(v) || !hasExactly(v, 'steps', 'end') || v.end === undefined || !Array.isArray(v.steps)) return 'the answer to a sequence has exactly a list steps and end';
  if (v.steps.length !== steps) return `${v.steps.length} answer${v.steps.length === 1 ? '' : 's'} for ${steps} step${steps === 1 ? '' : 's'}`;
  const bad = v.steps.findIndex((s) => !stepOutcomes.includes(s as string));
  return bad < 0 ? null : `step ${bad + 1} answers ${JSON.stringify(v.steps[bad])}, which is not in stepOutcomes`;
}

/** Why these generators would not make sequences, or null. */
export function generatorProblem(gens: Record<string, Gen>): string | null {
  if (!hasExactly(gens, 'start', 'steps')) return 'the generators of a sequence set are exactly `start` and `steps`';
  const { steps } = gens as { steps: Gen };
  if (steps.type !== 'array') return 'the generator of `steps` must be an array';
  const says = (g: Gen): boolean => {
    if (g.type === 'oneOf') return g.of.every(says);
    if (g.type !== 'object' || !Object.hasOwn(g.fields, 'do')) return false;
    const name = g.fields.do!;
    return name.type === 'const' ? typeof name.value === 'string' : name.type === 'enum' && name.values.every((x) => typeof x === 'string');
  };
  return says(steps.items) ? null : 'every step the generators make must be an object whose `do` is a fixed text (a const or an enum of texts)';
}

/** The answer's two parts as far as they are there: a site may answer anything. */
const partsOf = (v: unknown): { steps: unknown[] | null; end: unknown } => (isRecord(v) ? { steps: Array.isArray(v.steps) ? v.steps : null, end: v.end } : { steps: null, end: undefined });
const said = (v: unknown, maps: readonly Map[]): string | null => (typeof v === 'string' ? maps.reduce((o: string, m) => normaliseOutcome(o, m), v) : null);

/**
 * Whether two answers are the same, step texts after these outcome maps. Only the texts are mapped: `end` is data.
 * sameEnd: how the ends compare.
 */
export function sameSequence(a: unknown, b: unknown, maps: readonly Map[], sameEnd: (x: unknown, y: unknown) => boolean): boolean {
  if (![a, b].every((v) => isRecord(v) && hasExactly(v, 'steps', 'end') && v.end !== undefined)) return false;
  const [x, y] = [partsOf(a), partsOf(b)];
  if (x.steps === null || y.steps === null || x.steps.length !== y.steps.length) return false;
  return x.steps.every((s, i) => said(s, maps) !== null && said(s, maps) === said(y.steps![i], maps)) && sameEnd(x.end, y.end);
}

type SiteLine = { outcome?: string | undefined; value?: unknown; error?: string | undefined } | undefined;
/** Why a site's line has no steps to compare, or null. A wrong number of steps is a difference like any other. */
export function brokenLine(line: SiteLine): string | null {
  if (line === undefined) return 'no result';
  if (line.error !== undefined) return `error ${line.error}`;
  if (line.outcome !== 'value') return `answered ${line.outcome}, not a value with steps and end`;
  const v = line.value;
  return isRecord(v) && hasExactly(v, 'steps', 'end') && Array.isArray(v.steps) && v.end !== undefined ? null : 'the value is not exactly a list steps and an end';
}

/** Why a line is no answer to these steps at all, or null: with no expected answer, sites could agree on nonsense. */
export function noAnswer(line: SiteLine, input: unknown, stepOutcomes: readonly string[], map: Map): string | null {
  const broken = brokenLine(line);
  if (broken !== null) return broken;
  const value = line!.value as SequenceAnswer;
  const own = { ...value, steps: value.steps.map((s) => (typeof s === 'string' ? normaliseOutcome(s, map) : s)) };
  return answerProblem(own, (input as Sequence).steps.length, stepOutcomes.map((o) => normaliseOutcome(o, map)));
}

/**
 * step: index of the first step answered otherwise; null when it is not a step. end: the fields of `end` that differ, or just
 * `end` when it has none.
 */
export type FirstDifference = { step: number | null; end: string[] };
/** broken: why the sites that gave no answer to compare did not (see `brokenLine`). */
export type SequenceFailure = FirstDifference & { broken: Record<string, string> };

/** The difference that comes first: an earlier step before a later one, a step before the end. */
export function failureOf(all: FirstDifference[], broken: Record<string, string>): SequenceFailure {
  const rank = (d: FirstDifference): number => d.step ?? Number.MAX_SAFE_INTEGER;
  const first = all.filter((d) => d.step !== null || d.end.length > 0).sort((x, y) => rank(x) - rank(y))[0];
  return { ...(first ?? { step: null, end: [] }), broken };
}

export function firstDifference(a: unknown, b: unknown, maps: readonly Map[], sameEnd: (x: unknown, y: unknown) => boolean): FirstDifference {
  const [x, y] = [partsOf(a), partsOf(b)];
  if (x.steps === null || y.steps === null) return { step: null, end: [] };
  for (let i = 0; i < Math.max(x.steps.length, y.steps.length); i++) {
    const [p, q] = [said(x.steps[i], maps), said(y.steps[i], maps)];
    if (p === null || p !== q) return { step: i, end: [] };
  }
  if (!isRecord(x.end) || !isRecord(y.end)) return { step: null, end: sameEnd(x.end, y.end) ? [] : ['end'] };
  const [p, q] = [x.end, y.end];
  return { step: null, end: [...new Set([...Object.keys(p), ...Object.keys(q)])].filter((k) => !(Object.hasOwn(p, k) && Object.hasOwn(q, k) && sameEnd(p[k], q[k]))) };
}

/** `edit → reject:closed` for each kind of step an input holds and what it got: what probes are shared out by. */
export function stepKinds(input: unknown, value: unknown): string[] {
  const steps = (input as Sequence).steps;
  const kinds = new Set((value as SequenceAnswer).steps.map((s, i) => `${steps[i]!.do} → ${s}`));
  return kinds.size > 0 ? [...kinds] : ['no steps'];
}

/** The same history told a little differently: a step left out, done twice, or done before the one it followed. */
export function* otherHistories(input: unknown): Generator<unknown> {
  if (inputProblem(input) !== null) return;
  const { start, steps } = input as Sequence;
  const tried = new Set([canonicalJson(steps)]);
  for (const i of steps.keys()) {
    const ways = [steps.filter((_, j) => j !== i), [...steps.slice(0, i + 1), ...steps.slice(i)]];
    if (i > 0) ways.push([...steps.slice(0, i - 1), steps[i]!, steps[i - 1]!, ...steps.slice(i + 1)]);
    for (const w of ways) {
      const key = canonicalJson(w);
      if (tried.has(key)) continue;
      tried.add(key);
      yield { start, steps: w };
    }
  }
}
