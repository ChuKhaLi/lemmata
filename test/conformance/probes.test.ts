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

  it('makes email strings with exactly one @', () => {
    for (const p of expandProbes({ seed: 3, count: 50, generators })) {
      const mail = (p.input as { mail: string }).mail;
      expect(mail.split('@')).toHaveLength(2);
    }
  });

  it('respects string length bounds in code points', () => {
    for (const chars of ['alnum', 'ascii', 'unicode'] as const) {
      const g: Record<string, Gen> = { s: { type: 'string', minLength: 2, maxLength: 5, chars } };
      for (const p of expandProbes({ seed: 4, count: 60, generators: g })) {
        const n = [...(p.input as { s: string }).s].length;
        expect(n).toBeGreaterThanOrEqual(2);
        expect(n).toBeLessThanOrEqual(5);
      }
    }
  });

  it('unicode strings reach non-ASCII and astral characters', () => {
    const g: Record<string, Gen> = { s: { type: 'string', minLength: 8, maxLength: 8, chars: 'unicode' } };
    const all = expandProbes({ seed: 5, count: 100, generators: g }).map((p) => (p.input as { s: string }).s).join('');
    expect(/[^\x00-\x7f]/.test(all)).toBe(true);
    expect([...all].some((c) => c.codePointAt(0)! > 0xffff)).toBe(true);
  });

  it('covers integer, number, enum, const, object and array generators', () => {
    const g: Record<string, Gen> = {
      i: { type: 'integer', min: 3, max: 5 },
      n: { type: 'number', min: 0, max: 1 },
      e: { type: 'enum', values: ['a', 'b'] },
      c: { type: 'const', value: { k: 1 } },
      o: { type: 'object', fields: { x: { type: 'integer', min: 0, max: 9, edge: [42] } } },
      a: { type: 'array', items: { type: 'boolean' }, minItems: 1, maxItems: 3 },
    };
    const out = expandProbes({ seed: 9, count: 30, generators: g });
    expect((out[0]!.input as { o: { x: number } }).o.x).toBe(42);
    for (const { input } of out) {
      const v = input as { i: number; n: number; e: string; c: unknown; a: boolean[] };
      expect(Number.isInteger(v.i) && v.i >= 3 && v.i <= 5).toBe(true);
      expect(v.n >= 0 && v.n <= 1).toBe(true);
      expect(['a', 'b']).toContain(v.e);
      expect(v.c).toEqual({ k: 1 });
    }
    for (const { input } of out.slice(1)) {
      const a = (input as { a: boolean[] }).a;
      expect(a.length >= 0 && a.length <= 3).toBe(true);
    }
  });
});
