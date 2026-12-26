import { ENTRY, type Expr, type Fn, type Program, type Stmt } from './tree.js';

/** What a harness line says without its case id. */
export type Answer = { outcome: string; value?: unknown } | { error: string };

/** The rule's meaning does not cover this input, or lemmata will not guess what it is. */
class RunError extends Error {}

const MAX_STEPS = 50_000;
const MAX_STRING = 100_000;
/** Of the whole call chain: each function's own nesting is limited when parsing, but calls add up. */
const MAX_DEPTH = 600;
/** Characters looked at per step, so work on long texts counts for what it is. */
const CHARS_PER_STEP = 50;
/** Nodes in one built value: `a = [a, a]` in a loop is small in memory but endless to write out. */
const MAX_NODES = 10_000;
const MAX_VALUE_DEPTH = 100;

type Scope = { vars: Map<string, unknown>; parent: Scope | null };
const RETURNED = Symbol('returned');
type Flow = { [RETURNED]: unknown } | null;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const kind = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : typeof v);

/**
 * Runs the reference on one input. Never throws and always ends. A result JavaScript would only give by rounding or by
 * converting types is an error, so the answer does not depend on how another language counts.
 * spent: the steps taken are added to it, for a caller that runs many inputs within a limit.
 */
export function run(program: Program, input: unknown, spent?: { steps: number }): Answer {
  let steps = 0;
  const functions = new Map(program.functions.map((f) => [f.name, f]));
  const sizes = new WeakMap<object, { nodes: number; depth: number }>();
  const fail = (n: { line: number; src: string }, why: string): never => {
    throw new RunError(`line ${n.line}: ${why}: ${n.src}`);
  };
  const tick = (n: { line: number; src: string }, cost = 1): void => {
    steps += cost;
    if (steps > MAX_STEPS) fail(n, `more than ${MAX_STEPS} steps`);
  };
  const reading = (chars: number): number => Math.ceil(chars / CHARS_PER_STEP);
  let depth = 0;
  const nested = <T>(n: { line: number; src: string }, work: () => T): T => {
    if (++depth > MAX_DEPTH) fail(n, 'nested too deeply');
    const out = work();
    depth--; // a failure ends the whole run, so it need not be undone then
    return out;
  };
  const lookup = (scope: Scope, name: string): Scope | null => {
    for (let s: Scope | null = scope; s; s = s.parent) if (s.vars.has(name)) return s;
    return null;
  };

  const number = (n: Expr, v: unknown): number => {
    if (typeof v !== 'number') return fail(n, `expected an integer, got ${kind(v)}`);
    if (!Number.isInteger(v)) return fail(n, `${v} is not an integer`);
    if (!Number.isSafeInteger(v)) return fail(n, `${v} is beyond the safe integer range`);
    return v + 0; // -0 and 0 are one number here
  };
  const bool = (n: Expr, v: unknown): boolean => (typeof v === 'boolean' ? v : fail(n, `expected true or false, got ${kind(v)}`));
  /** A value a comparison can look at: never an object, whose identity means nothing in a case file. */
  const plain = (n: Expr, v: unknown): unknown => {
    if (typeof v === 'object' && v !== null) return fail(n, `${kind(v)} cannot be compared`);
    return typeof v === 'number' ? number(n, v) : v;
  };
  const built = <T extends object>(n: Expr, v: T, parts: unknown[]): T => {
    const size = { nodes: 1, depth: 1 };
    for (const p of parts) {
      const of = typeof p === 'object' && p !== null ? sizes.get(p) : undefined;
      size.nodes += of?.nodes ?? 1;
      size.depth = Math.max(size.depth, 1 + (of?.depth ?? 0));
    }
    if (size.nodes > MAX_NODES) fail(n, 'the value grew too large');
    if (size.depth > MAX_VALUE_DEPTH) fail(n, 'the value grew too deep');
    sizes.set(v, size);
    return v;
  };

  const divide = (n: Extract<Expr, { k: 'divide' }>, a: number, b: number): number => {
    if (b === 0) return fail(n, 'division by zero');
    const [x, y] = [BigInt(a), BigInt(b)];
    const q = x / y; // rounds toward zero
    const inexact = x % y !== 0n;
    const negative = x < 0n !== y < 0n;
    const exact = Number(n.round === 'floor' && inexact && negative ? q - 1n : n.round === 'ceil' && inexact && !negative ? q + 1n : q);
    // Near 2^53 the quotient itself rounds, and plain JavaScript gives a neighbour of the true answer.
    return Math[n.round](a / b) === exact ? number(n, exact) : fail(n, 'JavaScript rounds this division wrongly');
  };

  const arith = (n: Extract<Expr, { k: 'arith' }>, a: unknown, b: unknown): unknown => {
    if (n.op === '+' && typeof a === 'string' && typeof b === 'string') {
      tick(n, reading(a.length + b.length));
      return a.length + b.length > MAX_STRING ? fail(n, 'the text grew too long') : a + b;
    }
    const [x, y] = [number(n.a, a), number(n.b, b)];
    if (n.op === '%' && y === 0) return fail(n, 'division by zero');
    return number(n, n.op === '+' ? x + y : n.op === '-' ? x - y : n.op === '*' ? x * y : x % y);
  };

  const compare = (n: Extract<Expr, { k: 'compare' }>, left: unknown, right: unknown): boolean => {
    // Whether something is there can be asked of anything.
    if ((n.op === '===' || n.op === '!==') && [left, right].some((v) => v === null || v === undefined)) return (left === right) === (n.op === '===');
    const [a, b] = [plain(n.a, left), plain(n.b, right)];
    if (typeof a === 'string' && typeof b === 'string') tick(n, reading(Math.min(a.length, b.length)));
    if (n.op === '===') return a === b;
    if (n.op === '!==') return a !== b;
    if (!((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string'))) return fail(n, `cannot order ${kind(a)} and ${kind(b)}`);
    return n.op === '<' ? a < b : n.op === '<=' ? a <= b : n.op === '>' ? a > b : a >= b;
  };

  const evaluate = (n: Expr, scope: Scope): unknown => nested(n, () => evaluateAt(n, scope));
  const evaluateAt = (n: Expr, scope: Scope): unknown => {
    tick(n);
    switch (n.k) {
      case 'lit':
        return n.value;
      case 'var': {
        const s = lookup(scope, n.name);
        return s ? s.vars.get(n.name) : fail(n, 'used before it has a value');
      }
      case 'object': {
        const out: Record<string, unknown> = {};
        if (n.base) {
          const from = evaluate(n.base, scope);
          if (!isObject(from)) return fail(n, `expected an object to copy, got ${kind(from)}`);
          tick(n, Object.keys(from).length);
          for (const k of Object.keys(from)) Object.defineProperty(out, k, { value: from[k], enumerable: true, writable: true, configurable: true });
        }
        for (const f of n.fields) Object.defineProperty(out, f.name, { value: evaluate(f.value, scope), enumerable: true, writable: true, configurable: true });
        return built(n, out, Object.values(out));
      }
      case 'array': {
        const items: unknown[] = [];
        for (const x of n.items) {
          if (x.k !== 'spread') {
            items.push(evaluate(x, scope));
            continue;
          }
          const from = evaluate(x.of, scope);
          if (!Array.isArray(from)) return fail(x, `expected a list to copy, got ${kind(from)}`);
          tick(x, from.length);
          for (const v of from) items.push(v);
        }
        return built(n, items, items);
      }
      case 'spread':
        return fail(n, 'a spread stands only in a list');
      case 'get': {
        const of = evaluate(n.of, scope);
        if (n.name === 'length' && (typeof of === 'string' || Array.isArray(of))) return of.length;
        if (!isObject(of)) return fail(n, `${kind(of)} has no field ${n.name}`);
        if (Object.hasOwn(of, n.name)) return of[n.name];
        // JavaScript would find the one every object inherits; no case file means that.
        return n.name in Object.prototype ? fail(n, `${n.name} is not a field of the input`) : undefined;
      }
      case 'index': {
        const of = evaluate(n.of, scope);
        if (!Array.isArray(of) && typeof of !== 'string') return fail(n, `${kind(of)} cannot be indexed`);
        const i = number(n.at, evaluate(n.at, scope));
        return i >= 0 && i < of.length ? of[i] : fail(n, `index ${i} is out of range`);
      }
      case 'compare':
        return compare(n, evaluate(n.a, scope), evaluate(n.b, scope));
      case 'arith':
        return arith(n, evaluate(n.a, scope), evaluate(n.b, scope));
      case 'logic': {
        const a = evaluate(n.a, scope);
        if (n.op === '??') return a ?? evaluate(n.b, scope);
        return bool(n.a, a) === (n.op === '&&') ? bool(n.b, evaluate(n.b, scope)) : a;
      }
      case 'not':
        return !bool(n.a, evaluate(n.a, scope));
      case 'negate':
        return number(n, 0 - number(n.a, evaluate(n.a, scope)));
      case 'choose':
        return evaluate(bool(n.test, evaluate(n.test, scope)) ? n.a : n.b, scope);
      case 'divide':
        return divide(n, number(n.a, evaluate(n.a, scope)), number(n.b, evaluate(n.b, scope)));
      case 'math': {
        const args = n.args.map((x) => number(x, evaluate(x, scope)));
        return Math[n.fn](...(args as [number]));
      }
      case 'method': {
        const of = evaluate(n.of, scope);
        const arg = plain(n.arg, evaluate(n.arg, scope));
        if (typeof of === 'string') {
          if (typeof arg !== 'string') return fail(n, `expected text, got ${kind(arg)}`);
          // A search may compare the needle at every place.
          tick(n, n.name === 'includes' ? reading(of.length) * Math.max(1, reading(arg.length)) : reading(arg.length));
          return of[n.name](arg);
        }
        if (n.name !== 'includes' || !Array.isArray(of)) return fail(n, `${kind(of)} has no ${n.name}`);
        tick(n, of.length * (typeof arg === 'string' ? Math.max(1, reading(arg.length)) : 1));
        return of.some((x) => plain(n.of, x) === arg);
      }
      case 'call': {
        const fn = functions.get(n.fn);
        // A local name would hide the function; the type check refuses calling it.
        if (!fn) return fail(n, 'no such function');
        return invoke(fn, n.args.map((x) => evaluate(x, scope)));
      }
    }
  };

  const execute = (list: Stmt[], scope: Scope): Flow => (list.length === 0 ? null : nested(list[0]!, () => executeAll(list, scope)));
  const executeAll = (list: Stmt[], scope: Scope): Flow => {
    for (const s of list) {
      tick(s);
      switch (s.k) {
        case 'declare':
          scope.vars.set(s.name, evaluate(s.value, scope));
          break;
        case 'assign': {
          const value = evaluate(s.value, scope);
          const owner = lookup(scope, s.name);
          if (!owner) return fail(s, 'used before it has a value');
          owner.vars.set(s.name, value);
          break;
        }
        case 'return':
          return { [RETURNED]: evaluate(s.value, scope) };
        case 'block': {
          const flow = execute(s.body, { vars: new Map(), parent: scope });
          if (flow) return flow;
          break;
        }
        case 'if': {
          const flow = execute(bool(s.test, evaluate(s.test, scope)) ? s.then : s.else, { vars: new Map(), parent: scope });
          if (flow) return flow;
          break;
        }
        case 'each': {
          const of = evaluate(s.of, scope);
          if (!Array.isArray(of) && typeof of !== 'string') return fail(s, `cannot loop over ${kind(of)}`);
          for (const x of of) {
            tick(s);
            const flow = execute(s.body, { vars: new Map([[s.name, x]]), parent: scope });
            if (flow) return flow;
          }
        }
      }
    }
    return null;
  };

  const globals: Scope = { vars: new Map(), parent: null };
  const invoke = (fn: Fn, args: unknown[]): unknown => {
    const flow = execute(fn.body, { vars: new Map(fn.params.map((p, i) => [p, args[i]])), parent: globals });
    return flow ? flow[RETURNED] : fail(fn, 'ended without a return');
  };

  try {
    execute(program.constants, globals);
    return answerOf(invoke(functions.get(ENTRY)!, [input]));
  } catch (e) {
    if (e instanceof RunError) return { error: e.message };
    // The limits above should stop it first; a caller already deep in the stack has less room.
    if (e instanceof RangeError) return { error: 'nested too deeply' };
    throw e;
  } finally {
    if (spent) spent.steps += steps;
  }
}

function answerOf(v: unknown): Answer {
  if (!isObject(v) || typeof v.outcome !== 'string') return { error: 'the result is not { outcome: ... }' };
  const extra = Object.keys(v).filter((k) => k !== 'outcome' && k !== 'value');
  if (extra.length > 0) return { error: `the result has an unknown field ${extra.join(', ')}` };
  if (v.outcome !== 'value') return 'value' in v ? { error: `outcome ${v.outcome} carries a value` } : { outcome: v.outcome };
  return v.value === undefined ? { error: 'outcome value carries no value' } : { outcome: 'value', value: v.value };
}
