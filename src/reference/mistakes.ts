import type { CompareOp, Expr, Program } from './tree.js';

/** One small mistake planted in a copy of the reference. */
export type Mistake = { line: number; from: string; to: string; program: Program };

/** Boundaries move by one, equality flips: the slips people and models make most. */
const NEAR: Record<CompareOp, CompareOp> = { '<': '<=', '<=': '<', '>': '>=', '>=': '>', '===': '!==', '!==': '===' };

type Change = { node: Expr; from: string; to: string };

/** The other names a site could mix one up with: each reject code in its own right, and one wrong name for all the rest. */
function mixedUp(was: string, names: readonly string[]): string[] {
  // `reject` for `reject:late` is the same answer said more coarsely, not a mistake.
  const others = names.filter((o) => o !== was && o !== 'value' && !was.startsWith(`${o}:`) && !o.startsWith(`${was}:`));
  return was.startsWith('reject') ? others : others.slice(0, 1);
}

/** steps: what a step of a sequence can answer; empty for a set of single calls. */
type Names = { outcomes: readonly string[]; steps: readonly string[] };

function changes(n: Expr, { outcomes, steps }: Names): Change[] {
  const lit = (value: string | number): Expr => ({ k: 'lit', value, line: n.line, src: JSON.stringify(value) });
  switch (n.k) {
    case 'compare':
      return [{ node: { ...n, op: NEAR[n.op] }, from: n.op, to: NEAR[n.op] }];
    case 'logic':
      return [n.a, n.b].map((kept) => ({ node: kept, from: n.src, to: kept.src }));
    case 'not':
      return [{ node: n.a, from: n.src, to: n.a.src }];
    case 'lit':
      if (typeof n.value === 'string' && steps.includes(n.value)) return mixedUp(n.value, steps).map((o) => ({ node: lit(o), from: n.src, to: JSON.stringify(o) }));
      return typeof n.value === 'number' ? [n.value + 1, n.value - 1].filter(Number.isSafeInteger).map((v) => ({ node: lit(v), from: String(n.value), to: String(v) })) : [];
    case 'arith': {
      if (n.op !== '+' && n.op !== '-') return [];
      // Joining text has no minus: that mistake would only ever be an error.
      if (n.op === '+' && [n.a, n.b].some((x) => x.k === 'lit' && typeof x.value === 'string')) return [];
      const op = n.op === '+' ? '-' : '+';
      return [{ node: { ...n, op }, from: n.op, to: op }];
    }
    case 'math':
      return n.fn === 'abs' ? [] : [{ node: { ...n, fn: n.fn === 'min' ? 'max' : 'min' }, from: `Math.${n.fn}`, to: n.fn === 'min' ? 'Math.max' : 'Math.min' }];
    case 'divide': {
      const round = n.round === 'ceil' ? 'floor' : 'ceil';
      return [{ node: { ...n, round }, from: `Math.${n.round}`, to: `Math.${round}` }];
    }
    case 'object': {
      const f = n.fields.find((x) => x.name === 'outcome');
      const was = f?.value.k === 'lit' ? f.value.value : undefined;
      if (f === undefined || typeof was !== 'string') {
        // A change of state that is forgotten: `{ ...order, open: false }` without its `open: false`.
        const { base } = n;
        if (!base) return [];
        return n.fields.map((x) => {
          const kept = n.fields.filter((y) => y !== x);
          const src = `{ ...${base.src}${kept.map((y) => `, ${y.src}`).join('')} }`;
          return { node: { ...n, src, fields: kept }, from: n.src, to: src };
        });
      }
      return mixedUp(was, outcomes).map((o) => {
        const { base: _base, ...rest } = n;
        const node: Expr = { ...rest, src: `{ outcome: '${o}' }`, fields: [{ ...f, value: lit(o) }] };
        return { node, from: n.src, to: node.src };
      });
    }
    default:
      return [];
  }
}

/** `if (x > 0)` already gets its comparison changed; negating the test as well adds a mistake only for other tests. */
const negated = (test: Expr): Change[] =>
  test.k === 'not' || (test.k === 'compare' && (test.op === '===' || test.op === '!=='))
    ? []
    : [{ node: { k: 'not', a: test, line: test.line, src: `!(${test.src})` }, from: test.src, to: `!(${test.src})` }];

const STATEMENTS = new Set(['declare', 'assign', 'if', 'each', 'return', 'block', 'function', 'program', 'field']);

/** Every copy of `node` with one change somewhere in it. Unchanged parts are shared with the original, never edited. */
function* variants(node: unknown, names: Names): Generator<{ node: unknown; at: number; from: string; to: string }> {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      for (const v of variants(node[i], names)) yield { ...v, node: node.map((x, j) => (j === i ? v.node : x)) };
    }
    return;
  }
  if (typeof node !== 'object' || node === null || !('k' in node)) return;
  const n = node as { k: string; line: number } & Record<string, unknown>;
  if (!STATEMENTS.has(n.k)) for (const c of changes(n as unknown as Expr, names)) yield { ...c, at: n.line };
  if (n.k === 'if' || n.k === 'choose') for (const c of negated(n.test as Expr)) yield { ...c, node: { ...n, test: c.node }, at: (n.test as Expr).line };
  for (const [key, child] of Object.entries(n)) {
    if (typeof child !== 'object' || child === null) continue;
    for (const v of variants(child, names)) yield { ...v, node: { ...n, [key]: v.node } };
  }
}

/** The mistakes in source order; the same reference and outcomes always give the same list. */
export function plantMistakes(program: Program, outcomes: readonly string[], steps: readonly string[] = []): Mistake[] {
  return [...variants(program, { outcomes, steps })]
    .map((v) => ({ line: v.at, from: v.from, to: v.to, program: v.node as Program }))
    .sort((a, b) => a.line - b.line);
}

/** Every number and text written in the reference: where its behavior is likely to change. */
export function constantsOf(program: Program): { numbers: number[]; strings: string[] } {
  const numbers = new Set<number>();
  const strings = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== 'object' || node === null) return;
    const n = node as Record<string, unknown>;
    if (n.k === 'lit' && typeof n.value === 'number') numbers.add(n.value);
    if (n.k === 'lit' && typeof n.value === 'string') strings.add(n.value);
    // An outcome's name is not something an input holds.
    if (n.k === 'field' && n.name === 'outcome') return;
    Object.values(n).forEach(walk);
  };
  walk(program);
  return { numbers: [...numbers].sort((a, b) => a - b), strings: [...strings].sort() };
}
