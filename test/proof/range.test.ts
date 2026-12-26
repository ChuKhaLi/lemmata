import { describe, expect, it } from 'vitest';
import { probeStream } from '../../src/conformance/probes.js';
import type { CaseFile, Gen } from '../../src/conformance/schema.js';
import { uncoveredNulls } from '../../src/proof/verify.js';
import { inRange, rangeLines, rangeProblem } from '../../src/proof/range.js';

const GENS: Record<string, Gen> = {
  int: { type: 'integer', min: -5, max: 1_000_000, edge: [-9] },
  text: { type: 'string', minLength: 1, maxLength: 4, edge: ['', 'héé'] },
  ascii: { type: 'string', chars: 'ascii' },
  any: { type: 'string', chars: 'unicode', maxLength: 3 },
  mail: { type: 'string', chars: 'email', maxLength: 8 },
  flag: { type: 'boolean' },
  kind: { type: 'enum', values: ['a', null, 3] },
  fixed: { type: 'const', value: { x: [1] } },
  list: { type: 'array', items: { type: 'object', fields: { price: { type: 'integer', min: 0, max: 9 } } }, minItems: 1, maxItems: 30 },
  short: { type: 'array', items: { type: 'boolean' } },
  note: { type: 'nullable', of: { type: 'string', maxLength: 2 } },
  prev: { type: 'nullable', of: { type: 'object', fields: { n: { type: 'nullable', of: { type: 'integer', min: 1, max: 2 } } } } },
  gaps: { type: 'nullable', of: { type: 'array', maxItems: 2, items: { type: 'nullable', of: { type: 'enum', values: ['x', 'y'] } } } },
};
const file = (generators: Record<string, Gen> | null): CaseFile => ({ protocol: 1, rule: 'R-x-001', outcomes: ['accept'], examples: [], ...(generators ? { probes: { seed: 1, count: 1, generators } } : {}) });

describe('inRange', () => {
  it('holds for everything the probes draw', () => {
    let n = 0;
    for (const { input } of probeStream({ seed: 3, generators: GENS })) {
      expect(inRange(GENS, null, input), JSON.stringify(input)).toBe(true);
      if (++n === 500) break;
    }
  });
  const [{ input: base }] = [...take(probeStream({ seed: 3, generators: GENS }), 1)] as [{ input: Record<string, unknown> }];
  it.each<[string, unknown]>([
    ['int', -6], ['int', 1_000_001], ['int', 1.5], ['int', '1'], ['int', null],
    ['text', 'abcde'], ['text', 'é'], ['ascii', 'é'], ['ascii', 'a'.repeat(17)], ['any', 'abcd'], ['mail', 'ab'], ['mail', 'ab@'], ['mail', 'a@b@c'],
    ['flag', 0], ['kind', 'b'], ['kind', undefined], ['fixed', { x: [2] }], ['list', []], ['list', [{ price: 10 }]], ['list', [{ price: 1, more: 1 }]], ['short', [1]],
    ['short', [true, true, true, true, true]], ['note', 'abc'], ['note', undefined], ['prev', {}], ['prev', { n: 3 }], ['gaps', ['z']], ['gaps', [null, null, null]],
  ])('%s: not %j', (name, v) => {
    expect(inRange(GENS, null, { ...base, [name]: v })).toBe(false);
  });
  it('takes no missing or extra field, and the edges beside the bounds', () => {
    const { flag: _flag, ...rest } = base;
    expect(inRange(GENS, null, rest)).toBe(false);
    expect(inRange(GENS, null, { ...base, more: 1 })).toBe(false);
    expect(inRange(GENS, null, { ...base, int: -9, text: 'héé' })).toBe(true);
  });
  it('is cut by maxItems', () => {
    expect(inRange(GENS, 2, { ...base, list: [{ price: 1 }, { price: 1 }], short: [] })).toBe(true);
    expect(inRange(GENS, 2, { ...base, list: [{ price: 1 }, { price: 1 }, { price: 1 }], short: [] })).toBe(false);
  });
});

function* take<T>(from: Iterable<T>, n: number): Generator<T> {
  for (const x of from) {
    if (n-- <= 0) return;
    yield x;
  }
}

it('rangeLines says what is covered', () => {
  expect(rangeLines(GENS, 3)).toEqual([
    'int: whole numbers -5 to 1,000,000, or -9',
    'text: texts of 1 to 4 letters and digits, or "", "héé"',
    'ascii: texts of 0 to 16 ASCII characters',
    'any: texts of 0 to 3 characters of any kind',
    'mail: texts of 3 to 8 letters and digits around one @',
    'flag: true or false',
    'kind: "a", null, 3',
    'fixed: always {"x":[1]}',
    'list: lists of 1 to 3 (the probes go to 30)',
    'list[].price: whole numbers 0 to 9',
    'short: lists up to 3 (the probes go to 4)',
    'short[]: true or false',
    'note: texts of 0 to 2 letters and digits, or null',
    'prev: null, or an object',
    'prev.n: whole numbers 1 to 2, or null',
    'gaps: lists up to 2, or null',
    'gaps[]: "x", "y", or null',
  ]);
  expect(rangeLines({ s: { type: 'array', items: { type: 'boolean' } } }, null)[0]).toBe('s: lists up to 4');
});

it.each<[string, Record<string, Gen> | null, RegExp]>([
  ['no generators', null, /no probe generators/],
  ['fractions', { a: { type: 'number', min: 0, max: 1 } }, /a .*fractions/],
  ['nested fractions', { a: { type: 'array', items: { type: 'object', fields: { b: { type: 'number', min: 0, max: 1 } } } } }, /a\[\]\.b .*fractions/],
  ['a fraction in an enum', { a: { type: 'enum', values: [1, 1.5] } }, /a .*fractions/],
  ['a fraction in a const', { a: { type: 'const', value: { x: 0.5 } } }, /a .*fractions/],
  ['a nullable fraction', { a: { type: 'nullable', of: { type: 'number', min: 0, max: 1 } } }, /a .*fractions/],
  ['one of several', { a: { type: 'array', items: { type: 'oneOf', of: [{ type: 'boolean' }] } } }, /a\[\] is one of several kinds \(oneOf\), which cannot be proved yet/],
  ['numbers beyond exact ones', { a: { type: 'integer', min: 0, max: 2 ** 60 } }, /a .*safe integer/],
])('rangeProblem: %s', (_name, gens, why) => {
  expect(rangeProblem(file(gens))).toMatch(why);
});
it('oneOf: in range when some member makes it; said in words; nulls no member has', () => {
  const g: Record<string, Gen> = { v: { type: 'oneOf', of: [{ type: 'object', fields: { a: { type: 'nullable', of: { type: 'boolean' } } } }, { type: 'object', fields: { b: { type: 'integer', min: 0, max: 1 } } }] } };
  for (const v of [{ a: null }, { b: 1 }]) expect(inRange(g, null, { v })).toBe(true);
  for (const v of [{ a: 1 }, { a: true, b: 1 }, null]) expect(inRange(g, null, { v })).toBe(false);
  expect(rangeLines(g, null)).toEqual(['v: one of several kinds, which are not covered']);
  const nulls = (v: unknown): string[] => uncoveredNulls({ ...file(g), examples: [{ id: 'e', input: { v }, expect: 'accept' }] });
  expect([nulls({ a: null }), nulls({ b: null }), nulls(null)]).toEqual([[], ['v.b'], ['v']]);
});
it('uncoveredNulls: where an example holds null and the range does not', () => {
  const at = (...inputs: unknown[]): string[] => uncoveredNulls({ ...file(GENS), examples: inputs.map((input, i) => ({ id: `e${i}`, input, expect: 'accept' })) });
  expect(at({ int: null, kind: null, note: null, prev: null, gaps: [null], fixed: { x: [null] } }, { flag: null, list: [{ price: 1 }, { price: null }], more: null }, { list: [{ price: null }], prev: { n: null } }, null)).toEqual(['int', 'fixed.x[]', 'flag', 'list[].price']);
  expect(at({ list: [null] }, { list: null })).toEqual(['list[]', 'list']);
  const picks: Gen = { type: 'enum', values: [{ y: 1, z: null }, 'a'] };
  expect(uncoveredNulls({ ...file({ picks }), examples: [{ id: 'e', input: { picks: { y: null, z: null } }, expect: 'accept' }] })).toEqual(['picks.y']);
});
it('rangeProblem: none', () => {
  expect(rangeProblem(file(GENS))).toBeNull();
});
