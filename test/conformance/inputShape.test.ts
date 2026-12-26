import { describe, expect, it } from 'vitest';
import { endShape, inputShape } from '../../src/conformance/inputShape.js';
import type { CaseFile } from '../../src/conformance/schema.js';

const file = (inputs: unknown[], generators?: Record<string, unknown>): CaseFile =>
  ({ protocol: 1, rule: 'R-a-001', outcomes: ['accept'], examples: inputs.map((input, i) => ({ id: 'e' + i, input, expect: 'accept' })), ...(generators ? { probes: { seed: 1, count: 1, generators } } : {}) }) as CaseFile;

describe('inputShape', () => {
  it('takes types from generators, and optional or null fields from the examples', () => {
    const generators = { role: { type: 'enum', values: ['b', 'a'] }, lines: { type: 'array', items: { type: 'object', fields: { qty: { type: 'integer', min: 1, max: 9 } } } } };
    expect(inputShape(file([{ role: 'a', lines: [], note: 'x' }, { role: null, lines: [], 'a-b': true }], generators))).toEqual({
      type: '{ "a-b"?: boolean; lines: { qty: number }[]; note?: string; role: "a" | "b" | null }',
    });
  });
  it('says null once for a nullable generator, also inside lists and objects', () => {
    const maybe = (of: unknown) => ({ type: 'nullable', of });
    const generators = { note: maybe({ type: 'string' }), xs: { type: 'array', items: maybe({ type: 'boolean' }) }, prev: maybe({ type: 'object', fields: { n: maybe({ type: 'integer', min: 0, max: 1 }) } }) };
    expect(inputShape(file([{ note: null, xs: [null], prev: null }], generators))).toEqual({ type: '{ note: string | null; prev: { n: number | null } | null; xs: (boolean | null)[] }' });
  });
  it('one of several objects is a union told apart by its fixed texts', () => {
    const text = (value: string) => ({ type: 'const', value });
    const steps = { type: 'array', items: { type: 'oneOf', of: [{ type: 'object', fields: { do: text('edit'), qty: { type: 'integer', min: 1, max: 9 } } }, { type: 'object', fields: { do: text('cancel') } }, { type: 'object', fields: { do: text('cancel') } }] } };
    expect(inputShape(file([{ steps: [] }], { steps, plain: text('x'), v: { type: 'nullable', of: { type: 'oneOf', of: [{ type: 'boolean' }, { type: 'enum', values: [null] }] } } }))).toEqual({
      type: '{ plain?: string; steps: ({ do: "edit"; qty: number } | { do: "cancel" })[]; v?: boolean | null }',
    });
  });
  it('a null inside a value does not make the value itself null', () => {
    const generators = { o: { type: 'object', fields: { a: { type: 'boolean' } } } };
    expect(inputShape(file([{ o: { a: true } }, { o: { a: null } }, { o: { a: 'x' } }], generators))).toEqual({ type: '{ o: { a: boolean } }' });
  });
  it('reads the examples when there are no generators', () => {
    expect(inputShape(file([{ xs: [1, null], o: { a: 1 } }, { xs: [], o: { a: 'x', b: 1 } }]))).toEqual({ type: '{ o: { a: number | string; b?: number }; xs: (null | number)[] }' });
    expect(inputShape(file(['a', 'b']))).toEqual({ type: 'string' });
  });
  it('endShape: the type of what sequences end with, no values', () => {
    const f = (...ends: unknown[]): CaseFile => ({ ...file([]), stepOutcomes: ['accept'], examples: ends.map((end, i) => ({ id: 'e' + i, input: { start: 0, steps: [] }, expect: { value: { steps: [], end } } })) }) as CaseFile;
    expect(endShape(f({ open: true, qty: 3 }, { open: false, qty: null }))).toEqual({ type: '{ open: boolean; qty: null | number }' });
    expect(endShape(f({ sum: 0.5 }))).toEqual({ problem: expect.stringMatching(/^end\.sum can be a fraction/) });
  });
  it('names a field that can be a fraction', () => {
    expect(inputShape(file([{ o: { p: 1.5 } }]))).toEqual({ problem: expect.stringMatching(/^o\.p can be a fraction/) });
    expect(inputShape(file([{ p: 1 }], { p: { type: 'number', min: 0, max: 1 } }))).toEqual({ problem: expect.stringMatching(/^p can be a fraction/) });
  });
});
