import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { execute, sameEnd, Stopped, type End } from '../../src/proof/execute.js';
import { referenceCode } from '../../src/proof/read.js';
import { parseReference } from '../../src/reference/parse.js';
import { run } from '../../src/reference/run.js';
import { codeOf, LINK, LINK_REL, PASS, readFrom, repo } from './helpers.js';

/** Small, seeded and the same everywhere. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const INTS = [-1000, -7, -3, -2, -1, 0, 1, 2, 3, 5, 7, 10, 360, 1000];
const TEXTS = ['', 'a', 'ab', 'b', 'NEG', 'é😀', 'abab'];
/** a, b: whole numbers; s, t: texts; p: yes or no; n: a number, null or missing; xs: a list; o: nested, null or missing. */
function inputs(count: number): Record<string, unknown>[] {
  const rnd = random(7);
  const pick = <T>(l: T[]): T => l[Math.floor(rnd() * l.length)]!;
  return Array.from({ length: count }, () => ({
    a: pick(INTS), b: pick(INTS), s: pick(TEXTS), t: pick(TEXTS), p: rnd() < 0.5,
    ...(rnd() < 0.3 ? {} : { n: rnd() < 0.3 ? null : pick(INTS) }),
    xs: Array.from({ length: Math.floor(rnd() * 5) }, () => pick(INTS)),
    ...(rnd() < 0.2 ? {} : { o: rnd() < 0.2 ? null : { b: rnd() < 0.3 ? null : { c: pick(INTS) }, xs: [{ q: pick(INTS) }, { q: 1 }] } }),
  }));
}
const INPUTS = inputs(300);
const BIG = 2 ** 53 - 1;
const NEAR = [BIG, BIG - 1, BIG - 2, 2 ** 52, 2 ** 52 + 1, -BIG, 3, 2, 7, 1, -1, -2].flatMap((a, _i, all) => all.map((b) => ({ a, b, s: '', t: '', p: true, xs: [] })));

const E = "class E extends Error { override name = 'E'; constructor(readonly code: string, n?: number) { super('bad ' + n); this.n = n ?? 0; } n: number; }\nclass F extends E {}\n";
const CATCH = `import { f, E, F } from '../../src/f.js';
export function link(input: any): any {
  try { return { outcome: 'value', value: f(input) }; }
  catch (e: any) {
    if (e instanceof F) return { outcome: 'value', value: ['F', e.code, e.message, e.name] };
    if (e instanceof E && e.code === 'X') return { outcome: 'value', value: ['E', e.n, e.message] };
    if (e instanceof RangeError) return { outcome: 'value', value: e.message };
    if (e instanceof Error && e.message === 'plain') return { outcome: 'reject:plain' };
    throw e;
  }
}
`;
const caught = (body: string): [string, string] => [`export ${E.replace('class F', 'export class F')}export function f(input: any): any { ${body} }`, CATCH];
const plain = (body: string, top = ''): [string, string] => [`${top}\nexport function f(input: any): any { ${body} }`, PASS];

/** [what, code of src/f.ts and its link, the fewest inputs lemmata must answer] */
const ROWS: [string, [string, string], number][] = [
  ['comparisons', plain('return [input.a < input.b, input.a <= input.b, input.a > input.b, input.a >= input.b, input.a === input.b, input.s !== input.t, input.a === input.s, input.n === null, input.n !== undefined, input.o === null, input.n === input.a];'), 300],
  ['arithmetic', plain('return [input.a + input.b, input.a - input.b, input.a * input.b, -input.a, input.b === 0 ? 0 : input.a % input.b, -(input.a - input.a)];'), 300],
  ['rounded division', plain('const d = input.b === 0 ? 1 : input.b; return [Math.floor(input.a / d), Math.ceil(input.a / d), Math.trunc(input.a / d)];'), 300],
  ['min, max, abs', plain('return [Math.min(input.a, input.b, 3), Math.max(input.a, input.b), Math.abs(input.a), Math.min(input.a)];'), 300],
  ['truthiness', plain("return [input.a ? 1 : 2, input.s ? 1 : 2, input.o ? 1 : 2, input.n ? 1 : 2, !input.xs, !input.p, !!input.s, input.p && input.a, input.a || 'none', input.n ?? -1, input.n && input.a];"), 300],
  ['?. and a chain cut short', plain('return [input.o?.b === null, input.o?.xs[0].q, input.o?.b?.c, input.o?.xs[5] === undefined, (input.o?.xs)?.length ?? -1];'), 300],
  ['a field of nothing is an error', plain('return input.o.b.c;'), 300],
  ['a text of nothing is an error', plain('return input.n.x.y;'), 60],
  ['== null', plain('return [input.n == null, input.n != null, null == input.o];'), 300],
  ['index and length', plain('return [input.xs[input.a], input.xs[0], input.xs.length, input.s.length, input.o?.["xs"].length];'), 300],
  ['includes and friends', plain('return [input.xs.includes(input.a), input.s.includes(input.t), input.s.startsWith(input.t), input.s.endsWith(input.t), [null, 1].includes(input.n)];'), 200],
  ['joined text', plain('return [input.s + input.t, `${input.s}-${input.a}-${input.p}-${input.n}`, "n" + input.a, input.a + "n"];'), 300],
  ['Number.isInteger', plain('return [Number.isInteger(input.a), Number.isInteger(input.s), Number.isSafeInteger(input.n), Number.isInteger(input.o)];'), 300],
  ['destructuring and defaults', plain('const { a: x, n: y = 5, o } = input; const { b = 2 } = o ?? {}; return [x, y, b, g({ n: input.n }), h(input.a)];', 'function g({ n: m = 9 }: any) { return m; }\nfunction h(x: any, y = x + 1) { return y; }'), 300],
  ['destructuring nothing is an error', plain('const { b } = input.o; return b;'), 300],
  ['loops', plain('let n = 0; let seen = 0; for (const x of input.xs) { if (x < 0) continue; if (x > 100) break; n += x; seen = seen + 1; } for (const { q } of input.o?.xs ?? []) n -= q; return [n, seen];'), 300],
  ['a loop returns', plain('for (const x of input.xs) { for (const y of input.xs) if (x === y) return x; } return null;'), 300],
  ['looping over nothing is an error', plain('let n = 0; for (const x of input.o) n += 1; return n;'), 300],
  ['switch', plain("let n = 0; switch (input.a) { case 1: n += 1; case 2: n += 10; break; default: n += 100; case 3: n += 1000; } return n;"), 300],
  ['switch in a loop', plain('let n = 0; for (const x of input.xs) { switch (x) { case 1: continue; case 2: break; case 3: return -1; } n += 1; } return n;'), 300],
  ['shadowing', plain('const L = input.a; let r = 0; { const L = 2; r = L; } if (input.p) { const input = 7; r += input; } return [L, r, g(1)];', 'const L = 50;\nconst g = (x: number) => x + L;'), 300],
  ['no return', plain('if (input.p) return 1;'), 300],
  ['constants', plain('return [LIMITS[1].at, MS, NAMES.x, input.a >= MS];', "const MS = Date.UTC(2026, 0, 1);\nconst LIMITS = [{ at: 1 }, { at: 1 + 2 }] as const;\nconst NAMES = { x: 'y' };"), 300],
  ['a call for its error', plain('check(input.a); return input.a;', "function check(a: number) { if (a < 0) throw new Error('low'); }"), 300],
  ['error classes', caught("if (input.a < 0) throw new E('X', input.b); if (input.a === 0) throw new E('Y'); if (input.p) throw new F('Z', 3); if (input.s === '') throw new RangeError('far'); if (input.s === 'a') throw new Error('plain'); if (input.s === 'b') throw new Error(); return 1;"), 300],
  ['an error JavaScript raises passes every catch', ["export class E extends Error {}\nexport class F extends E {}\nexport function f(input: any): any { return input.o.b.c; }", CATCH.replace('e instanceof Error && e.message', 'e instanceof E && e.message')], 300],
  ['what is handed to an error can fail', caught("if (input.a > 0) throw new RangeError('bad ' + input.o.b); return 1;"), 200],
];

let real: End[][] = [];
beforeAll(() => {
  const root = repo({ 'package.json': '{"type":"module"}' });
  ROWS.forEach(([, [code, link]], i) => {
    for (const [rel, text] of [['src/f.ts', code], [LINK_REL, link]] as const) {
      const js = path.join(root, String(i), rel.replace(/\.ts$/, '.js'));
      mkdirSync(path.dirname(js), { recursive: true });
      writeFileSync(js, ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
    }
  });
  writeFileSync(path.join(root, 'inputs.json'), JSON.stringify({ rows: ROWS.length, inputs: [...INPUTS, ...NEAR] }));
  writeFileSync(path.join(root, 'main.js'), `import { readFileSync, writeFileSync } from 'node:fs';
const { rows, inputs } = JSON.parse(readFileSync('inputs.json', 'utf8'));
const out = [];
for (let i = 0; i < rows; i++) {
  const { link } = await import('./' + i + '/${LINK_REL.replace(/\.ts$/, '.js')}');
  out.push(inputs.map((x) => { try { return link(structuredClone(x)); } catch (e) { return { error: e.name + ': ' + e.message }; } }));
}
writeFileSync('out.json', JSON.stringify(out));`);
  const r = spawnSync(process.execPath, [path.join(root, 'main.js')], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  real = JSON.parse(ts.sys.readFile(path.join(root, 'out.json'))!) as End[][];
});

describe('execute agrees with JavaScript', () => {
  it.each(ROWS.map(([name, , least], i) => [name, least, i] as const))('%s', async (_name, least, i) => {
    const [code, link] = ROWS[i]![1];
    const read = codeOf(readFrom(repo({ 'src/f.ts': code }), link));
    let answered = 0;
    for (const [j, x] of [...INPUTS, ...NEAR].entries()) {
      let mine: End;
      try {
        mine = await execute(read, structuredClone(x), 'code', null);
      } catch (e) {
        if (!(e instanceof Stopped)) throw e;
        continue;
      }
      if (j < INPUTS.length) answered++;
      const js = real[i]![j]!;
      const same = 'error' in mine ? 'error' in js : sameEnd(mine, js);
      expect(same, `${JSON.stringify(x)}: lemmata ${JSON.stringify(mine)}, JavaScript ${JSON.stringify(js)}`).toBe(true);
    }
    expect(answered).toBeGreaterThanOrEqual(least);
  });
});

describe('ends', () => {
  const REFUND = "export class NegativeAmount extends Error {}\nexport const refund = (m: any, n: any): any => { if (m === null || n < 0) throw new NegativeAmount('bad ' + m.name); return n; };";
  const refund = (input: unknown) => execute(codeOf(readFrom(repo({ 'src/refund.ts': REFUND }), LINK)), input, 'code', null);
  it('an error on the way to an error is that error, and no catch takes it', async () => {
    expect(await refund({ paid: { name: 'x' }, asked: -1 })).toEqual({ outcome: 'reject:negative' });
    expect(await refund({ paid: null, asked: -1 })).toEqual({ error: expect.stringMatching(/TypeError/) });
  });
  it.each(['hasOwnProperty', 'valueOf', 'stack', 'cause', 'toString'])('does not guess .%s of an error', async (name) => {
    const link = LINK.replace('if (e instanceof NegativeAmount)', `if (e instanceof NegativeAmount && (e as any).${name} === undefined)`);
    await expect(execute(codeOf(readFrom(repo({ 'src/refund.ts': REFUND }), link)), { paid: { name: 'x' }, asked: -1 }, 'code', null)).rejects.toThrow(name);
  });
  it('compares as JSON does, and never two errors', () => {
    expect(sameEnd({ outcome: 'value', value: { a: 1, b: undefined } }, { outcome: 'value', value: { a: 1 } })).toBe(true);
    expect(sameEnd({ outcome: 'value', value: -0 }, { outcome: 'value', value: 0 })).toBe(true);
    expect(sameEnd({ outcome: 'value', value: [1, 2] }, { outcome: 'value', value: [2, 1] })).toBe(false);
    expect(sameEnd({ outcome: 'value', value: undefined }, { outcome: 'value', value: null })).toBe(false);
    expect(sameEnd({ outcome: 'value', value: [] }, { outcome: 'value', value: {} })).toBe(false);
    expect(sameEnd({ outcome: 'accept' }, { outcome: 'reject' })).toBe(false);
    expect(sameEnd({ error: 'x' }, { error: 'x' })).toBe(false);
  });
  const stopped = async (body: string, x: unknown): Promise<Stopped> => {
    const e = await execute(codeOf(readFrom(repo({ 'src/f.ts': `export function f(input: any): any { ${body} }` }), PASS)), x, 'code', null).catch((err: unknown) => err);
    if (!(e instanceof Stopped)) throw new Error(`did not stop: ${JSON.stringify(e)}`);
    return e;
  };
  it.each<[string, string, unknown, RegExp]>([
    ['a number leaves the safe range', 'return input.a * 2;', { a: BIG }, /safe integer range/],
    ['a fraction', 'return input.a + 1;', { a: 1.5 }, /fraction/],
    ['division by zero', 'return Math.floor(1 / input.a);', { a: 0 }, /by zero/],
    ['remainder by zero', 'return 1 % input.a;', { a: 0 }, /by zero/],
    ['two objects compared', 'return input.o === input.o;', { o: {} }, /compare/],
    ['a number and a text ordered', 'return input.a < input.s;', { a: 1, s: '2' }, /order/],
    ['arithmetic on null', 'return input.a + 1;', { a: null }, /null/],
    ['a loop over a text', 'let n = 0; for (const c of input.s) n += 1; return n;', { s: 'ab' }, /loop over a text/],
    ['a field every object has', 'return input.toString === undefined;', {}, /toString/],
    ['an object in a text', 'return `${input}`;', {}, /text/],
  ])('stops instead of guessing: %s', async (_name, body, x, why) => {
    const e = await stopped(body, x);
    expect(e.message).toMatch(why);
    expect(e.side).toBe('code');
    expect(e.at).toMatchObject({ file: 'src/f.ts', line: 1 });
  });
  it('ends code that runs too long', async () => {
    const nested = 'let n = 0; for (const a of input.xs) for (const b of input.xs) for (const c of input.xs) n += 1; return n;';
    expect((await stopped(nested, { xs: Array.from({ length: 100 }, () => 1) })).side).toBe('limit');
  });
});

describe('the reference runs as it does today', () => {
  const HEAD = "type Input = { a: number; b: number; s: string; t: string; p: boolean; n?: number | null; xs: number[]; o?: any };\ntype Outcome = { outcome: 'accept' } | { outcome: 'reject:x' } | { outcome: 'value'; value: unknown };\nconst CAP = 7;\nconst L = [1, 2];\nfunction twice(x: number): number { const y = x * 2; return y; }\n";
  it.each([
    "if (input.a < input.b) return { outcome: 'accept' }; else return { outcome: 'reject:x' };",
    "return { outcome: 'value', value: Math.min(input.a, CAP) + twice(input.b) };",
    "let n = 0; for (const x of input.xs) { n += x; } return { outcome: 'value', value: n };",
    "return { outcome: 'value', value: input.b === 0 ? null : Math.floor(input.a / input.b) };",
    "return { outcome: 'value', value: input.a % input.b };",
    "return { outcome: 'value', value: input.xs[input.a] };",
    "return { outcome: 'value', value: [input.s.length, input.s + input.t, input.s.includes(input.t), input.xs.includes(input.a)] };",
    "const CAP = input.a; { const L = 3; if (CAP > L) return { outcome: 'accept' }; } return { outcome: 'value', value: { x: L[1], y: [CAP] } };",
    "if (input.p && !(input.a === 1) || input.n === null) return { outcome: 'accept' }; return { outcome: 'value', value: input.n ?? -1 };",
    "if (input.o.b === null) return { outcome: 'accept' }; return { outcome: 'reject:x' };",
    "return { outcome: 'value', value: input.s < input.t };",
    "return { outcome: 'value', value: Math.ceil(-input.a / 7) - Math.abs(input.b) };",
  ])('%s', async (body) => {
    const parsed = parseReference(`${HEAD}export function reference(input: Input): Outcome { ${body} }`);
    if ('problems' in parsed) throw new Error(parsed.problems.join('\n'));
    const code = referenceCode(parsed.program);
    for (const x of INPUTS) {
      const today = run(parsed.program, x);
      const mine = await execute(code, x, 'reference', null).catch((e: unknown) => {
        if (e instanceof Stopped && e.side === 'reference') return { error: e.message };
        throw e;
      });
      if ('error' in today) expect(mine, JSON.stringify(x)).toHaveProperty('error');
      else expect(sameEnd(mine, today), `${JSON.stringify(x)}: ${JSON.stringify(mine)} / ${JSON.stringify(today)}`).toBe(true);
    }
  });
});
