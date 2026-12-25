import type { CaseFile } from '../conformance/schema.js';
import { execute, own, sameEnd, Stopped, type End } from './execute.js';
import { inRange, makeInput, rangeProblem } from './range.js';
import type { Code } from './tree.js';
import { GaveUp, Sym, type Path, type Solver } from './value.js';

/** ms is only a last stop: the others end a proof the same way on every machine. rlimit: Z3's own units, per question. */
export type Limits = { paths: number; steps: number; rlimit: number; ms: number };
export const limitsFor = (effort: number): Limits => ({ paths: 500 * effort, steps: 200_000 * effort, rlimit: 5_000_000 * effort, ms: 180_000 * effort });

export type ProofResult =
  /** outcomes: those some input reaches; samples: one input for each path. */
  | { result: 'proved'; paths: number; outcomes: string[]; samples: unknown[] }
  | { result: 'wrong'; input: unknown; code: End; reference: End }
  | { result: 'unproved'; why: string };

export interface PathSolver extends Solver {
  /** One path: everything assumed between begin and end is forgotten after it. */
  begin(): void;
  end(): void;
  assume(cond: Sym): void;
  /** A value with every symbol replaced as in the last input `possible` found. */
  value(v: unknown): unknown;
}

const why = (e: Stopped): string => {
  if (e.at === null) return e.message;
  return e.side === 'reference' ? `the reference, line ${e.at.line}, ${e.message}` : `${e.at.file}:${e.at.line} ${e.message}`;
};

/**
 * Follows every path of code and reference together. Each round replays the answers the round before it got and goes one
 * branch another way, so what a path is told is always what some input really does.
 */
export async function prove(code: Code, reference: Code, file: CaseFile, solver: PathSolver, limits: Limits): Promise<ProofResult> {
  const bad = rangeProblem(file, code.maxItems);
  if (bad !== null) return { result: 'unproved', why: bad };
  const gens = file.probes!.generators;
  const steps = { left: limits.steps };
  const open: boolean[][] = [[]];
  const outcomes = new Set<string>();
  const samples: unknown[] = [];
  let paths = 0;
  while (open.length > 0) {
    const known = open.pop()!;
    if (paths >= limits.paths) return { result: 'unproved', why: `needs more than ${limits.paths} paths; shorten the lists with \`export const maxItems\` in the link, or raise proof.effort` };
    solver.begin();
    try {
      const found = await follow(known);
      if (found !== null) return found;
    } catch (e) {
      if (e instanceof GaveUp) return { result: 'unproved', why: 'Z3 gave no answer within its limit; simplify the arithmetic, narrow the range or raise proof.effort' };
      if (e instanceof Stopped) return { result: 'unproved', why: why(e) };
      throw e;
    } finally {
      solver.end();
    }
  }
  if (paths === 0) return { result: 'unproved', why: 'the range holds no input' };
  return { result: 'proved', paths, outcomes: file.outcomes.filter((o) => outcomes.has(o)), samples };

  async function follow(known: boolean[]): Promise<ProofResult | null> {
    // Every answer the solver gives on this path, in order: the same questions come again when a later path starts alike.
    const answers = [...known];
    let at = 0;
    // Z3 answers a hard question about texts far sooner once it has found one input that has them.
    let texts = false;
    const answer = async (ask: () => Promise<boolean>): Promise<boolean> => {
      if (at === answers.length) {
        if (texts) await solver.possible();
        texts = false;
        answers.push(await ask());
      }
      return answers[at++]!;
    };
    const path: Path = {
      solver: { fresh: (s, n) => ((texts ||= s === 'text'), solver.fresh(s, n)), lit: (v) => solver.lit(v), op: (n, ...a) => solver.op(n, ...a), made: (t, c) => solver.made(t, c), possible: (c) => answer(() => solver.possible(c)) },
      steps,
      assume: (c) => solver.assume(c),
      decide: async (c) => {
        const no = solver.op('not', c);
        const taken = await answer(async () => {
          const yes = await solver.possible(c);
          if (yes && (await solver.possible(no))) open.push([...answers, false]);
          return yes;
        });
        solver.assume(taken ? c : no);
        return taken;
      },
    };
    const input = makeInput(gens, code.maxItems, path);
    // The code first: where both sides fail alike, what to change is there.
    const a = await execute(code, input, 'code', path);
    const b = await execute(reference, input, 'reference', path);
    if ('error' in b) throw new Stopped(`the reference fails: ${b.error}`, null, 'reference');
    if (!file.outcomes.includes(b.outcome)) return { result: 'unproved', why: `the reference gives ${b.outcome}, which is not in the case set's outcomes` };
    // Asked of the path alone first: it gives the sample, and helps with the question after it as above.
    if (!(await solver.possible())) return null;
    paths++;
    const differ = different(a, b);
    if (differ === true || (differ !== null && (await solver.possible(differ)))) return confirm(solver.value(input));
    // One input for the path, which real JavaScript is asked about later: still the one found above.
    const sample = solver.value(input);
    if (!inRange(gens, code.maxItems, sample)) return mistake(sample, 'it is outside the range');
    outcomes.add(b.outcome);
    samples.push(sample);
    return null;
  }

  /** Whether some input makes the ends differ: always, never (null), or when a condition holds. */
  function different(a: End, b: End): true | Sym | null {
    if ('error' in a || 'error' in b || a.outcome !== b.outcome) return true;
    const open: Sym[] = [];
    const look = (x: unknown, y: unknown): boolean => {
      if (x instanceof Sym || y instanceof Sym) {
        const plain = (v: unknown): boolean => v instanceof Sym || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';
        if (!plain(x) || !plain(y)) return true;
        const [p, q] = [x, y].map((v) => (v instanceof Sym ? v : solver.lit(v as number))) as [Sym, Sym];
        if (p.sort !== q.sort) return true;
        open.push(solver.op('not', solver.op('eq', p, q)));
        return false;
      }
      if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return x !== y;
      if (Array.isArray(x) || Array.isArray(y)) return !Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || x.some((v, i) => look(v ?? null, y[i] ?? null));
      return [...new Set([...Object.keys(x), ...Object.keys(y)])].some((k) => look(own(x as Record<string, unknown>, k), own(y as Record<string, unknown>, k)));
    };
    if (look(a.value, b.value)) return true;
    return open.length === 0 ? null : open.length === 1 ? open[0]! : solver.op('or', ...open);
  }

  /** The difference on one plain input. One that is none is lemmata's own mistake, and proves nothing either way. */
  async function confirm(input: unknown): Promise<ProofResult> {
    if (!inRange(gens, code.maxItems, input)) return mistake(input, 'it is outside the range');
    try {
      const a = await execute(code, input, 'code', null);
      const b = await execute(reference, input, 'reference', null);
      return sameEnd(a, b) ? mistake(input, 'code and reference agree on it') : { result: 'wrong', input, code: a, reference: b };
    } catch (e) {
      if (e instanceof Stopped) return mistake(input, why(e));
      throw e;
    }
  }
}

const mistake = (input: unknown, what: string): ProofResult => ({ result: 'unproved', why: `lemmata's mistake: the solver gave ${JSON.stringify(input)}, but ${what}; please report this` });
