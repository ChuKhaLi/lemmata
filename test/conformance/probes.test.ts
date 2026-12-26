import { describe, expect, it } from 'vitest';
import { expandProbes } from '../../src/conformance/probes.js';
import type { Gen } from '../../src/conformance/schema.js';

const generators: Record<string, Gen> = {
  name: { type: 'string', minLength: 2, maxLength: 5 },
  mail: { type: 'string', chars: 'email', maxLength: 12 },
  age: { type: 'integer', min: 0, max: 120, edge: [0, -1] },
  ok: { type: 'boolean' },
};

describe('expandProbes', () => {
  it('is deterministic for the same seed', () => {
    const a = expandProbes({ seed: 7, count: 20, generators });
    const b = expandProbes({ seed: 7, count: 20, generators });
    expect(a).toEqual(b);
  });

  it('differs for a different seed', () => {
    const a = expandProbes({ seed: 1, count: 20, generators });
    const b = expandProbes({ seed: 2, count: 20, generators });
    expect(a).not.toEqual(b);
  });

  it('respects count and numbers ids p1..pN', () => {
    const out = expandProbes({ seed: 1, count: 9, generators });
    expect(out).toHaveLength(9);
    expect(out.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9']);
  });

  it('puts edge values first, combined with the other fields first values', () => {
    const out = expandProbes({ seed: 1, count: 10, generators });
    const ages = out.slice(0, 2).map((p) => (p.input as { age: number }).age);
    expect(ages).toEqual([0, -1]);
    expect((out[0]!.input as { ok: boolean }).ok).toBe(false);
  });

  it('keeps only the first count edge inputs when they exceed count', () => {
    const out = expandProbes({ seed: 1, count: 1, generators });
    expect(out).toHaveLength(1);
    expect((out[0]!.input as { age: number }).age).toBe(0);
  });

  it('makes null an edge at any depth, and draws both null and the rest', () => {
    const g: Record<string, Gen> = {
      prev: { type: 'nullable', of: { type: 'object', fields: { age: { type: 'integer', min: 1, max: 9, edge: [9] } } } },
      xs: { type: 'array', minItems: 2, items: { type: 'object', fields: { note: { type: 'nullable', of: { type: 'string', minLength: 1 } } } } },
    };
    const xs = [{ note: 'a' }, { note: 'a' }];
    expect(expandProbes({ seed: 1, count: 3, generators: g }).map((p) => p.input)).toEqual([
      { prev: null, xs }, { prev: { age: 9 }, xs }, { prev: { age: 9 }, xs: [{ note: null }, { note: 'a' }] },
    ]);
    const drawn = expandProbes({ seed: 1, count: 60, generators: g }).slice(3).map((p) => (p.input as { prev: unknown }).prev);
    expect(drawn.some((x) => x === null) && drawn.some((x) => x !== null)).toBe(true);
  });
  it('a list that holds nothing has no null to show', () => {
    const g: Record<string, Gen> = { xs: { type: 'array', maxItems: 0, items: { type: 'nullable', of: { type: 'boolean' } } } };
    expect(expandProbes({ seed: 1, count: 2, generators: g }).map((p) => p.input)).toEqual([{ xs: [] }, { xs: [] }]);
  });
  it('oneOf draws every member, takes edges now and then, and gives steps no edge probes', () => {
    const step = (name: string, more: Record<string, Gen> = {}): Gen => ({ type: 'object', fields: { do: { type: 'const', value: name }, ...more } });
    const steps: Gen = { type: 'array', maxItems: 5, items: { type: 'oneOf', of: [step('edit', { qty: { type: 'integer', min: 100, max: 900, edge: [0] }, note: { type: 'nullable', of: { type: 'string', maxLength: 2, edge: ['!'] } } }), step('cancel')] } };
    const drawn = expandProbes({ seed: 5, count: 300, generators: { steps } }).map((p) => p.input as { steps: { do: string; qty?: number; note?: string | null }[] });
    const all = drawn.flatMap((d) => d.steps);
    expect(drawn[0]!.steps.length + drawn[1]!.steps.length).toBeGreaterThan(0);
    const share = (is: (s: (typeof all)[number]) => boolean, of = all): number => of.filter(is).length / of.length;
    const edits = all.filter((s) => s.do === 'edit');
    expect(share((s) => s.do === 'cancel')).toBeGreaterThan(0.4);
    expect(share((s) => s.do === 'cancel')).toBeLessThan(0.6);
    expect(share((s) => s.qty === 0, edits)).toBeGreaterThan(0.15);
    expect(share((s) => s.qty === 0, edits)).toBeLessThan(0.35);
    expect(edits.some((s) => s.note === '!') && edits.some((s) => s.note === null)).toBe(true);
    expect(edits.every((s) => s.qty === 0 || (s.qty! >= 100 && s.qty! <= 900))).toBe(true);
  });
  it('oneOf outside lists has the edges of its members, and its first member as filler', () => {
    const g: Record<string, Gen> = { a: { type: 'oneOf', of: [{ type: 'integer', min: 3, max: 9, edge: [3, 9] }, { type: 'string', edge: ['x'] }] }, b: { type: 'integer', min: 0, max: 5, edge: [5] } };
    expect(expandProbes({ seed: 1, count: 4, generators: g }).map((p) => p.input)).toEqual([{ a: 3, b: 5 }, { a: 9, b: 5 }, { a: 'x', b: 5 }, { a: 3, b: 5 }]);
  });
  it('makes email strings with exactly one @', () => {
    for (const p of expandProbes({ seed: 3, count: 50, generators })) {
      const mail = (p.input as { mail: string }).mail;
      expect(mail.split('@')).toHaveLength(2);
    }
  });

  it('keeps every string within its bounds counted in UTF-16 units, edge inputs included', () => {
    for (const chars of ['alnum', 'ascii', 'unicode'] as const) {
      const g: Record<string, Gen> = { s: { type: 'string', minLength: 2, maxLength: 5, chars } };
      for (const p of expandProbes({ seed: 4, count: 200, generators: g })) {
        const s = (p.input as { s: string }).s;
        expect(s.length).toBeGreaterThanOrEqual(2);
        expect(s.length).toBeLessThanOrEqual(5);
        // no lone surrogate: a pair is never split
        expect(s.isWellFormed()).toBe(true);
      }
    }
  });

  it('unicode strings reach non-ASCII and astral characters', () => {
    const g: Record<string, Gen> = { s: { type: 'string', minLength: 8, maxLength: 8, chars: 'unicode' } };
    const all = expandProbes({ seed: 5, count: 100, generators: g }).map((p) => (p.input as { s: string }).s).join('');
    expect(/[^\x00-\x7f]/.test(all)).toBe(true);
    expect([...all].some((c) => c.codePointAt(0)! > 0xffff)).toBe(true);
  });

  it('first values (used beside an edge) respect minItems and email bounds', () => {
    const g: Record<string, Gen> = {
      a: { type: 'array', items: { type: 'integer', min: 4, max: 9 }, minItems: 2, maxItems: 3 },
      m: { type: 'string', chars: 'email', minLength: 7, maxLength: 9 },
      z: { type: 'integer', min: 0, max: 1, edge: [1] },
    };
    const first = expandProbes({ seed: 1, count: 1, generators: g })[0]!.input as { a: number[]; m: string };
    expect(first.a).toEqual([4, 4]);
    expect(first.m).toBe('a@bbbbb');
  });

  const covering: Record<string, Gen> = {
    i: { type: 'integer', min: 3, max: 5 },
    n: { type: 'number', min: 0, max: 1 },
    e: { type: 'enum', values: ['a', 'b'] },
    c: { type: 'const', value: { k: 1 } },
    o: { type: 'object', fields: { x: { type: 'integer', min: 0, max: 9, edge: [42] } } },
    a: { type: 'array', items: { type: 'boolean' }, minItems: 1, maxItems: 3 },
    s: { type: 'string', minLength: 1, maxLength: 4, chars: 'unicode', edge: ['', 'zz'] },
    m: { type: 'string', chars: 'email', minLength: 5, maxLength: 8 },
  };

  it('covers every generator type and respects bounds in every output', () => {
    const out = expandProbes({ seed: 9, count: 40, generators: covering });
    expect((out[0]!.input as { o: { x: number } }).o.x).toBe(42);
    for (const { input } of out) {
      const v = input as { i: number; n: number; e: string; c: unknown; a: boolean[]; m: string };
      expect(Number.isInteger(v.i) && v.i >= 3 && v.i <= 5).toBe(true);
      expect(v.n >= 0 && v.n <= 1).toBe(true);
      expect(['a', 'b']).toContain(v.e);
      expect(v.c).toEqual({ k: 1 });
      expect(v.a.length >= 1 && v.a.length <= 3).toBe(true);
      expect(v.m.length >= 5 && v.m.length <= 8).toBe(true);
    }
  });

  it('turns a field named __proto__ into an own key', () => {
    const g: Record<string, Gen> = JSON.parse('{"__proto__":{"type":"integer","min":1,"max":1,"edge":[7]},"b":{"type":"boolean"}}');
    const out = expandProbes({ seed: 1, count: 3, generators: g });
    for (const { input } of out) {
      expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
      expect(Object.keys(input as object).sort()).toEqual(['__proto__', 'b']);
    }
    expect(Object.getOwnPropertyDescriptor(out[0]!.input, '__proto__')!.value).toBe(7);
  });

  // The expansion is hashed and locked: any drift in it must fail here, never pass silently.
  it('matches the golden expansion for a fixed seed', () => {
    expect(JSON.stringify(expandProbes({ seed: 12345, count: 8, generators: covering }))).toBe("[{\"id\":\"p1\",\"input\":{\"a\":[false],\"c\":{\"k\":1},\"e\":\"a\",\"i\":3,\"m\":\"a@bbb\",\"n\":0,\"o\":{\"x\":42},\"s\":\"\"}},{\"id\":\"p2\",\"input\":{\"a\":[false],\"c\":{\"k\":1},\"e\":\"a\",\"i\":3,\"m\":\"a@bbb\",\"n\":0,\"o\":{\"x\":42},\"s\":\"\"}},{\"id\":\"p3\",\"input\":{\"a\":[false],\"c\":{\"k\":1},\"e\":\"a\",\"i\":3,\"m\":\"a@bbb\",\"n\":0,\"o\":{\"x\":42},\"s\":\"zz\"}},{\"id\":\"p4\",\"input\":{\"a\":[true,true,false],\"c\":{\"k\":1},\"e\":\"b\",\"i\":4,\"m\":\"9ZC@6\",\"n\":0.8906230411957949,\"o\":{\"x\":9},\"s\":\"fjg\"}},{\"id\":\"p5\",\"input\":{\"a\":[false,false,false],\"c\":{\"k\":1},\"e\":\"b\",\"i\":4,\"m\":\"u@mUgr\",\"n\":0.06543207750655711,\"o\":{\"x\":6},\"s\":\"heañ\"}},{\"id\":\"p6\",\"input\":{\"a\":[true,false,false],\"c\":{\"k\":1},\"e\":\"b\",\"i\":3,\"m\":\"K0Cqq@G\",\"n\":0.7188429650850594,\"o\":{\"x\":3},\"s\":\"ж\"}},{\"id\":\"p7\",\"input\":{\"a\":[false,true],\"c\":{\"k\":1},\"e\":\"a\",\"i\":3,\"m\":\"TAe@w88V\",\"n\":0.299545269459486,\"o\":{\"x\":0},\"s\":\"dkd\"}},{\"id\":\"p8\",\"input\":{\"a\":[false,true,false],\"c\":{\"k\":1},\"e\":\"a\",\"i\":5,\"m\":\"1@6HaJRO\",\"n\":0.6039299801923335,\"o\":{\"x\":9},\"s\":\" 😀k\"}}]");
  });
});
