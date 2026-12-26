import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { saveContract } from '../../src/evidence/contract.js';
import { CostMeter } from '../../src/llm/meter.js';
import { LlmError } from '../../src/llm/types.js';
import { acceptDrafts } from '../../src/lock/draft.js';
import { draftProofs } from '../../src/proof/draft.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { repo } from './helpers.js';

const ID = 'R-pay-001';
const rule = (id: string, more = ''): string => `  - id: ${id}\n    statement: A refund is never more than what was paid\n    source: { file: spec.md, line: 1 }\n    kind: limit\n    criticality: money\n    target_level: L4\n    pinned: {}\n    witness: null\n${more}`;
const CODE = "import { writeFileSync } from 'node:fs';\nwriteFileSync('loaded.txt', 'the code ran');\nexport class Neg extends Error {}\nexport function refund(paid: number, asked: number): number {\n  if (asked < 0) throw new Neg('neg');\n  return Math.min(paid, asked);\n}\n";
const LINK = "import { Neg, refund } from '../../src/refund.js';\ntype Input = { paid: number; asked: number };\nexport function link(input: Input): { outcome: string; value?: number } {\n  try { return { outcome: 'value', value: refund(input.paid, input.asked) }; } catch (e) { if (e instanceof Neg) return { outcome: 'reject:neg' }; throw e; }\n}\n";
const REFERENCE = "type Input = { asked: number; paid: number };\ntype Outcome = { outcome: 'reject:neg' } | { outcome: 'value'; value: number };\nexport function reference(input: Input): Outcome {\n  // SECRET-REFERENCE-LINE\n  if (input.asked < 0) return { outcome: 'reject:neg' };\n  return { outcome: 'value', value: Math.min(input.asked, input.paid) };\n}\n";
const CASES = {
  outcomes: ['value', 'reject:neg'],
  valueMeaning: 'the amount paid back, in cents',
  examples: [
    { id: 'secret-example', inputJson: '{"paid":5,"asked":9}', expect: 'value:5', tolerance: null, sites: [], notApplicable: [] },
    { id: 'below', inputJson: '{"paid":5,"asked":-1}', expect: 'reject:neg', tolerance: null, sites: [], notApplicable: [] },
  ],
  probes: { count: 5, generatorsJson: JSON.stringify({ paid: { type: 'integer', min: 0, max: 100 }, asked: { type: 'integer', min: -5, max: 100 } }) },
};
const SCRIPT = { [`conformance:${ID}`]: CASES, [`reference:${ID}`]: { source: REFERENCE }, [`link:${ID}`]: { source: LINK, reason: '' } };
const locked = (kind: string): string => `.lemmata/conformance/${ID}.${kind}`;
const drafted = (kind: string): string => `.lemmata/drafts/${ID}.${kind}`;

async function app(o: { contract?: boolean; code?: string; config?: string; rules?: string; more?: Record<string, string> } = {}) {
  const root = repo({
    'package.json': '{}', 'spec.md': 'A refund is never more than what was paid.\n', 'src/refund.ts': o.code ?? CODE, '.lemmata/config.yaml': o.config ?? '{}\n',
    '.lemmata/rules/pay.rules.yaml': o.rules ?? `spec: spec.md\nspecId: pay\nrules:\n${rule(ID)}${rule('R-pay-002')}`,
    ...o.more,
  });
  if (o.contract !== false) await saveContract(root, { specId: 'pay', entries: [{ module: 'src/refund.ts', export: 'refund', signature: 'declare function refund(paid: number, asked: number): number;', rules: [ID], origin: 'existing' }] } as never, 'locked');
  const first = await acceptDrafts(root, { allowChanges: false });
  expect(first.exitCode, first.summary).toBe(0);
  const run = (script: Record<string, unknown>, ids = [ID], opts: Parameters<typeof draftProofs>[3] = {}) => {
    const meter = new CostMeter(root, 5);
    const llm = fakeLlm(script, { meter });
    return draftProofs(root, { llm, meter }, ids, opts).then((r) => ({ ...r, calls: llm.calls }));
  };
  return { root, run, read: (f: string): string => readFileSync(path.join(root, f), 'utf8'), has: (f: string): boolean => existsSync(path.join(root, f)) };
}

describe('proof draft', () => {
  it('drafts all three files, proves, and runs none of them', async () => {
    const { run, read, has } = await app();
    const r = await run(SCRIPT);
    expect(r.exitCode, r.summary).toBe(0);
    expect(r.calls.map((c) => c.label)).toEqual([`conformance:${ID}`, `reference:${ID}`, `link:${ID}`]);
    expect(read(drafted('link.ts'))).toBe(LINK);
    expect(r.summary).toContain(`${ID}: link -> ${drafted('link.ts')}`);
    expect(r.summary).toContain(`${ID}: proved`);
    const review = read(drafted('cases.review.md'));
    expect(review).toMatch(/^# Case set review: R-pay-001\n\n## Proof\n\nProof: refund \(src\/refund\.ts\) = the reference, for every input with:\n\n- paid: whole numbers 0 to 100\n/);
    expect(review).toContain('Not checked in JavaScript yet: the link is not locked, so nothing of it has run.');
    expect(review.indexOf('## Link')).toBeLessThan(review.indexOf('## Reference function'));
    expect(review).toContain(LINK.trimEnd());
    expect(review).toContain('secret-example');
    expect(has('loaded.txt')).toBe(false);
  });

  it('the call for the link sees the code, the rule and the input, but neither reference nor examples', async () => {
    const { run } = await app();
    const { calls } = await run(SCRIPT);
    const link = calls.at(-1)!;
    const text = link.system + link.user;
    for (const s of ['A refund is never more than what was paid', 'src/refund.ts', "throw new Neg('neg')", 'reject:neg', 'asked: number']) expect(text).toContain(s);
    for (const s of ['SECRET-REFERENCE-LINE', 'secret-example']) expect(text).not.toContain(s);
    expect(calls[1]!.user).not.toContain('Neg');
    for (const c of [calls[1]!, link]) expect(c.user).toContain('value is: the amount paid back, in cents');
  });

  it('the call for the cases sees the parameters and types of the function, not what it does', async () => {
    const code = "import type { Paid } from './types';\n/** SECRET-COMMENT */\nexport type Kind = 'basic' | 'gold';\nexport class Neg extends Error {}\nexport function refund(paid: Paid, kind: Kind, asked: number): number { return 4711; }\n";
    const { run, root } = await app({ code, more: { 'src/types.ts': 'export type Paid = { amount: number };\nexport type Other = string;\n' } });
    const { calls } = await run(SCRIPT);
    expect(root).toBeTruthy();
    const text = calls[0]!.user;
    for (const s of ['refund(paid: Paid, kind: Kind, asked: number): number', "type Kind = 'basic' | 'gold'", 'type Paid = {', 'amount: number']) expect(text).toContain(s);
    for (const s of ['4711', 'SECRET-COMMENT', 'type Other', 'class Neg']) expect(text).not.toContain(s);
    expect(calls[1]!.user).not.toContain('refund(paid');
    expect(text).toContain('leave "stepOutcomes" null');
  });

  it('the call for the link sees error classes from other files', async () => {
    const code = "import { Neg } from './errors';\nimport { big } from './big';\nexport { Neg } from './errors';\nexport function refund(paid: number, asked: number): number { if (asked < 0) throw new Neg('neg'); return Math.min(paid, asked); }\n";
    const { run } = await app({ code, more: { 'src/errors.ts': "export class Neg extends Error { constructor(readonly reason: string) { super('refused: ' + reason); } }\n", 'src/big.ts': 'export const big = 123456789;\n' } });
    const { calls } = await run(SCRIPT);
    expect(calls.at(-1)!.user).toContain("readonly reason: string");
    expect(calls.at(-1)!.user).toContain('src/errors.ts');
    expect(calls.at(-1)!.user).not.toContain('123456789');
  });

  it('a link that names the wrong error goes back once, without the right answer', async () => {
    const blind = LINK.replace('if (e instanceof Neg)', "if (e instanceof Neg && e.message === 'negative')");
    const { run, read } = await app();
    const r = await run({ ...SCRIPT, [`link:${ID}`]: { source: blind, reason: '' }, [`link:${ID}:error`]: { source: LINK, reason: '' } });
    expect(r.exitCode, r.summary).toBe(0);
    expect(r.summary).toContain(`${ID}: proved`);
    expect(read(drafted('link.ts'))).toBe(LINK);
    const last = r.calls.at(-1)!;
    expect(last.user).toMatch(/"asked":-\d+.*Neg: neg/s);
    expect(last.user).not.toContain('SECRET-REFERENCE-LINE');
    const stuck = await app();
    const s = await stuck.run({ ...SCRIPT, [`link:${ID}`]: { source: blind, reason: '' }, [`link:${ID}:error`]: { source: blind, reason: '' } });
    expect(s.exitCode, s.summary).toBe(0);
    expect(stuck.read(drafted('cases.review.md'))).toContain('the code threw Neg, which the link hands on');
  });

  it('goes on with the first link when the second question fails', async () => {
    const blind = LINK.replace('if (e instanceof Neg)', "if (e instanceof Neg && e.message === 'negative')");
    const { run, read } = await app();
    const r = await run({ ...SCRIPT, [`link:${ID}`]: { source: blind, reason: '' }, [`link:${ID}:error`]: new LlmError('overloaded') });
    expect(r.exitCode, r.summary).toBe(0);
    expect(r.summary).toMatch(/overloaded/);
    expect(r.summary).not.toContain('no link drafted');
    expect(read(drafted('link.ts'))).toBe(blind);
    expect(read(drafted('cases.review.md'))).toContain('the code threw Neg, which the link hands on');
  });

  it('keeps what is there: a second run asks no model and writes the review again', async () => {
    const { root, run, read } = await app();
    await run(SCRIPT);
    writeFileSync(path.join(root, drafted('reference.ts')), REFERENCE.replace('input.asked < 0', 'input.asked <= 0'));
    const again = await run({});
    expect(again.calls).toEqual([]);
    expect(again.exitCode, again.summary).toBe(0);
    expect(again.summary).toContain(`${ID}: the code differs from the reference`);
    const review = read(drafted('cases.review.md'));
    expect(review).toMatch(/differs from the reference\n\n- input \{"paid":\d+,"asked":0\} · code: value 0 · reference: reject:neg\n/);
    expect(review).not.toContain('confirmed by running');
    expect(review.match(/## Proof/g)).toHaveLength(1);
  });

  it('asks for the link alone when cases and reference are locked', async () => {
    const { root, run, has } = await app();
    await run(SCRIPT);
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    const kept = await run({});
    expect(kept.calls).toEqual([]);
    expect(kept.summary).toContain(`link kept: ${locked('link.ts')}`);
    expect(has(drafted('link.ts'))).toBe(false);
  });

  it('sends a refused link back once, then says why in the review', async () => {
    const bad = { source: LINK.replace('refund(input.paid', 'refund(input.paid - 1'), reason: '' };
    const { run, read, has } = await app();
    const r = await run({ ...SCRIPT, [`link:${ID}`]: bad, [`link:${ID}:retry`]: bad });
    expect(r.calls.at(-1)!.user).toMatch(/before the call/);
    expect(r.exitCode).toBe(1);
    expect(has(drafted('link.ts'))).toBe(false);
    expect(read(drafted('cases.review.md'))).toMatch(/## No link\n[^]*before the call/);
    const good = await run({ [`link:${ID}`]: bad, [`link:${ID}:retry`]: { source: LINK, reason: '' } });
    expect(good.exitCode, good.summary).toBe(0);
    expect(has(drafted('link.ts'))).toBe(true);
  });

  it('no function fits: the reason is in the review', async () => {
    const { run, read } = await app();
    const r = await run({ ...SCRIPT, [`link:${ID}`]: { source: null, reason: 'refund() also needs the order date' } });
    expect(r.exitCode).toBe(1);
    expect(read(drafted('cases.review.md'))).toMatch(/## No link\n\nNo function fits the rule: refund\(\) also needs the order date/);
  });

  it('code that cannot be followed is drafted, and the review says what to change', async () => {
    const { run, read } = await app({ code: CODE.replace('return Math', 'if ([asked].filter((x) => x > 5).length > 9) return 5;\n  return Math') });
    const r = await run(SCRIPT);
    expect(r.exitCode, r.summary).toBe(0);
    expect(r.summary).toMatch(/R-pay-001: not proved: src\/refund\.ts:6 uses \.filter/);
    expect(read(drafted('cases.review.md'))).toMatch(/Not proved: src\/refund\.ts:6 uses \.filter/);
  });

  it('takes the function from --function, and needs it when the contract names none', async () => {
    const { run } = await app({ contract: false });
    const none = await run(SCRIPT);
    expect(none).toMatchObject({ exitCode: 2, calls: [], summary: expect.stringMatching(/R-pay-001.*--function/) });
    const r = await run(SCRIPT, [ID], { function: 'src/refund.ts#refund' });
    expect(r.exitCode, r.summary).toBe(0);
    for (const bad of ['src/refund.ts', 'src/nowhere.ts#refund', '../x.ts#y']) expect(await run(SCRIPT, [ID], { function: bad })).toMatchObject({ exitCode: 2, calls: [] });
  });

  it('refuses before any call: two rules with --function, an unknown rule, a rule of another suite', async () => {
    const { run } = await app();
    expect(await run(SCRIPT, [ID, 'R-pay-002'], { function: 'src/refund.ts#refund' })).toMatchObject({ exitCode: 2, calls: [], summary: expect.stringMatching(/one rule/) });
    expect(await run(SCRIPT, ['R-pay-009'])).toMatchObject({ exitCode: 2, calls: [], summary: expect.stringMatching(/R-pay-009 is not a locked rule/) });
    const web = await app({ config: 'suites:\n  web:\n    runner: vitest\n    root: web\n    evidenceDir: web/tests/lemmata\n', rules: `spec: spec.md\nspecId: pay\nrules:\n${rule(ID, '    suite: web\n')}`, more: { 'web/package.json': '{"name":"web"}' } });
    expect(await web.run(SCRIPT)).toMatchObject({ exitCode: 2, calls: [], summary: expect.stringMatching(/suite web/) });
  });

  it('a failing call says what was done and what was not', async () => {
    const { run, has } = await app();
    const r = await run({ ...SCRIPT, [`link:${ID}`]: new LlmError('overloaded') });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('overloaded');
    expect(has(drafted('reference.ts'))).toBe(true);
  });
});
