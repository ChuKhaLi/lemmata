import { describe, expect, it } from 'vitest';
import { inputShape } from '../../src/conformance/inputShape.js';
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
  it('reads the examples when there are no generators', () => {
    expect(inputShape(file([{ xs: [1, null], o: { a: 1 } }, { xs: [], o: { a: 'x', b: 1 } }]))).toEqual({ type: '{ o: { a: number | string; b?: number }; xs: (null | number)[] }' });
    expect(inputShape(file(['a', 'b']))).toEqual({ type: 'string' });
  });
  it('names a field that can be a fraction', () => {
    expect(inputShape(file([{ o: { p: 1.5 } }]))).toEqual({ problem: expect.stringMatching(/^o\.p can be a fraction/) });
    expect(inputShape(file([{ p: 1 }], { p: { type: 'number', min: 0, max: 1 } }))).toEqual({ problem: expect.stringMatching(/^p can be a fraction/) });
  });
});
