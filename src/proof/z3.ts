import type { Bool, Context, init, Arith, Seq, Expr, Model } from 'z3-solver';
import type { Limits, PathSolver } from './prove.js';
import { GaveUp, Later, Sym, type SolverOp } from './value.js';

type Api = Awaited<ReturnType<typeof init>>;
type Ctx = Context<'lemmata'>;
type N = Arith<'lemmata'>;
type B = Bool<'lemmata'>;
type T = Seq<'lemmata'>;

/** A text as Z3 reads it, one character per UTF-16 unit: a pair of surrogates stays two, as `.length` counts them. */
const escaped = (s: string): string => Array.from({ length: s.length }, (_, i) => `\\u{${s.charCodeAt(i).toString(16)}}`).join('');

/** Only the child process uses this: Z3 keeps Node alive and may never come back from a hard question. */
export function z3Solver(api: Api, limits: Limits): PathSolver {
  const z: Ctx = new api.Context('lemmata');
  const solver = new z.Solver();
  solver.set('rlimit', limits.rlimit);
  let model: Model<'lemmata'> | null = null;
  const zero = z.Int.val(0);
  const range = (from: string, to: string) => z.Range(z.String.val(escaped(from)), z.String.val(escaped(to)));
  const units = z.Star(range('\u0000', '\uffff'));
  const word = z.Union(range('a', 'z'), range('A', 'Z'), range('0', '9'));
  const PATTERNS = { unicode: units, alnum: z.Star(word), ascii: z.Star(range(' ', '~')), email: z.Plus(word).concat(z.Re.toRe(z.String.val(escaped('@')))).concat(z.Plus(word)) };

  // Z3 divides so that the remainder is never negative: for a positive divisor that is the floor.
  const floor = (a: N, b: N): N => z.If(b.gt(zero), a.div(b), a.neg().div(b.neg())) as N;
  const ceil = (a: N, b: N): N => floor(a.neg(), b).neg();
  const abs = (a: N): N => z.If(a.ge(zero), a, a.neg()) as N;
  const ops: Record<SolverOp, (...a: never[]) => Expr<'lemmata'>> = {
    add: (a: N, b: N) => a.add(b),
    sub: (a: N, b: N) => a.sub(b),
    mul: (a: N, b: N) => a.mul(b),
    // The remainder in JavaScript has the sign of the number divided.
    rem: (a: N, b: N) => z.If(a.ge(zero), abs(a).mod(abs(b)), (abs(a).mod(abs(b)) as N).neg()),
    floor, ceil,
    trunc: (a: N, b: N) => z.If(a.ge(zero).eq(b.gt(zero)), floor(a, b), ceil(a, b)),
    lt: (a: N, b: N) => a.lt(b),
    le: (a: N, b: N) => a.le(b),
    eq: (a: Expr<'lemmata'>, b: Expr<'lemmata'>) => a.eq(b),
    not: (a: B) => a.not(),
    and: (...a: B[]) => z.And(...a),
    or: (...a: B[]) => z.Or(...a),
    ite: (c: B, a: N, b: N) => z.If(c, a, b),
    length: (s: T) => s.length(),
    concat: (a: T, b: T) => a.concat(b),
    includes: (s: T, x: T) => s.contains(x),
    startsWith: (s: T, x: T) => x.prefixOf(s),
    endsWith: (s: T, x: T) => x.suffixOf(s),
  };
  const SORTS: Partial<Record<SolverOp, Sym['sort']>> = { add: 'int', sub: 'int', mul: 'int', rem: 'int', floor: 'int', ceil: 'int', trunc: 'int', length: 'int', concat: 'text' };

  const plain = (v: Sym): unknown => {
    const e = model!.eval(v.term as Expr<'lemmata'>, true);
    if (v.sort === 'bool') return e.toString() === 'true';
    if (v.sort === 'int') {
      const text = e.toString().replace(/[() ]/g, '');
      if (!/^-?\d+$/.test(text)) throw new GaveUp();
      return Number(text);
    }
    const length = api.Z3.get_string_length(z.ptr, e.ast);
    return String.fromCharCode(...api.Z3.get_string_contents(z.ptr, e.ast, length));
  };
  const value = (v: unknown): unknown => {
    if (v instanceof Sym) return plain(v);
    if (v instanceof Later) return v.unread();
    if (Array.isArray(v)) return v.map(value);
    return typeof v === 'object' && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(x)])) : v;
  };

  return {
    fresh(sort, name) {
      if (sort === 'int') return new Sym('int', z.Int.const(name));
      if (sort === 'bool') return new Sym('bool', z.Bool.const(name));
      const text = z.String.const(name);
      // Z3 has characters beyond one UTF-16 unit; JavaScript's texts have none.
      solver.add(z.InRe(text as unknown as T, units as never));
      return new Sym('text', text);
    },
    lit: (v) => (typeof v === 'number' ? new Sym('int', z.Int.val(v)) : typeof v === 'boolean' ? new Sym('bool', z.Bool.val(v)) : new Sym('text', z.String.val(escaped(v)))),
    op: (name, ...args) => new Sym(name === 'ite' ? args[1]!.sort : (SORTS[name] ?? 'bool'), ops[name](...(args.map((a) => a.term) as never[]))),
    made: (text, chars) => new Sym('bool', z.InRe(text.term as T, PATTERNS[chars] as never)),
    async possible(cond) {
      const r = await solver.check(...(cond ? [cond.term as B] : []));
      if (r === 'unknown') throw new GaveUp();
      if (r === 'sat') model = solver.model();
      return r === 'sat';
    },
    begin: () => void solver.push(),
    end: () => void solver.pop(),
    assume: (c) => void solver.add(c.term as B),
    value,
  };
}
