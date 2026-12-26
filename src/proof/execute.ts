import type { At, Code, CodeExpr, CodeStmt, Param, Pattern } from './tree.js';
import { Later, OPAQUE, Sym, type Path } from './value.js';

/** How a run ends: an outcome, or an error nothing turned into one. */
export type End = { outcome: string; value?: unknown } | { error: string };
export type Side = 'code' | 'reference';

/** Why nothing can be said. side: whose doing it is, so that the reference is never blamed on the code. */
export class Stopped extends Error {
  constructor(why: string, readonly at: At | null, readonly side: Side | 'limit') {
    super(why);
  }
}

/** An error object of the code. raised: JavaScript made it (a field of null), not a `throw`. */
class ErrorValue {
  constructor(readonly cls: string, readonly fields: Map<string, unknown>, readonly raised: boolean) {}
}
class Thrown {
  constructor(readonly error: ErrorValue) {}
}
/** `a?.b` where a is nothing: ends the chain around it. */
class Cut {}

type Env = { vars: Map<string, unknown>; up: Env | null };
type Flow = { returned: unknown } | 'break' | 'continue' | null;

const PLAIN_STEPS = 200_000;
const MAX_DEPTH = 500;
const MAX = Number.MAX_SAFE_INTEGER;
/** Fields an error has without the code setting them. */
const HARD_FIELDS = new Set(['stack', 'cause']);

const nothing = (v: unknown): v is null | undefined => v === null || v === undefined;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Sym) && !(v instanceof ErrorValue);
const kind = (v: unknown): string => {
  if (v instanceof Sym) return { int: 'a number', bool: 'true or false', text: 'a text' }[v.sort];
  if (v === OPAQUE) return 'a text that is not followed';
  if (v instanceof ErrorValue) return 'an error';
  return v === null ? 'null' : v === undefined ? 'undefined' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : typeof v === 'string' ? 'a text' : typeof v === 'number' ? 'a number' : 'true or false';
};
const isText = (v: unknown): boolean => typeof v === 'string' || v === OPAQUE || (v instanceof Sym && v.sort === 'text');

/**
 * Runs code on one input. With a plain input and no path it is an interpreter; with symbolic parts it follows the one
 * path that `path.decide` picks. Where JavaScript would convert types, round, or give something this tree does not
 * hold, it throws Stopped: an answer is never a guess. side 'reference' is stricter, as src/reference/run.ts is.
 */
export async function execute(code: Code, input: unknown, side: Side, path: Path | null): Promise<End> {
  return new Executor(code, side, path).run(input);
}

/** `a.b.c` from a variable or constant: reading it again gives the same and does nothing else. */
const isPlace = (n: CodeExpr): boolean => n.k === 'var' || n.k === 'top' || (n.k === 'get' && !n.optional && isPlace(n.of));
const samePlace = (a: CodeExpr, b: CodeExpr): boolean =>
  (a.k === 'var' && b.k === 'var' && a.name === b.name) || (a.k === 'top' && b.k === 'top' && a.id === b.id) || (a.k === 'get' && b.k === 'get' && a.name === b.name && samePlace(a.of, b.of));
const isNothing = (n: CodeExpr): n is Extract<CodeExpr, { k: 'lit' }> => n.k === 'lit' && nothing(n.value);

/** A value that is only a field of something handed on. instead: what stands in for null, undefined or both. */
type Copy = { field: Extract<CodeExpr, { k: 'get' }>; instead: { of: 'null' | 'undefined' | 'both'; by: null | undefined } | null };

/** Reads `E.f`, `E.f === null ? undefined : E.f` (any way round) and `E.f ?? null`; null for every other expression. */
function copyOf(n: CodeExpr): Copy | null {
  const field = (x: CodeExpr): x is Copy['field'] => x.k === 'get' && isPlace(x);
  if (field(n)) return { field: n, instead: null };
  if (n.k === 'logic') return n.op === '??' && field(n.a) && isNothing(n.b) ? { field: n.a, instead: { of: 'both', by: n.b.value as null | undefined } } : null;
  if (n.k !== 'choose') return null;
  let test = n.test;
  let [yes, no] = [n.a, n.b];
  if (test.k === 'not') [test, yes, no] = [test.a, no, yes];
  if (test.k === 'compare' && test.op === '!==') [yes, no] = [no, yes];
  let asked: CodeExpr;
  let of: 'null' | 'undefined' | 'both';
  if (test.k === 'missing') [asked, of] = [test.a, 'both'];
  else if (test.k === 'compare' && (test.op === '===' || test.op === '!==')) {
    const [x, by] = isNothing(test.a) ? [test.b, test.a] : [test.a, test.b];
    if (!isNothing(by)) return null;
    [asked, of] = [x, by.value === null ? 'null' : 'undefined'];
  } else return null;
  return isNothing(yes) && field(no) && samePlace(asked, no) ? { field: no, instead: { of, by: yes.value as null | undefined } } : null;
}

class Executor {
  private readonly strict: boolean;
  private readonly steps: { left: number };
  private readonly constants = new Map<string, unknown>();
  private depth = 0;

  constructor(private readonly code: Code, private readonly side: Side, private readonly path: Path | null) {
    this.strict = side === 'reference';
    this.steps = path?.steps ?? { left: PLAIN_STEPS };
  }

  async run(input: unknown): Promise<End> {
    const entry = this.code.functions.get(this.code.entry)!;
    try {
      return await this.end(await this.call(entry.id, [input], entry), entry);
    } catch (e) {
      if (e instanceof Thrown) return { error: this.errorText(e.error) };
      throw e;
    }
  }

  private stop(at: At, why: string): never {
    throw new Stopped(why, at, this.side);
  }

  /** JavaScript would throw a TypeError here; a reference has no business doing so. */
  private raise(at: At, why: string): never {
    if (this.strict) this.stop(at, why);
    throw new Thrown(new ErrorValue('TypeError', new Map<string, unknown>([['name', 'TypeError'], ['message', why]]), true));
  }

  private errorText(e: ErrorValue): string {
    const message = e.fields.get('message');
    return `${e.cls.slice(e.cls.indexOf('#') + 1)}${typeof message === 'string' && message !== '' ? `: ${message}` : ''}`;
  }

  private async end(v: unknown, at: At): Promise<End> {
    if (isObject(v)) for (const k of Object.keys(v)) await this.part(v, k);
    if (!isObject(v) || typeof v.outcome !== 'string') return this.stop(at, 'the result is not { outcome: ... } with a fixed outcome');
    const extra = Object.keys(v).find((k) => k !== 'outcome' && k !== 'value');
    if (extra !== undefined) return this.stop(at, `the result has an unknown field ${extra}`);
    if (v.outcome !== 'value') return Object.hasOwn(v, 'value') ? this.stop(at, `outcome ${v.outcome} carries a value`) : { outcome: v.outcome };
    if (this.strict && v.value === undefined) return this.stop(at, 'outcome value carries no value');
    await this.answerable(v.value, at);
    return { outcome: 'value', value: v.value };
  }

  /** The result is compared as a whole, so every part of it is made here. */
  private async answerable(v: unknown, at: At): Promise<void> {
    if (v === OPAQUE || v instanceof ErrorValue) this.stop(at, `the result holds ${kind(v)}`);
    if (typeof v === 'number') this.number(v, at);
    if (Array.isArray(v) || isObject(v)) for (const k of Object.keys(v)) await this.answerable(await this.part(v, k), at);
  }

  private async nested<T>(at: At, work: () => Promise<T>): Promise<T> {
    if (--this.steps.left < 0) throw new Stopped('takes too many steps', at, 'limit');
    if (++this.depth > MAX_DEPTH) throw new Stopped('is nested too deeply', at, 'limit');
    try {
      return await work();
    } finally {
      this.depth--;
    }
  }

  /** Copying costs steps by size, or a loop that keeps copying would not end. */
  private copied(parts: number, at: At): void {
    this.steps.left -= parts;
    if (this.steps.left < 0) throw new Stopped('takes too many steps', at, 'limit');
  }

  // --- values

  /** The one way to read a field or list item: what nobody has read yet is made now, and stays what it is for both sides. */
  private async part(of: object, key: string | number): Promise<unknown> {
    const parts = of as Record<string | number, unknown>;
    const v = parts[key];
    if (v instanceof Later) parts[key] = await v.make();
    return parts[key];
  }

  private sym(v: unknown): Sym {
    return v instanceof Sym ? v : this.path!.solver.lit(v as number | boolean | string);
  }
  private op(...args: Parameters<Path['solver']['op']>): Sym {
    return this.path!.solver.op(...args);
  }

  /** A whole number in the safe range, plain or symbolic. */
  private number(v: unknown, at: At): number | Sym {
    if (v instanceof Sym && v.sort === 'int') return v;
    if (typeof v !== 'number') return this.stop(at, `needs a number but has ${kind(v)}`);
    if (!Number.isInteger(v)) return this.stop(at, `has the fraction ${v}`);
    if (!Number.isSafeInteger(v)) return this.stop(at, `has ${v}, beyond the safe integer range`);
    return v + 0; // -0 and 0 are one number here
  }

  /** A computed number: every value it can take must stay exact. */
  private async within(v: Sym, at: At): Promise<Sym> {
    const { solver } = this.path!;
    if (await solver.possible(solver.op('or', solver.op('lt', solver.lit(MAX), v), solver.op('lt', v, solver.lit(-MAX))))) this.stop(at, 'can leave the safe integer range');
    return v;
  }

  private async notZero(v: number | Sym, at: At): Promise<void> {
    if (v instanceof Sym ? await this.path!.solver.possible(this.op('eq', v, this.sym(0))) : v === 0) this.stop(at, v instanceof Sym ? 'can divide by zero' : 'divides by zero');
  }

  private async truth(v: unknown, at: At): Promise<boolean> {
    if (v === OPAQUE) return this.stop(at, 'decides on a text that is not followed');
    if (v instanceof Sym) {
      if (v.sort === 'bool') return this.path!.decide(v);
      if (this.strict) return this.stop(at, `needs true or false but has ${kind(v)}`);
      return this.path!.decide(this.op('not', this.op('eq', v, this.sym(v.sort === 'int' ? 0 : ''))));
    }
    if (this.strict && typeof v !== 'boolean') return this.stop(at, `needs true or false but has ${kind(v)}`);
    return Boolean(v);
  }

  /** `===`, for values whose identity does not matter. */
  private same(a: unknown, b: unknown, at: At): boolean | Sym {
    if (a === OPAQUE || b === OPAQUE) return this.stop(at, 'compares a text that is not followed');
    if (nothing(a) || nothing(b)) return a === b;
    const big = (v: unknown): boolean => typeof v === 'object' && !(v instanceof Sym);
    if (big(a) || big(b)) return this.strict || (big(a) && big(b)) ? this.stop(at, 'compares objects or lists') : false;
    for (const v of [a, b]) if (typeof v === 'number') this.number(v, at);
    if (!(a instanceof Sym) && !(b instanceof Sym)) return a === b;
    const [x, y] = [this.sym(a), this.sym(b)];
    return x.sort === y.sort ? this.op('eq', x, y) : false;
  }

  /** What a value looks like inside a text. */
  private text(v: unknown, at: At): string | Sym | typeof OPAQUE {
    if (typeof v === 'object' && v !== null && !(v instanceof Sym)) return this.stop(at, `puts ${kind(v)} into a text`);
    if (v instanceof Sym) return v.sort === 'text' ? v : OPAQUE;
    if (v === OPAQUE) return OPAQUE;
    if (typeof v === 'number') this.number(v, at);
    return String(v);
  }

  private join(a: string | Sym | typeof OPAQUE, b: string | Sym | typeof OPAQUE): string | Sym | typeof OPAQUE {
    if (a === OPAQUE || b === OPAQUE) return OPAQUE;
    if (typeof a === 'string' && typeof b === 'string') return a + b;
    return this.op('concat', this.sym(a), this.sym(b));
  }

  /**
   * A field of a new object that only hands on a part of the input nobody has read: it waits as well, so that a link which
   * copies its input field by field costs no more than one that hands it over whole. What holds the part is read now, as
   * JavaScript does; the part itself is data that nothing can change, so reading it later gives the same. Null: read it now.
   */
  private async waiting(n: CodeExpr, env: Env | null): Promise<Later | null> {
    const copy = this.path ? copyOf(n) : null;
    if (!copy) return null;
    const { field, instead } = copy;
    const of = await this.object(field.of, false, field, env);
    if (!isObject(of) || !Object.hasOwn(of, field.name)) return null;
    const part = of[field.name];
    if (!(part instanceof Later)) return null;
    return new Later(async () => {
      const v = await this.part(of, field.name);
      return instead && ((v === null && instead.of !== 'undefined') || (v === undefined && instead.of !== 'null')) ? instead.by : v;
    }, part.unread);
  }

  // --- expressions

  private evaluate(n: CodeExpr, env: Env | null): Promise<unknown> {
    return this.nested(n, () => this.evaluateAt(n, env));
  }

  private async evaluateAt(n: CodeExpr, env: Env | null): Promise<unknown> {
    switch (n.k) {
      case 'lit':
        return n.value;
      case 'var':
        return this.scope(n.name, env, n).vars.get(n.name);
      case 'top': {
        if (!this.constants.has(n.id)) this.constants.set(n.id, await this.evaluate(this.code.constants.get(n.id)!, null));
        return this.constants.get(n.id);
      }
      case 'object': {
        const out: Record<string, unknown> = {};
        if (n.base) {
          const from = await this.evaluate(n.base, env);
          if (!isObject(from)) return this.stop(n, `copies the fields of ${kind(from)}`);
          this.copied(Object.keys(from).length, n);
          for (const k of Object.keys(from)) Object.defineProperty(out, k, { value: await this.part(from, k), enumerable: true, writable: true, configurable: true });
        }
        for (const f of n.fields) Object.defineProperty(out, f.name, { value: (await this.waiting(f.value, env)) ?? (await this.evaluate(f.value, env)), enumerable: true, writable: true, configurable: true });
        return out;
      }
      case 'array': {
        const out: unknown[] = [];
        for (const x of n.items) {
          if (x.k !== 'spread') {
            out.push(await this.evaluate(x, env));
            continue;
          }
          const from = await this.evaluate(x.of, env);
          if (!Array.isArray(from)) return this.stop(x, `copies the items of ${kind(from)}`);
          this.copied(from.length, x);
          for (const i of from.keys()) out.push(await this.part(from, i));
        }
        return out;
      }
      case 'spread':
        return this.stop(n, 'has a spread outside a list');
      case 'chain':
        try {
          return await this.evaluate(n.body, env);
        } catch (e) {
          if (e instanceof Cut) return undefined;
          throw e;
        }
      case 'get':
        return this.get(await this.object(n.of, n.optional, n, env), n.name, n);
      case 'index':
        return this.index(await this.object(n.of, n.optional, n, env), await this.evaluate(n.at, env), n);
      case 'compare':
        return this.compare(n, await this.evaluate(n.a, env), await this.evaluate(n.b, env));
      case 'missing': {
        return nothing(await this.evaluate(n.a, env));
      }
      case 'arith':
        return this.arith(n, await this.evaluate(n.a, env), await this.evaluate(n.b, env));
      case 'logic': {
        const a = await this.evaluate(n.a, env);
        if (n.op === '??') return nothing(a) ? this.evaluate(n.b, env) : a;
        if ((await this.truth(a, n.a)) !== (n.op === '&&')) return a;
        const b = await this.evaluate(n.b, env);
        if (this.strict && typeof b !== 'boolean' && !(b instanceof Sym && b.sort === 'bool')) this.stop(n.b, `needs true or false but has ${kind(b)}`);
        return b;
      }
      case 'not': {
        const a = await this.evaluate(n.a, env);
        return a instanceof Sym && a.sort === 'bool' ? this.op('not', a) : !(await this.truth(a, n.a));
      }
      case 'negate': {
        const a = this.number(await this.evaluate(n.a, env), n);
        return a instanceof Sym ? this.op('sub', this.sym(0), a) : 0 - a;
      }
      case 'choose':
        return this.evaluate((await this.truth(await this.evaluate(n.test, env), n.test)) ? n.a : n.b, env);
      case 'divide': {
        const a = this.number(await this.evaluate(n.a, env), n);
        const b = this.number(await this.evaluate(n.b, env), n);
        await this.notZero(b, n);
        // For safe integers the rounded quotient of doubles is the exact one: a / b that is no integer is further from the
        // next integer than doubles near it are apart.
        return a instanceof Sym || b instanceof Sym ? this.op(n.round, this.sym(a), this.sym(b)) : Math[n.round](a / b) + 0;
      }
      case 'math':
        return this.math(n, env);
      case 'method': {
        const of = await this.evaluate(n.of, env);
        if (nothing(of)) return this.raise(n, `has .${n.name} of ${kind(of)}`);
        return this.method(n, of, await this.evaluate(n.arg, env));
      }
      case 'isInteger': {
        const a = await this.evaluate(n.a, env);
        if (a instanceof Sym) return a.sort === 'int';
        if (typeof a === 'number' && Number.isInteger(a) !== Number.isSafeInteger(a)) this.number(a, n);
        return Number.isInteger(a);
      }
      case 'utc': {
        const args: number[] = [];
        for (const x of n.args) {
          const v = this.number(await this.evaluate(x, env), n);
          args.push(v instanceof Sym ? this.stop(n, 'makes a date from the input') : v);
        }
        return this.number(Date.UTC(...(args as [number, number])), n);
      }
      case 'template': {
        let out: string | Sym | typeof OPAQUE = '';
        for (const p of n.parts) out = this.join(out, typeof p === 'string' ? p : this.text(await this.evaluate(p, env), n));
        return out;
      }
      case 'instanceof': {
        const a = await this.evaluate(n.a, env);
        return a instanceof ErrorValue && this.isA(a.cls, n.cls);
      }
      case 'call': {
        const args: unknown[] = [];
        for (const x of n.args) args.push(await this.evaluate(x, env));
        return this.call(n.fn, args, n);
      }
      case 'new': {
        const args: unknown[] = [];
        for (const x of n.args) args.push(await this.evaluate(x, env));
        return new ErrorValue(n.cls, await this.make(n.cls, args, n), false);
      }
    }
  }

  private scope(name: string, env: Env | null, at: At): Env {
    for (let e = env; e; e = e.up) if (e.vars.has(name)) return e;
    return this.stop(at, `uses ${name} before it has a value`);
  }

  private async object(n: CodeExpr, optional: boolean, at: At, env: Env | null): Promise<unknown> {
    const of = await this.evaluate(n, env);
    if (!nothing(of)) return of;
    if (optional) throw new Cut();
    return this.raise(at, `reads a field of ${kind(of)}`);
  }

  private async get(of: unknown, name: string, at: At): Promise<unknown> {
    if (name === 'length') {
      if (typeof of === 'string' || Array.isArray(of)) return of.length;
      if (of instanceof Sym && of.sort === 'text') return this.op('length', of);
    }
    if (of instanceof ErrorValue) {
      if (of.fields.has(name)) return of.fields.get(name);
      return HARD_FIELDS.has(name) || name in Error.prototype ? this.stop(at, `reads .${name} of an error`) : undefined;
    }
    if (!isObject(of)) return this.stop(at, `reads .${name} of ${kind(of)}`);
    if (Object.hasOwn(of, name)) return this.part(of, name);
    // JavaScript finds the one every object inherits; no case file means that.
    return name in Object.prototype ? this.stop(at, `reads ${name}, which every object has`) : undefined;
  }

  private async index(of: unknown, by: unknown, at: At): Promise<unknown> {
    if (!Array.isArray(of) && typeof of !== 'string') return this.stop(at, `looks up a computed place in ${kind(of)}`);
    const i = this.number(by, at);
    if (i instanceof Sym) {
      for (let k = 0; k < of.length; k++) if (await this.path!.decide(this.op('eq', i, this.sym(k)))) return typeof of === 'string' ? of[k] : this.part(of, k);
    } else if (i >= 0 && i < of.length) return typeof of === 'string' ? of[i] : this.part(of, i);
    return this.strict ? this.stop(at, 'has an index out of range') : undefined;
  }

  private compare(n: Extract<CodeExpr, { k: 'compare' }>, a: unknown, b: unknown): boolean | Sym {
    if (n.op === '===' || n.op === '!==') {
      const same = this.same(a, b, n);
      if (n.op === '===') return same;
      return same instanceof Sym ? this.op('not', same) : !same;
    }
    if (typeof a === 'string' && typeof b === 'string') return n.op === '<' ? a < b : n.op === '<=' ? a <= b : n.op === '>' ? a > b : a >= b;
    const numeric = (v: unknown): boolean => typeof v === 'number' || (v instanceof Sym && v.sort === 'int');
    if (!numeric(a) || !numeric(b)) return this.stop(n, `cannot order ${kind(a)} and ${kind(b)}`);
    const [x, y] = [this.number(a, n), this.number(b, n)];
    if (!(x instanceof Sym) && !(y instanceof Sym)) return n.op === '<' ? x < y : n.op === '<=' ? x <= y : n.op === '>' ? x > y : x >= y;
    const [p, q] = [this.sym(x), this.sym(y)];
    return n.op === '<' ? this.op('lt', p, q) : n.op === '<=' ? this.op('le', p, q) : n.op === '>' ? this.op('lt', q, p) : this.op('le', q, p);
  }

  private async arith(n: Extract<CodeExpr, { k: 'arith' }>, a: unknown, b: unknown): Promise<unknown> {
    if (n.op === '+' && (isText(a) || isText(b))) {
      if (this.strict && !(isText(a) && isText(b))) return this.stop(n, `cannot join ${kind(a)} and ${kind(b)}`);
      return this.join(this.text(a, n), this.text(b, n));
    }
    const [x, y] = [this.number(a, n), this.number(b, n)];
    if (n.op === '%') await this.notZero(y, n);
    if (!(x instanceof Sym) && !(y instanceof Sym)) return this.number(n.op === '+' ? x + y : n.op === '-' ? x - y : n.op === '*' ? x * y : x % y, n);
    const out = this.op(({ '+': 'add', '-': 'sub', '*': 'mul', '%': 'rem' } as const)[n.op], this.sym(x), this.sym(y));
    return n.op === '%' ? out : this.within(out, n);
  }

  private async math(n: Extract<CodeExpr, { k: 'math' }>, env: Env | null): Promise<number | Sym> {
    const args: (number | Sym)[] = [];
    for (const x of n.args) args.push(this.number(await this.evaluate(x, env), n));
    if (args.every((x): x is number => !(x instanceof Sym))) return Math[n.fn](...(args as [number])) + 0;
    if (n.fn === 'abs') {
      const a = this.sym(args[0]);
      return this.op('ite', this.op('lt', a, this.sym(0)), this.op('sub', this.sym(0), a), a);
    }
    return args.map((x) => this.sym(x)).reduce((x, y) => this.op('ite', n.fn === 'min' ? this.op('le', x, y) : this.op('le', y, x), x, y));
  }

  private async method(n: Extract<CodeExpr, { k: 'method' }>, of: unknown, arg: unknown): Promise<boolean | Sym> {
    if (typeof of === 'string' || (of instanceof Sym && of.sort === 'text')) {
      if (typeof arg !== 'string' && !(arg instanceof Sym && arg.sort === 'text')) return this.stop(n, `looks for ${kind(arg)} in a text`);
      return typeof of === 'string' && typeof arg === 'string' ? of[n.name](arg) : this.op(n.name, this.sym(of), this.sym(arg));
    }
    if (n.name !== 'includes' || !Array.isArray(of)) return this.stop(n, `has .${n.name} of ${kind(of)}`);
    const open: Sym[] = [];
    for (const i of of.keys()) {
      const same = this.same(await this.part(of, i), arg, n);
      if (same === true) return true;
      if (same instanceof Sym) open.push(same);
    }
    return open.length === 0 ? false : open.length === 1 ? open[0]! : this.op('or', ...open);
  }

  // --- calls and errors

  private async call(id: string, args: unknown[], at: At): Promise<unknown> {
    const fn = this.code.functions.get(id)!;
    const env = await this.bindAll(fn.params, args, at);
    const flow = await this.block(fn.body, env);
    if (flow !== null && typeof flow === 'object') return flow.returned;
    return this.strict ? this.stop(fn, 'ends without a return') : undefined;
  }

  private async bindAll(params: Param[], args: unknown[], at: At): Promise<Env> {
    const env: Env = { vars: new Map(), up: null };
    for (const [i, p] of params.entries()) {
      let v = args[i];
      if (v === undefined && p.default) v = await this.evaluate(p.default, env);
      await this.bind(p.to, v, env, at);
    }
    return env;
  }

  private async bind(to: Pattern, v: unknown, env: Env, at: At): Promise<void> {
    if (to.k === 'name') {
      env.vars.set(to.name, v);
      return;
    }
    if (nothing(v)) this.raise(at, `takes ${kind(v)} apart`);
    for (const f of to.fields) {
      let x = await this.get(v, f.from, at);
      if (x === undefined && f.default) x = await this.evaluate(f.default, env);
      await this.bind(f.to, x, env, at);
    }
  }

  /** The fields a new error has, built up from the builtin error it comes from. */
  private async make(cls: string, args: unknown[], at: At): Promise<Map<string, unknown>> {
    const c = this.code.classes.get(cls);
    if (!c) return new Map<string, unknown>([['name', cls], ['message', args[0] === undefined ? '' : this.text(args[0], at)]]);
    const env = c.make ? await this.bindAll(c.make.params, args, at) : null;
    const up: unknown[] = c.make ? [] : args;
    for (const x of c.make?.toParent ?? []) up.push(await this.evaluate(x, env));
    const fields = await this.make(c.parent, up, at);
    for (const f of c.own) {
      const v = await this.evaluate(f.value, null);
      // Whether a field declared without a value wipes the parent's depends on how the code is compiled.
      if (v === undefined && fields.has(f.name)) this.stop(c, `declares ${f.name} again without a value`);
      fields.set(f.name, v);
    }
    for (const f of c.make?.set ?? []) fields.set(f.name, await this.evaluate(f.value, env));
    return fields;
  }

  private isA(cls: string, wanted: string): boolean {
    for (let c: string | undefined = cls; c !== undefined; c = this.code.classes.get(c)?.parent ?? (c === 'Error' ? undefined : 'Error')) if (c === wanted) return true;
    return false;
  }

  // --- statements

  private async block(list: CodeStmt[], up: Env): Promise<Flow> {
    const env: Env = { vars: new Map(), up };
    for (const s of list) {
      const flow = await this.nested(s, () => this.statement(s, env));
      if (flow !== null) return flow;
    }
    return null;
  }

  private async statement(s: CodeStmt, env: Env): Promise<Flow> {
    switch (s.k) {
      case 'declare':
        await this.bind(s.to, await this.evaluate(s.value, env), env, s);
        return null;
      case 'assign': {
        const v = await this.evaluate(s.value, env);
        this.scope(s.name, env, s).vars.set(s.name, v);
        return null;
      }
      case 'do':
        await this.evaluate(s.value, env);
        return null;
      case 'return':
        return { returned: await this.evaluate(s.value, env) };
      case 'block':
        return this.block(s.body, env);
      case 'if':
        return this.block((await this.truth(await this.evaluate(s.test, env), s.test)) ? s.then : s.else, env);
      case 'break':
      case 'continue':
        return s.k;
      case 'throw': {
        const v = await this.evaluate(s.value, env);
        throw v instanceof ErrorValue ? new Thrown(v) : new Stopped(`throws ${kind(v)}`, s, this.side);
      }
      case 'each': {
        const of = await this.evaluate(s.of, env);
        // JavaScript walks whole characters here, while `.length` counts UTF-16 units: the two would not fit together.
        if (isText(of)) return this.stop(s, 'has a loop over a text, which cannot be followed');
        if (!Array.isArray(of)) return this.raise(s, `loops over ${kind(of)}`);
        for (const i of of.keys()) {
          const inner: Env = { vars: new Map(), up: env };
          await this.bind(s.to, await this.part(of, i), inner, s);
          const flow = await this.block(s.body, inner);
          if (flow === 'break') break;
          if (flow !== null && flow !== 'continue') return flow;
        }
        return null;
      }
      case 'switch':
        return this.choose(s, env);
      case 'try':
        try {
          return await this.block(s.body, env);
        } catch (e) {
          // An error JavaScript raises itself is a crash, whatever the link would make of it.
          if (!(e instanceof Thrown) || e.error.raised) throw e;
          return this.block(s.handler, { vars: new Map(s.name === null ? [] : [[s.name, e.error]]), up: env });
        }
    }
  }

  private async choose(s: Extract<CodeStmt, { k: 'switch' }>, env: Env): Promise<Flow> {
    const on = await this.evaluate(s.on, env);
    let from = -1;
    for (const [i, c] of s.cases.entries()) {
      if (c.test === null) continue;
      if (await this.truth(this.same(on, await this.evaluate(c.test, env), c.test), c.test)) {
        from = i;
        break;
      }
    }
    if (from < 0) from = s.cases.findIndex((c) => c.test === null);
    if (from < 0) return null;
    for (const c of s.cases.slice(from)) {
      const flow = await this.block(c.body, env);
      if (flow === 'break') return null;
      if (flow !== null) return flow;
    }
    return null;
  }
}

/** Whether two plain ends are the same answer. Values compare as JSON; two errors never count as agreeing. */
export function sameEnd(a: End, b: End): boolean {
  return !('error' in a) && !('error' in b) && a.outcome === b.outcome && sameValue(a.value, b.value);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b; // -0 === 0
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x ?? null, b[i] ?? null)); // in a list JSON writes undefined as null
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => sameValue(own(x, k), own(y, k)));
}
/** A missing field and one that is undefined are the same in JSON. */
export const own = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
