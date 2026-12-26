import { beforeAll, describe, expect, it } from 'vitest';
import type { Gen } from '../../src/conformance/schema.js';
import type { ProofResult } from '../../src/proof/prove.js';
import { LINK } from './helpers.js';
import { differIn, int, linkTo, proveAll, type Try } from './jobs.js';

const REFUND = (op: string): string => `export class NegativeAmount extends Error {}\nexport function refund(paid: number, asked: number): number { if (asked ${op} 0) throw new NegativeAmount('neg ' + asked); return Math.min(paid, asked); }`;
const refund = (op: string): Try => ({
  code: REFUND(op), link: LINK.replace('src/refund.js', 'src/f.js'), outcomes: ['reject:negative', 'value'],
  reference: "if (input.asked < 0) return { outcome: 'reject:negative' }; return { outcome: 'value', value: Math.min(input.asked, input.paid) };",
  gens: { paid: int(0, 1_000_000), asked: int(-1000, 1_000_000) },
});
const same = (body: string, gens: Try['gens'], reference = body, more: Partial<Try> = {}): Try => ({
  code: `export function f(input: any): any { ${body} }`, reference: reference.replace(/return (?!\{ outcome)([^;]+);/g, "return { outcome: 'value', value: $1 };"), gens, ...more,
});
const CART = (cap: string): Try => ({
  code: 'export function f({ lines }: any): any { let total = 0; for (const { price, qty } of lines) { if (price === null) continue; total += price * qty; } return total; }',
  reference: "let total = 0; for (const l of input.lines) { if (l.price !== null) { total = total + l.qty * l.price; } } return { outcome: 'value', value: total };",
  gens: { lines: { type: 'array', maxItems: 30, items: { type: 'object', fields: { price: { type: 'enum', values: [null, 100, 250] }, qty: int(1, 20) } } } },
  link: linkTo('input', cap),
});
const maybe = (of: Gen): Gen => ({ type: 'nullable', of });
const listOf = (items: Gen, maxItems = 4, minItems = 0): Gen => ({ type: 'array', items, minItems, maxItems });
const KINDS: Gen = { type: 'enum', values: ['a', null, 3, true, { x: 1 }] };
/** Much that nobody reads: following all of it would take millions of paths. */
const AROUND: Record<string, Gen> = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`u${i}`, i % 3 === 0 ? listOf(maybe(int(0, 9)), 30, 1) : i % 3 === 1 ? KINDS : maybe({ type: 'string', chars: 'email', edge: ['no'] })]));
const PART: Gen = { type: 'object', fields: { n: maybe(int(1, 9)), xs: listOf(maybe(int(1, 9)), 2) } };
/** A list or null, and a number: what a link copies by hand into an optional field. */
const OPT: Gen = { type: 'object', fields: { xs: maybe(listOf(maybe(int(0, 9)), 2)), n: int(0, 9) } };
const COPIES = 'p: input.o.xs, q: input.o.xs === null ? undefined : input.o.xs, r: input.o.xs !== null ? input.o.xs : undefined, s: input.o.xs ?? undefined, t: input.o.xs == null ? undefined : input.o.xs, u: null === input.o.xs ? undefined : input.o.xs, v: input.o.xs != null ? input.o.xs : undefined';
const any = (max: number) => ({ type: 'string', chars: 'unicode', maxLength: max }) as const;

const TRIES: Record<string, Try> = {
  right: refund('<'),
  boundary: refund('<='),
  at777: same('return input.paid === 777 ? 1 : 0;', { paid: int(0, 1_000_000_000) }, 'return 0;'),
  overflow: same('return input.price * input.qty;', { price: int(0, Number.MAX_SAFE_INTEGER), qty: int(1, 20) }),
  noInput: { ...CART('export const maxItems = 1;'), gens: { lines: { type: 'array', minItems: 2, maxItems: 3, items: { type: 'boolean' } } } },
  referenceIndex: same('return input.xs[1];', { xs: { type: 'array', items: int(0, 9), maxItems: 2 } }),
  referenceOutcome: same('return 1;', { a: int(0, 1) }, "return { outcome: 'accept' };"),
  bothFail: same('return input.o.x;', { o: { type: 'const', value: null } }),
  crash: same('return input.o.x;', { o: { type: 'enum', values: [null, { x: 1 }] } }, 'if (input.o === null) { return 0; } return input.o.x;'),
  length: same("if (input.s.length > 20) return 'long'; return input.s;", { s: any(40) }, "if (20 < input.s.length) { return 'long'; } return input.s;"),
  lengthWrong: same('return input.s.length >= 20;', { s: any(40) }, 'return input.s.length > 20;'),
  texts: same("return input.s.startsWith('a') && input.s.endsWith('b') || input.s.includes('x-y');", { s: { type: 'string', chars: 'ascii', maxLength: 6 } }),
  textBoth: same("return input.s.startsWith('ab');", { s: { type: 'string', maxLength: 6 } }, "return input.s.includes('ab');"),
  backslash: same("return input.s === '\\\\u{41}' ? 1 : 0;", { s: { type: 'string', chars: 'ascii', maxLength: 8 } }, "if (input.s === 'A') { return 1; } return 0;"),
  joined: same("return input.s + '-' + input.t;", { s: { type: 'string', maxLength: 3 }, t: { type: 'string', maxLength: 3 } }, "return input.t + '-' + input.s;"),
  joinedIf: same("if (input.s + '-' + input.t === input.t + '-' + input.s) return 1; return 0;", { s: { type: 'string', maxLength: 3 }, t: { type: 'string', maxLength: 3 } }, 'return 0;'),
  rounding: same('return [Math.floor(input.a / input.b), Math.ceil(input.a / input.b), Math.trunc(input.a / input.b), input.a % input.b];', { a: int(-20, 20), b: int(-7, -1) },
    'let q = Math.trunc(input.a / input.b); const r = input.a - q * input.b; let lo = q; let hi = q; if (r > 0) { lo = q - 1; } if (r < 0) { hi = q + 1; } return [lo, hi, q, r];'),
  byZero: same('return Math.floor(input.a / input.b);', { a: int(0, 9), b: int(-1, 3) }),
  kinds: same("return input.k === 'a' ? 1 : input.k === 3 ? 2 : input.k === null ? 3 : 4;", { k: { type: 'enum', values: ['a', 'b', null, 3, 7, true] } },
    "if (input.k === null) { return 3; } if (input.k === 'a') { return 1; } if (input.k === 3) { return 2; } return 4;"),
  index: same('return input.xs[input.i] ?? -1;', { xs: { type: 'array', items: int(0, 9), minItems: 3, maxItems: 3 }, i: int(-1, 3) }, 'if (input.i < 0 || input.i > 2) { return -1; } return input.xs[input.i];'),
  shape: same('return { a: input.a, b: undefined };', { a: int(0, 9) }, 'return { a: input.a };'),
  nullOrMissing: same('return { a: input.a, b: null };', { a: int(0, 9) }, 'return { a: input.a };'),
  opaque: same('return `${input.a}`;', { a: int(0, 9) }, "return 'x';"),
  hard: same('return input.x * input.x * input.x + input.y * input.y * input.y === input.z * input.z * input.z ? 1 : 0;', { x: int(1, 100_000), y: int(1, 100_000), z: int(1, 100_000) }, 'return 0;'),
  capped: CART('export const maxItems = 3;'),
  sameNames: same("return input['a.b'] === input.a.b;", { 'a.b': int(0, 9), a: { type: 'object', fields: { b: int(0, 9) } } }, 'return true;'),
  sameItem: same("return input['xs[0]'] === input.xs[0];", { 'xs[0]': int(0, 9), xs: { type: 'array', items: int(0, 9), minItems: 1, maxItems: 1 } }, 'return true;'),
  newTree: same('return input.prev === null ? 0 : input.prev.n ?? 7;', { prev: { type: 'nullable', of: { type: 'object', fields: { n: { type: 'nullable', of: int(1, 9) } } } } },
    'if (input.prev === null) { return 0; } if (input.prev.n === null) { return 7; } return input.prev.n;'),
  nullMissed: same('return input.xs[0] === null ? 1 : 0;', { xs: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'nullable', of: { type: 'boolean' } } } }, 'return 0;'),
  unread: same('return input.a > 5;', { ...AROUND, a: int(0, 9), o: { type: 'object', fields: AROUND } }),
  unreadItems: same('return input.xs.length;', { xs: listOf(PART, 3) }),
  unreadWrong: same('return input.o.a;', { ...AROUND, o: { type: 'object', fields: { ...AROUND, a: int(0, 9) } } }, 'if (input.o.a === 7) { return 8; } return input.o.a;'),
  onlyReference: same('return 0;', { ...AROUND, q: listOf(int(0, 9), 3) }, 'if (input.q.length > 2) { return 1; } return 0;'),
  shared: same('const o = input.o; let sum = o.n ?? 0; for (const x of o.xs) { sum += x ?? 0; } return sum;', { o: PART },
    'let sum = 0; for (const x of input.o.xs) { if (x !== null) { sum = sum + x; } } if (input.o.n !== null) { sum = sum + input.o.n; } return sum;'),
  whole: same('return input;', { o: PART, p: maybe(PART) }),
  wholeWrong: same('return input.o;', { o: PART }, 'return { n: input.o.n, xs: [] };'),
  rebuilt: same('return { o: input.o, first: input.ps[0].xs };', { o: PART, ps: listOf(PART, 1, 1) }, 'const p = input.ps[0]; return { first: p.xs, o: { xs: input.o.xs, n: input.o.n } };'),
  finds: same('return input.xs.includes(3);', { xs: listOf(maybe(int(1, 9)), 3) }, 'for (const x of input.xs) { if (x === 3) { return true; } } return false;'),
  noInputUnread: { ...same('return 1;', { a: int(0, 1), o: maybe({ type: 'object', fields: { lines: listOf({ type: 'boolean' }, 3, 2) } }) }), link: linkTo('input', 'export const maxItems = 1;') },
  emptyOuter: { ...same('return input.xs.length;', { xs: listOf(listOf({ type: 'boolean' }, 3, 2), 0) }), link: linkTo('input', 'export const maxItems = 1;') },
  copies: { ...same('return input.a > 5;', { a: int(0, 9), o: OPT }), link: linkTo(`{ a: input.a, ${COPIES} }`) },
  copiesRead: { gens: { o: OPT }, code: 'export function f(i: any): any { let n = 0; for (const x of [i.p, i.q, i.r, i.s, i.t, i.u, i.v]) { n = n * 3 + (x === null ? 1 : x === undefined ? 2 : 0); } return n; }',
    reference: "if (input.o.xs === null) { return { outcome: 'value', value: 1457 }; } return { outcome: 'value', value: 0 };", link: linkTo(`{ ${COPIES} }`) },
  copyWrong: { ...same('return input.q === undefined ? 0 : input.q.length;', { o: OPT }, 'if (input.o.xs === null) { return 1; } return input.o.xs.length;'), link: linkTo('{ q: input.o.xs === null ? undefined : input.o.xs }') },
  copyOther: { ...same('return input.q === null ? 1 : 2;', { o: OPT }, 'if (input.o.xs === null) { return 1; } return 2;'), link: linkTo('{ q: input.o.xs === undefined ? 7 : input.o.xs }') },
  copyCrash: { ...same('return input.a;', { a: int(0, 9), p: maybe({ type: 'object', fields: { x: int(0, 9) } }) }), link: linkTo('{ a: input.a, x: input.p.x }') },
  copyCrashAsked: { ...same('return input.a;', { a: int(0, 9), p: maybe({ type: 'object', fields: { x: maybe(int(0, 9)) } }) }), link: linkTo('{ a: input.a, x: input.p.x === null ? undefined : input.p.x }') },
  copyWhole: { ...same('return input;', { o: OPT }, 'return { q: input.o.xs, deep: { n: input.o.n } };'), link: linkTo('{ deep: { n: input.o.n }, q: input.o.xs }') },
  copyWholeWrong: { ...same('return input;', { o: OPT }, 'return { q: input.o.xs };'), link: linkTo('{ q: input.o.xs ?? undefined }') },
  copyThenAssign: same('let o = input.o; const c = { xs: o.xs, n: o.n }; o = input.e; return (c.xs ?? []).length * 10 + c.n + o.n * 0;', { o: OPT, e: OPT }, 'let n = 0; if (input.o.xs !== null) { n = input.o.xs.length; } return n * 10 + input.o.n;'),
  copyShared: same('const c = { n: input.o.n, m: input.o.n ?? 0 }; const d = { n: c.n }; return d.n === input.o.n && c.m === d.n;', { o: OPT }, 'return true;'),
  copyMissing: { ...same('return input.x === undefined;', { o: OPT }, 'return true;'), link: linkTo('{ x: input.o.gone }') },
  referenceSpread: { ...same('let n = 0; for (const x of input.xs) { n += x ?? 0; } return { n, first: input.o.n, xs: input.xs, m: 1 };', { xs: listOf(maybe(int(0, 9)), 2), o: PART }),
    reference: "let l: any[] = []; let o = { n: 0, gone: 1 }; for (const x of input.xs) { l = [...l, x]; o = { ...o, n: o.n + (x ?? 0) }; } const p = { ...input.o, m: 1 }; return { outcome: 'value', value: { n: o.n, first: p.n, xs: l, m: p.m } };" },
  referenceSpreadWrong: { ...same('return input.o;', { o: PART }), reference: "return { outcome: 'value', value: { ...input.o, n: 3 } };" },
  gate: same("return input.status === 'live' || (input.status === 'new' && input.admin);", { status: { type: 'enum', values: ['live', 'new', 'off'] }, admin: { type: 'boolean' } },
    "if (input.status === 'new') { return input.admin; } return input.status === 'live';"),
};
const got = new Map<string, ProofResult>();
let again = new Map<string, ProofResult>();
let few = new Map<string, ProofResult>();
beforeAll(async () => {
  const [a, b, c] = await Promise.all([proveAll(TRIES), proveAll({ right: TRIES.right!, boundary: TRIES.boundary!, hard: TRIES.hard! }), proveAll({ long: CART('') }, { limits: { paths: 12, steps: 200_000, rlimit: 5_000_000, ms: 60_000 } })]);
  for (const [k, v] of a) got.set(k, v);
  again = b;
  few = c;
}, 120_000);

describe('proofs', () => {
  it.each(['right', 'length', 'texts', 'rounding', 'kinds', 'index', 'shape', 'capped', 'gate', 'newTree', 'unread', 'unreadItems', 'shared', 'whole', 'rebuilt', 'finds', 'emptyOuter', 'copies', 'copiesRead', 'copyOther', 'copyWhole', 'copyThenAssign', 'copyShared', 'copyMissing', 'referenceSpread'])('%s: proved', (id) => {
    expect(got.get(id)).toMatchObject({ result: 'proved' });
  });
  it('says which outcomes it reached and gives an input for each path', () => {
    const r = got.get('right')!;
    expect(r).toMatchObject({ outcomes: ['reject:negative', 'value'], paths: 2 });
    expect(r.result === 'proved' && r.samples).toHaveLength(2);
  });
  it.each<[string, (x: any) => boolean]>([
    ['boundary', (x) => x.asked === 0],
    ['at777', (x) => x.paid === 777],
    ['crash', (x) => x.o === null],
    ['lengthWrong', (x) => x.s.length === 20],
    ['textBoth', (x) => x.s.includes('ab') && !x.s.startsWith('ab')],
    ['backslash', (x) => x.s === 'A' || x.s === '\\u{41}'],
    ['joined', (x) => x.s !== x.t],
    ['joinedIf', (x) => x.s === x.t],
    ['nullOrMissing', () => true],
    ['unreadWrong', (x) => x.o.a === 7],
    ['onlyReference', (x) => x.q.length === 3],
    ['wholeWrong', (x) => x.o.xs.length > 0],
    ['referenceSpreadWrong', (x) => x.o.n !== 3],
    ['copyWrong', (x) => x.o.xs === null],
    ['copyCrash', (x) => x.p === null],
    ['copyCrashAsked', (x) => x.p === null],
    ['copyWholeWrong', (x) => x.o.xs === null],
    ['nullMissed', (x) => x.xs[0] === null],
    ['sameNames', (x) => x['a.b'] !== x.a.b],
    ['sameItem', (x) => x['xs[0]'] !== x.xs[0]],
  ])('%s: a difference, with the input that shows it', (id, shows) => {
    const r = got.get(id)!;
    if (r.result !== 'wrong') throw new Error(JSON.stringify(r));
    expect(shows(r.input), JSON.stringify(r)).toBe(true);
  });
  it.each<[string, RegExp]>([
    ['overflow', /^src\/f\.ts:1 can leave the safe integer range/],
    ['noInput', /holds no input/],
    ['noInputUnread', /holds no input: o\.lines has at least 2 items and maxItems is 1/],
    ['referenceIndex', /^the reference, line \d+, has an index out of range/],
    ['referenceOutcome', /^the reference .*accept.*outcomes/],
    ['bothFail', /^the reference/],
    ['byZero', /can divide by zero/],
    ['opaque', /not followed/],
    ['hard', /safe integer|gave no answer/],
  ])('%s: not proved', (id, why) => {
    const r = got.get(id)!;
    expect(r).toMatchObject({ result: 'unproved', why: expect.stringMatching(why) });
  });
  it('what nobody reads makes no paths', () => {
    expect(got.get('unread')).toMatchObject({ result: 'proved', paths: 1 });
    expect(got.get('unreadItems')).toMatchObject({ result: 'proved', paths: 4 });
    expect(got.get('copies')).toMatchObject({ result: 'proved', paths: 1 });
    expect(got.get('copyWhole')).toMatchObject({ result: 'proved', paths: 8 });
  });
  it('stops at its number of paths, and says what to do', () => {
    expect(few.get('long')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/more than 12 paths.*maxItems/) });
  });
  it('gives the same result every time', () => {
    for (const [id, r] of again) expect(r, id).toEqual(got.get(id));
  });
  it('every difference is real in plain Node', () => {
    const wrong = [...got].flatMap(([id, r]) => (r.result === 'wrong' ? [[id, r.input] as const] : []));
    const real = differIn(Object.fromEntries(wrong.map(([id, input]) => [id, { ...TRIES[id]!, inputs: `[${JSON.stringify(input)}]` }])));
    for (const [id] of wrong) expect(real[id], id).toHaveLength(1);
  });
});
