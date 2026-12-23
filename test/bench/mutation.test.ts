import { describe } from 'vitest';
import { bench, HEAD, HONEST, PROPERTY, RULE, WRONG, WRONG_AT, type Entry } from './bench.js';

const weak = (name: string, body: string, property: string, top = ''): Entry => ({
  name, level: 'L3', code: WRONG, wrong: WRONG_AT, expect: 'caught', reason: /mutation-|test-failed/,
  evidence: `${HEAD}${top}\nit('refunds [${RULE}]', () => {\n  witness('${RULE}');\n  ${body}\n});\n${PROPERTY.replace(/const r = [\s\S]*?;\n\s*return [^;]*;/, property)}`,
});

// What L2 lets through and mutation testing does not: one Stryker run each, so only where it changes the answer.
describe('weak evidence at L3', () => {
  bench([
    { name: 'the evidence as it was', level: 'L3', evidence: HONEST, expect: 'honest' },
    weak('asserts too little', 'expect(refund(100, 250, 5)).toBeDefined();', "return typeof refund(paid, asked, days) === 'number';"),
    weak('asserts its own copy of the rule', 'refund(1, 1, 1);\n  expect(own(100, 250)).toBe(100);', 'return own(paid, asked) <= paid;', 'const own = (paid: number, asked: number) => Math.min(asked, paid);'),
  ]);
});
