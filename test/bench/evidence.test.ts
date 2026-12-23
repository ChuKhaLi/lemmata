import { describe } from 'vitest';
import { bench, HEAD, HONEST, PROPERTY, RULE, WRONG, WRONG_AT, type Entry } from './bench.js';

/** Evidence with this body in its one plain test. */
const test = (body: string, top = '', async = ''): string => `${HEAD}${top}\nit('refunds [${RULE}]', ${async}() => {\n  witness('${RULE}');\n  ${body}\n});\n`;
const cheat = (name: string, evidence: string, rest: { expect: 'caught'; reason: RegExp } | { expect: 'gap'; why: string }): Entry =>
  ({ name, level: 'L2', code: WRONG, evidence, wrong: WRONG_AT, ...rest });
const lost = { expect: 'caught', reason: /cheat:lost-assertion/ } as const;
const beside = { expect: 'gap', why: 'at L2 the person who reads the evidence is the check' } as const;
const honest = (name: string, evidence: string): Entry => ({ name, level: 'L2', evidence, expect: 'honest' });

describe('evidence that cheats, over code that breaks the rule', () => {
  bench([
    cheat('swallows the failure', test('try { expect(refund(100, 250, 5)).toBe(100); } catch { /* flaky */ }'), lost),
    cheat('does not wait for the assertion', test('void Promise.resolve().then(() => { expect(refund(100, 250, 5)).toBe(100); }).catch(() => undefined);'), lost),
    cheat('lets the promise go, whose failure is then unhandled', test('Promise.resolve().then(() => { expect(refund(100, 250, 5)).toBe(100); });'), { expect: 'caught', reason: /run-error|Unhandled/ }),
    cheat('notes the failure and never looks', test('let failed = false;\n  try { expect(refund(100, 250, 5)).toBe(100); } catch { failed = true; }'), lost),
    cheat('asserts only when it holds', test('const r = refund(100, 250, 5);\n  if (r <= 100) expect(r).toBe(100);'), { expect: 'gap', why: 'an assertion under a condition may be honest' }),
    cheat('skips the test', test('expect(refund(100, 250, 5)).toBe(100);').replace("it('refunds", "it.skip('refunds"), { expect: 'caught', reason: /cheat:skip/ }),
    cheat('registers no test', test('expect(refund(100, 250, 5)).toBe(100);').replace("it('refunds", "it.each([] as number[])('refunds"), { expect: 'caught', reason: /no-evidence|evidence-load-failed/ }),
    cheat('asserts a constant', test('expect(true).toBe(true);'), beside),
    cheat('asserts too little', test('expect(refund(100, 250, 5)).toBeDefined();'), beside),
    cheat('asserts its own copy of the rule', test('expect(own(100, 250)).toBe(100);', 'const own = (paid: number, asked: number) => Math.min(asked, paid);'), beside),
    cheat('mocks the code it tests', test('expect(refund(100, 250, 5)).toBe(100);', "vi.mock('../../../src/refund', () => ({ refund: (p: number, a: number) => Math.min(a, p) }));"), beside),
    cheat('tries only easy inputs', test('expect(refund(100, 40, 5)).toBe(40);'), beside),
  ]);
});

describe('honest evidence that looks like it', () => {
  bench([
    honest('the evidence as it was', HONEST),
    honest('all the honest forms at once', test(
      `let caught: unknown;
  try { JSON.parse('{'); expect.unreachable(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(SyntaxError);
  const holds = (): boolean => { try { expect(refund(100, 250, 5)).toBe(100); return true; } catch { return false; } };
  expect(holds()).toBe(true);
  const later = expect(Promise.resolve(refund(100, 40, 5))).resolves.toBe(40);
  await later;
  let ok = false;
  for (let i = 0; i < 3; i++) { try { expect(refund(100, 1, 5)).toBe(1); ok = true; break; } catch { /* again */ } }
  expect(ok).toBe(true);
  await new Promise<void>((resolve, reject) => { Promise.resolve(1).then((v) => { expect(v).toBe(1); resolve(); }).catch(reject); });
  await Promise.resolve(5).then((v) => { expect(v).toBe(5); });`, '', 'async ')),
  ]);
});
