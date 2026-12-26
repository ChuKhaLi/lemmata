import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseReference } from '../../src/reference/parse.js';
import { run, type Answer } from '../../src/reference/run.js';
import type { Program } from '../../src/reference/tree.js';

const program = (source: string): Program => {
  const r = parseReference(source);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.program;
};
const HEAD = `type Input = { a: number; b: number; s: string; t: string; list: number[]; role?: string | null };
type Outcome = { outcome: 'accept' } | { outcome: 'reject:x' } | { outcome: 'value'; value: unknown };
`;
const value = (e: string, top = ''): string => `${HEAD}${top}\nexport function reference(input: Input): Outcome { return { outcome: 'value', value: ${e} }; }`;
const base = { a: 7, b: 2, s: 'héllo😀', t: 'b', list: [3, 1, 2] };
const answer = (source: string, input: unknown = base): Answer => run(program(source), input);
const error = (source: string, input: unknown = base): string => {
  const a = answer(source, input);
  return 'error' in a ? a.error : `no error: ${JSON.stringify(a)}`;
};

describe('run', () => {
  it.each([
    [value('Math.floor(input.a / input.b)'), { ...base, b: 0 }, /division by zero/],
    [value('input.a % input.b'), { ...base, b: 0 }, /division by zero/],
    [value('input.a * input.b'), { ...base, a: 2 ** 52 }, /beyond the safe integer range/],
    [value('input.a + input.b'), { ...base, a: 1.5 }, /1\.5 is not an integer/],
    [value('input.list[3]'), base, /index 3 is out of range/],
    [value('input.list === input.list'), base, /an array cannot be compared/],
    [value('input.a < input.b'), { ...base, b: '2' }, /cannot order number and string/],
    [value('input.s.length'), { ...base, s: undefined }, /undefined has no field length/],
    [value('input.a > 1 && input.b > 1'), { ...base, a: null }, /cannot order null and number/],
  ])('case %#: an answer that needs guessing is an error', (source, input, why) => {
    expect(error(source, input)).toMatch(why);
  });

  it('spread copies lists and objects like JavaScript, and nothing else', () => {
    expect(answer(value('[...input.list, 9, ...input.list]'))).toEqual({ outcome: 'value', value: [3, 1, 2, 9, 3, 1, 2] });
    expect(answer(value('{ ...input, a: input.a + 1, extra: true }'))).toEqual({ outcome: 'value', value: { ...base, a: 8, extra: true } });
    const twice = `${HEAD}export function reference(input: Input): Outcome { let o = { n: 1, l: input.list }; const was = o; for (const x of input.list) { o = { ...o, n: o.n + x, l: [...o.l, x] }; } return { outcome: 'value', value: [was, o] }; }`;
    expect(answer(twice)).toEqual({ outcome: 'value', value: [{ n: 1, l: [3, 1, 2] }, { n: 7, l: [3, 1, 2, 3, 1, 2] }] });
    expect(error(value('[...input.list]'), { ...base, list: 'abc' })).toMatch(/a list, got string|string/);
    expect(error(value('[...input.list]'), { ...base, list: null })).toMatch(/null/);
    expect(error(`${HEAD}export function reference(input: Input): Outcome { const x = { ...input }; return { outcome: 'value', value: x }; }`, null)).toMatch(/null/);
    expect(JSON.stringify(answer(value('{ ...input, b: 1 }'), JSON.parse('{"__proto__":{"x":1},"b":2}')))).toBe('{"outcome":"value","value":{"__proto__":{"x":1},"b":1}}');
  });
  it('copying costs steps by size, so a loop that keeps copying ends', () => {
    const src = `${HEAD}export function reference(input: Input): Outcome { let l = input.list; for (const x of input.list) { l = [...l, x]; } return { outcome: 'value', value: l.length }; }`;
    expect(answer(src, { ...base, list: Array.from({ length: 50 }, () => 1) })).toEqual({ outcome: 'value', value: 100 });
    expect(error(src, { ...base, list: Array.from({ length: 1000 }, () => 1) })).toMatch(/steps|too large/);
  });

  it('sees own fields only', () => {
    const src = value('input.role === undefined');
    expect(answer(src, Object.create({ role: 'admin' }))).toEqual({ outcome: 'value', value: true });
    expect(answer(src, JSON.parse('{"__proto__":{"role":"admin"}}'))).toEqual({ outcome: 'value', value: true });
  });

  it('ends on values and loops that explode', () => {
    const grow = (init: string, step: string): string => `${HEAD}export function reference(input: Input): Outcome {
  let x: unknown = 0; let s = 'ab'; let n = 0; ${init}
  for (const i of input.list) for (const j of input.list) for (const k of input.list) { n = i + j + k; ${step} }
  return { outcome: 'value', value: s === 'q' ? n : x };
}`;
    const many = { ...base, list: Array.from({ length: 60 }, (_, i) => i) };
    expect(error(grow('', 's = s + s;'), many)).toMatch(/the text grew too long/);
    expect(error(grow('', 'x = [x, x];'), many)).toMatch(/the value grew too large/);
    expect(error(grow('', 'x = n;'), many)).toMatch(/more than 50000 steps/);
  });

  it('counts nesting over the whole chain of calls', () => {
    const deep = (e: string): string => '!'.repeat(150) + `(${e})`;
    const fns = Array.from({ length: 40 }, (_, i) => `function f${i}(x: boolean): boolean { return ${deep(i === 39 ? 'x' : `f${i + 1}(x)`)}; }`);
    expect(error(value('f0(true)', fns.join('\n')))).toMatch(/nested too deeply/);
  });

  it('counts nested statements and deep values too', () => {
    const fns = Array.from({ length: 45 }, (_, i) => `function f${i}(): number { ${'{'.repeat(180)} return ${i === 44 ? '1' : `f${i + 1}()`}; ${'}'.repeat(180)} }`);
    expect(error(value('f0()', fns.join('\n')))).toMatch(/nested too deeply/);
    const wrap = `${HEAD}export function reference(input: Input): Outcome {
  let x: unknown = 0;
  for (const i of input.list) x = [x];
  return { outcome: 'value', value: x };
}`;
    expect(error(wrap, { ...base, list: Array.from({ length: 9000 }, () => 1) })).toMatch(/the value grew too deep/);
  });

  it('can ask whether an object or list is there', () => {
    expect(answer(value('[input.list === undefined, input.list !== null, undefined === input.role]'))).toEqual({ outcome: 'value', value: [false, true, true] });
  });

  it('does not guess about names every JavaScript object has', () => {
    expect(error(value('input.toString === undefined'))).toMatch(/toString is not a field of the input/);
    expect(answer(`export function reference(input: { constructor?: number }): { outcome: 'value'; value: number } { return { outcome: 'value', value: input.constructor ?? 0 }; }`, { constructor: 4 })).toEqual({ outcome: 'value', value: 4 });
  });

  it('counts the work done on long texts and lists', () => {
    const search = `${HEAD}export function reference(input: Input): Outcome {
  let n = 0;
  for (const i of input.list) for (const j of input.list) { if (input.s.includes(input.t)) n = i + j; }
  return { outcome: 'value', value: n };
}`;
    const heavy = { ...base, s: 'a'.repeat(100_000), t: 'a'.repeat(50_000) + 'b', list: Array.from({ length: 100 }, () => 1) };
    const start = Date.now();
    expect(error(search, heavy)).toMatch(/more than 50000 steps/);
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it('refuses a malformed result', () => {
    const any = (e: string): string => `export function reference(input: { a: number }): { outcome: string; value?: unknown; more?: number } { return ${e}; }`;
    expect(error(any(`{ outcome: 'value' }`))).toMatch(/carries no value/);
    expect(error(any(`{ outcome: 'accept', value: 1 }`))).toMatch(/carries a value/);
    expect(error(any(`{ outcome: 'accept', more: 1 }`))).toMatch(/unknown field more/);
  });

  it('keeps block scopes and shadowed names apart', () => {
    const src = `${HEAD}export function reference(input: Input): Outcome {
  let x = 1; { const x = 5; if (x > 9) return { outcome: 'accept' }; } if (input.a > 0) { x = x + 1; }
  for (const a of input.list) { const y = a; x += y; }
  return { outcome: 'value', value: x };
}`;
    expect(answer(src)).toEqual({ outcome: 'value', value: 8 });
  });
});

/** The same source as real JavaScript: only here, in lemmata's own tests, is it executed. */
const compiled = (source: string): ((input: unknown) => unknown) => {
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function('exports', js)(exports);
  return exports.reference as (input: unknown) => unknown;
};

describe('run gives the answers JavaScript gives', () => {
  const NUMBERS = [0, 1, -1, 2, 3, 7, -7, 10, 36, 37, 100, -100, 2 ** 31, 2 ** 52 + 1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];
  const STRINGS = ['', 'a', 'b', 'ab', 'A', 'é', '😀', 'a😀b', 'admin', '10', '9'];
  const LISTS = [[], [0], [3, 1, 2], [-5, 5], [36, 36, 36]];
  const inputs = NUMBERS.flatMap((a, i) => NUMBERS.flatMap((b, j) => [0, 1].map((k) => ({
    a, b, s: STRINGS[(i + j) % STRINGS.length]!, t: STRINGS[(i * 3 + j + k) % STRINGS.length]!, list: LISTS[(i + j + k) % LISTS.length]!, ...(k === 0 ? {} : { role: [null, 'admin'][j % 2] }),
  }))));

  it.each([
    'input.a + input.b', 'input.a - input.b', 'input.a * input.b', 'input.a % input.b', '-input.a',
    'Math.floor(input.a / input.b)', 'Math.ceil(input.a / input.b)', 'Math.trunc(input.a / input.b)',
    'Math.min(input.a, input.b, 5)', 'Math.max(input.a, input.b)', 'Math.abs(input.a)',
    '[input.a < input.b, input.a <= input.b, input.a > input.b, input.a >= input.b, input.a === input.b, input.a !== input.b]',
    '[input.s < input.t, input.s <= input.t, input.s > input.t, input.s >= input.t, input.s === input.t, input.s + input.t]',
    '[input.s.length, input.s.includes(input.t), input.s.startsWith(input.t), input.s.endsWith(input.t)]',
    '[input.list.length, input.list.includes(3), input.list.length > 1 ? input.list[1] : null]',
    'input.role ?? input.s', '[input.role === undefined, input.role === null]',
    '!(input.a > 0 && input.b > 0 || input.s === input.t)',
    '{ total: total(input.list), chars: chars(input.s), nested: { a: [input.a, [input.b]] } }',
  ])('%s', (e) => {
    const top = `function total(list: number[]): number { let n = 0; for (const x of list) { if (x < 0) { n -= x; } else n += x * 2; } return n; }
function chars(s: string): number { let n = 0; for (const c of s) { if (c !== 'a') n = n + 1; } return n; }`;
    const source = value(e, top);
    const [p, js] = [program(source), compiled(source)];
    let compared = 0;
    for (const input of inputs) {
      const got = run(p, input);
      if ('error' in got) continue; // refusing to answer is always allowed; a different answer never is
      compared++;
      expect(JSON.stringify(got), JSON.stringify(input)).toBe(JSON.stringify(js(input)));
    }
    expect(compared).toBeGreaterThan(inputs.length / 4);
  });

  it('refuses a division JavaScript rounds wrongly', () => {
    const wrong = [];
    for (let i = 0; i < 200; i++) wrong.push([Number.MAX_SAFE_INTEGER - i, 2 + (i % 7)] as const);
    const p = program(value('Math.floor(input.a / input.b)'));
    for (const [a, b] of wrong) {
      const got = run(p, { ...base, a, b });
      const exact = Number(BigInt(a) / BigInt(b));
      if ('error' in got) expect(Math.floor(a / b)).not.toBe(exact);
      else expect(got).toEqual({ outcome: 'value', value: exact });
    }
  });
});
