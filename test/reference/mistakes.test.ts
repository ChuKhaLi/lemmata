import { describe, expect, it } from 'vitest';
import { constantsOf, plantMistakes } from '../../src/reference/mistakes.js';
import { parseReference } from '../../src/reference/parse.js';
import { run } from '../../src/reference/run.js';
import type { Program } from '../../src/reference/tree.js';

const parse = (body: string): Program => {
  const r = parseReference(`export function reference(input: { a: number; b: number; ok: boolean; s: string }): { outcome: string; value?: number } {\n${body}\n}`);
  if ('problems' in r) throw new Error(r.problems.join('\n'));
  return r.program;
};
const OUT = ['accept', 'reject:x', 'value'];
const list = (body: string, outcomes = OUT): string[] => plantMistakes(parse(body), outcomes).map((m) => `${m.line}: ${m.from} → ${m.to}`);

describe('plantMistakes', () => {
  it('plants one of each kind', () => {
    expect(list(`if (input.a < 0 && input.ok) return { outcome: 'accept' };\nreturn { outcome: 'value', value: Math.min(input.a, input.b) };`)).toEqual([
      '2: input.a < 0 && input.ok → !(input.a < 0 && input.ok)',
      '2: input.a < 0 && input.ok → input.a < 0',
      '2: input.a < 0 && input.ok → input.ok',
      '2: < → <=',
      '2: 0 → 1',
      '2: 0 → -1',
      "2: { outcome: 'accept' } → { outcome: 'reject:x' }",
      "3: { outcome: 'value', value: Math.min(input.a, input.b) } → { outcome: 'accept' }",
      '3: Math.min → Math.max',
    ]);
    expect(list(`return { outcome: 'value', value: Math.floor(input.a / input.b) - input.a };`, ['value'])).toEqual(['2: - → +', '2: Math.floor → Math.ceil']);
  });

  it('plants every other reject code, but not a coarser or finer name of the same one', () => {
    const out = ['accept', 'reject', 'reject:late', 'reject:early', 'value'];
    expect(list(`return { outcome: 'reject:late' };`, out).map((x) => x.split(' → ')[1])).toEqual(["{ outcome: 'accept' }", "{ outcome: 'reject:early' }"]);
  });

  it('does not say the same mistake twice, nor subtract text', () => {
    expect(list(`if (input.s === 'a') return { outcome: 'x' };\nif (!input.ok) return { outcome: 'x' };\nreturn { outcome: 'x' };`, ['x'])).toEqual(['2: === → !==', '3: !input.ok → input.ok']);
    expect(list(`if ((input.s + 'b') === 'ab') return { outcome: 'x' };\nreturn { outcome: 'x' };`, ['x'])).toEqual(['2: === → !==']);
  });

  it('leaves the original as it was, and each copy has its own change', () => {
    const p = parse(`return input.a > 5 ? { outcome: 'accept' } : { outcome: 'reject:x' };`);
    const before = JSON.stringify(p);
    const m = plantMistakes(p, OUT).find((x) => x.from === '>')!;
    expect(JSON.stringify(p)).toBe(before);
    expect(run(p, { a: 5 })).toEqual({ outcome: 'reject:x' });
    expect(run(m.program, { a: 5 })).toEqual({ outcome: 'accept' });
  });

  it('lists the constants an input could meet', () => {
    expect(constantsOf(parse(`if (input.s === 'admin' && input.a > 36) return { outcome: 'accept' };\nreturn { outcome: 'reject:x' };`))).toEqual({ numbers: [36], strings: ['admin'] });
  });
});
