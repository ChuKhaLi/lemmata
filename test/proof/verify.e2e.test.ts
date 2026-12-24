import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { vitestAdapter } from '../../src/adapters/vitest.js';
import { acceptDrafts } from '../../src/lock/draft.js';
import { lockAccept, verifyRun } from '../../src/verify.js';

const FIXTURE = path.resolve(__dirname, '../fixtures/l3-app');
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const put = (dir: string, f: string, text: string): void => {
  mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  writeFileSync(path.join(dir, f), text);
};
const LINK = "import { clampRefund } from '../../src/refund.js';\nexport function link(input: { paid: number; asked: number }): { outcome: string; value: number } {\n  return { outcome: 'value', value: clampRefund(input.paid, input.asked) };\n}\n";
const REFERENCE = "type Input = { paid: number; asked: number };\ntype Outcome = { outcome: 'value'; value: number };\nexport function reference(input: Input): Outcome {\n  if (input.asked < 0) return { outcome: 'value', value: 0 };\n  return { outcome: 'value', value: Math.min(input.asked, input.paid) };\n}\n";
const CASES = {
  protocol: 1, rule: 'R-money-001', outcomes: ['value'], examples: [{ id: 'proof-1', input: { paid: 5, asked: 9 }, expect: { value: 5 } }, { id: 'huge', input: { paid: 5000000, asked: 1 }, expect: { value: 1 } }],
  probes: { seed: 1, count: 5, generators: { paid: { type: 'integer', min: 0, max: 1000 }, asked: { type: 'integer', min: -50, max: 1000 } } },
};
async function app(level: 'L3' | 'L4', links = true): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-l4-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', '.lemmata', 'tests/lemmata']) cpSync(path.join(FIXTURE, f), path.join(dir, f), { recursive: true });
  rmSync(path.join(dir, '.lemmata/lock.json'), { force: true });
  rmSync(path.join(dir, '.lemmata/reports'), { recursive: true, force: true });
  symlinkSync(path.join(FIXTURE, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const rules = '.lemmata/rules/money.rules.yaml';
  put(dir, rules, readFileSync(path.join(dir, rules), 'utf8').replace('witness: null', `witness: null\n    target_level: ${level}`));
  if (links) {
    put(dir, '.lemmata/drafts/R-money-001.cases.json', JSON.stringify(CASES));
    put(dir, '.lemmata/drafts/R-money-001.reference.ts', REFERENCE);
    put(dir, '.lemmata/drafts/R-money-001.link.ts', LINK);
  }
  const r = links ? await acceptDrafts(dir, { allowChanges: true }) : await lockAccept(dir);
  expect(r.exitCode, r.summary).toBe(0);
  return dir;
}
const verify = async (dir: string, opts: Parameters<typeof verifyRun>[2] = {}) => {
  const r = await verifyRun(dir, vitestAdapter, { proofs: true, ...opts });
  return { ...r, rule: r.statuses?.get('R-money-001'), report: readFileSync(path.join(dir, '.lemmata/reports/money.md'), 'utf8') };
};

describe.concurrent('verify with a link', () => {
  it('reaches L4, and falls when the code changes', async () => {
    const dir = await app('L4');
    const ok = await verify(dir);
    expect(ok.rule, ok.result.summary).toEqual({ color: 'green', achieved: 'L4', reasons: [] });
    expect(ok.result.exitCode).toBe(0);
    expect(ok.result.summary).toMatch(/proofs: 1 proved\n/);
    expect(ok.result.summary).toMatch(/time: .* · proofs [\d.]+s/);
    expect(ok.report).toContain('Proof: clampRefund (src/refund.ts) = the reference');
    put(dir, 'src/refund.ts', 'export function clampRefund(paid: number, asked: number): number {\n  if (asked === 777 && paid > 900) return asked + 1;\n  return Math.max(0, Math.min(asked, paid));\n}\n');
    const bad = await verify(dir, { mutation: false });
    expect(bad.result.exitCode).toBe(1);
    expect(bad.rule!.reasons.join()).toMatch(/proof-wrong:\{"paid":\d+,"asked":777\}/);
    expect(bad.report).toContain('"id": "proof-2"');
  }, 240_000);
  it('--no-mutation: the proof is there, the level is not', async () => {
    const r = await verify(await app('L4'), { mutation: false });
    expect(r.rule).toMatchObject({ color: 'red', achieved: 'L2', reasons: ['mutation-not-run'] });
    expect(r.report).toContain('Proof: clampRefund (src/refund.ts) = the reference');
  }, 240_000);
  it('without Z3 an L3 rule stays as it was, and the report says the proof did not run', async () => {
    const r = await verify(await app('L3'), { proofs: { find: () => ({ unavailable: 'install z3-solver to run proofs' }) } });
    expect(r.rule).toEqual({ color: 'green', achieved: 'L3', reasons: [] });
    expect(r.report).toContain('Proof not run: install z3-solver to run proofs');
  }, 240_000);
  it('a repo without links reads as before', async () => {
    const dir = await app('L3', false);
    const with_ = await verify(dir, { mutation: false });
    const without = await verify(dir, { mutation: false, proofs: false });
    const still = (s: string): string => s.replace(/[\d.]+s/g, 'Ns');
    expect(still(with_.result.summary)).toBe(still(without.result.summary));
    expect(with_.report).toBe(without.report);
  }, 240_000);
});
