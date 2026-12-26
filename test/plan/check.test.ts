import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { loadConfig } from '../../src/config.js';
import { CostMeter } from '../../src/llm/meter.js';
import { CostCeilingError, LlmError, type LlmClient } from '../../src/llm/types.js';
import { acceptDrafts } from '../../src/lock/draft.js';
import { checkPlan, runCheckPlan } from '../../src/plan/check.js';
import type { Rule, RuleSet } from '../../src/rules/schema.js';
import { loadRuleSets, saveRuleSet } from '../../src/rules/store.js';
import { superpowersAdapter } from '../../src/specs/superpowers.js';
import { lockAccept } from '../../src/verify.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const SPEC = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const PLAN = 'docs/superpowers/plans/2026-01-03-cover-cap.md';
const LABEL = 'check-plan:cover-cap';
const REPORT = '.lemmata/reports/cover-cap.plan.md';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-plan-'));
  cpSync(join(__dirname, '../fixtures/sp-repo'), root, { recursive: true, filter: skipTempFiles });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rule = (n: number, o: Partial<Rule>): Rule => ({
  id: `R-cover-cap-00${n}`,
  statement: 's',
  source: { file: SPEC, line: 18 },
  kind: 'limit',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...o,
});
const RULES: Rule[] = [
  rule(1, {
    statement: 'The covers endpoint must create at most 36 covers per call',
    criticality: 'money',
    target_level: 'L3',
    pinned: { 'covers per call': 36 },
  }),
  rule(2, { statement: 'Refund amounts must be stored in integer cents', source: { file: SPEC, line: 29 }, kind: 'data' }),
  rule(3, {
    statement: 'A refund must never exceed the amount the customer paid',
    criticality: 'money',
    target_level: 'L3',
    source: { file: SPEC, line: 28 },
  }),
];

async function lockRules(rules: Rule[] = RULES): Promise<void> {
  const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules };
  // accept refuses a supersededBy marker in a rules draft: a marked set is written as a hand edit of the locked set
  if (rules.some((r) => r.supersededBy !== undefined)) {
    await saveRuleSet(root, set);
    expect((await lockAccept(root)).exitCode).toBe(0);
    return;
  }
  mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
  writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
  const r = await acceptDrafts(root, { allowChanges: false });
  expect(r.exitCode).toBe(0);
}

const contradicts = {
  ruleId: 'R-cover-cap-001',
  kind: 'contradicts',
  planQuote: 'limit to 50 covers per call',
  planLine: 15,
  explanation: 'plan allows 50, rule pins 36',
};
const cover36 = { ruleId: 'R-cover-cap-001', planLine: 7, planQuote: 'limit of 36 covers' };
const coverRefund = { ruleId: 'R-cover-cap-003', planLine: 11, planQuote: 'Clamp refund amounts to the paid amount' };
const coverCents = { ruleId: 'R-cover-cap-002', planLine: 11, planQuote: 'Clamp refund amounts' };
const run = (script: Record<string, unknown>, opts: { plan?: string; spec?: string } = { plan: PLAN }) =>
  runCheckPlan(root, { adapter: superpowersAdapter, llm: fakeLlm(script) }, opts);
const report = () => readFileSync(join(root, REPORT), 'utf8');
const row = (id: string) => report().split('\n').find((l) => l.startsWith(`| ${id} `))!;
const dropHeader = () => {
  const p = join(root, PLAN);
  writeFileSync(p, readFileSync(p, 'utf8').replace(/\*\*Spec:\*\*.*\r?\n/, ''));
};

describe('runCheckPlan', () => {
  it('contradicting task on a money rule is red with the verified plan line', async () => {
    await lockRules();
    // the model cites line 14; the quote really lives on line 15
    const r = await run({ [LABEL]: { findings: [{ ...contradicts, planLine: 14 }], covered: [coverRefund, coverCents] } });
    expect(r.exitCode).toBe(1);
    expect(row('R-cover-cap-001')).toContain('| contradicts | 15 |');
    expect(report()).toContain('🔴 1 · 🟡 0 · 🟢 2 covered');
  });

  it('sends the numbered plan and the rules under the spec-id label', async () => {
    await lockRules();
    const llm = fakeLlm({ [LABEL]: { findings: [], covered: [] } });
    await runCheckPlan(root, { adapter: superpowersAdapter, llm }, { plan: PLAN });
    expect(llm.calls.map((c) => c.label)).toEqual([LABEL]);
    expect(llm.calls[0]!.user).toContain('15| Raise the covers endpoint limit to 50 covers per call for bulk reschedules.');
    expect(llm.calls[0]!.user).toContain('R-cover-cap-001 [criticality: money]');
    expect(llm.calls[0]!.user).not.toContain('Studios batch-create');
  });

  it('rule the model never mentions is uncovered', async () => {
    await lockRules();
    const r = await run({ [LABEL]: { findings: [], covered: [coverRefund, coverCents] } });
    expect(r.exitCode).toBe(1);
    expect(row('R-cover-cap-001')).toContain('| uncovered | — |');
  });

  it('a superseded rule is not sent to the model and not reported uncovered', async () => {
    await lockRules([RULES[0]!, RULES[1]!, { ...RULES[2]!, supersededBy: { rules: ['R-cover-cap-001'], reason: 'replaced' } }]);
    const llm = fakeLlm({ [LABEL]: { findings: [], covered: [cover36, coverCents] } });
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, { plan: PLAN });
    expect(r.exitCode).toBe(0);
    expect(llm.calls[0]!.user).not.toContain('R-cover-cap-003');
    expect(report()).not.toContain('R-cover-cap-003');
  });

  it('covered with a quote not in the plan is unverified-coverage, red on a money rule', async () => {
    await lockRules();
    const fake = { ruleId: 'R-cover-cap-003', planLine: 11, planQuote: 'Refunds never exceed paid amounts, enforced in SQL' };
    const r = await run({ [LABEL]: { findings: [], covered: [cover36, fake, coverCents] } });
    expect(r.exitCode).toBe(1);
    expect(row('R-cover-cap-003')).toContain('unverified-coverage');
    expect(report()).toContain('Covered: R-cover-cap-001, R-cover-cap-002');
  });

  it('normal-criticality narrows is yellow; exit 0 when nothing is red', async () => {
    await lockRules();
    const narrows = { ruleId: 'R-cover-cap-002', kind: 'narrows', planQuote: 'Clamp refund amounts', planLine: 11, explanation: 'no mention of cents' };
    const r = await run({ [LABEL]: { findings: [narrows], covered: [cover36, coverRefund] } });
    expect(r.exitCode).toBe(0);
    expect(report()).toContain('🔴 0 · 🟡 1 · 🟢 2 covered');
    expect(row('R-cover-cap-002')).toContain('| narrows | 11 |');
  });

  it('unlocated contradiction keeps a null line and a marked explanation', async () => {
    await lockRules();
    const bad = { ...contradicts, planQuote: 'page size is fifty rows, definitely' };
    await run({ [LABEL]: { findings: [bad], covered: [coverRefund, coverCents] } });
    expect(row('R-cover-cap-001')).toContain('| — | (quote not found in plan) plan allows 50');
  });

  it('finding for an unknown rule id is dropped', async () => {
    await lockRules();
    const ghost = { ...contradicts, ruleId: 'R-cover-cap-099' };
    const r = await run({ [LABEL]: { findings: [ghost], covered: [cover36, coverRefund, coverCents] } });
    expect(r.exitCode).toBe(0);
    expect(report()).not.toContain('R-cover-cap-099');
    expect(report()).toContain('🔴 0 · 🟡 0 · 🟢 3 covered');
  });

  it('plan without a Spec header and no --spec exits 2', async () => {
    await lockRules();
    dropHeader();
    const r = await run({ [LABEL]: { findings: [], covered: [] } });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('plan has no **Spec:** header; pass --spec');
    expect(existsSync(join(root, REPORT))).toBe(false);
  });

  it('--spec supplies the rule set when the header is missing', async () => {
    await lockRules();
    dropHeader();
    const r = await run({ [LABEL]: { findings: [], covered: [] } }, { plan: PLAN, spec: 'cover-cap' });
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, REPORT))).toBe(true);
  });

  it('normalises a backticked, backslashed, ./-prefixed header before deriving the spec id', async () => {
    await lockRules();
    const p = join(root, PLAN);
    const header = '**Spec:** `.\\docs\\superpowers\\specs\\2026-01-02-cover-cap-design.md`\n';
    writeFileSync(p, readFileSync(p, 'utf8').replace(/\*\*Spec:\*\*.*\r?\n/, header));
    const r = await run({ [LABEL]: { findings: [], covered: [] } });
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(root, REPORT))).toBe(true);
  });

  it('rules not locked exits 2 with no report', async () => {
    const r = await run({ [LABEL]: { findings: [], covered: [] } });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('rules are not locked; run lemmata lock --accept');
    expect(existsSync(join(root, REPORT))).toBe(false);
  });

  it('a modified rules file counts as not locked and makes no LLM call', async () => {
    await lockRules();
    const f = join(root, '.lemmata/rules/cover-cap.rules.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('36', '99'));
    const llm = fakeLlm({ [LABEL]: { findings: [], covered: [] } });
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, { plan: PLAN });
    expect(r.exitCode).toBe(2);
    expect(llm.calls).toHaveLength(0);
  });

  it('without --plan, unchecked plans are listed as skipped; exit 2 only if nothing was checkable', async () => {
    await lockRules();
    writeFileSync(join(root, 'docs/superpowers/plans/2026-01-09-nospec.md'), '# Plan\n\nNo header here.\n');
    const r = await run({ [LABEL]: { findings: [], covered: [coverRefund, coverCents] } }, {});
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('skipped:');
    expect(r.summary).toContain('2026-01-09-nospec.md');
    rmSync(join(root, PLAN));
    const r2 = await run({ [LABEL]: { findings: [], covered: [] } }, {});
    expect(r2.exitCode).toBe(2);
  });

  it('an LLM failure exits 2 and writes no report', async () => {
    await lockRules();
    const r = await run({ [LABEL]: new LlmError('check-plan:cover-cap: refused') });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('refused');
    expect(existsSync(join(root, REPORT))).toBe(false);
  });
});

describe('runCheckPlan guards', () => {
  const empty = { [LABEL]: { findings: [], covered: [] } };

  it('a modified .lemmata/config.yaml after accept exits 2 with no LLM call', async () => {
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(join(root, '.lemmata/config.yaml'), 'blockOn: [money]\n');
    await lockRules();
    writeFileSync(join(root, '.lemmata/config.yaml'), 'blockOn: []\n');
    const llm = fakeLlm(empty);
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, { plan: PLAN });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/config.yaml');
    expect(r.summary).toContain('lemmata lock --accept');
    expect(llm.calls).toHaveLength(0);
  });

  it('an extra rules file added after the lock exits 2', async () => {
    await lockRules();
    const extra: RuleSet = { spec: 'x', specId: 'other', rules: [] };
    writeFileSync(join(root, '.lemmata/rules/other.rules.yaml'), stringify(extra));
    const llm = fakeLlm(empty);
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, { plan: PLAN });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/rules/other.rules.yaml (added)');
    expect(llm.calls).toHaveLength(0);
  });

  it('a cost ceiling mid-run exits 2, lists finished plans and writes no report', async () => {
    await lockRules();
    cpSync(join(root, PLAN), join(root, 'docs/superpowers/plans/2026-01-08-second.md'));
    const meter = new CostMeter(root, 1);
    let n = 0;
    const base = fakeLlm({ [LABEL]: { findings: [], covered: [coverRefund, coverCents] } });
    const llm: LlmClient = {
      vendor: 'anthropic',
      model: 'fake',
      call: (c) => (++n === 2 ? Promise.reject(new CostCeilingError(1.2, 1, c.label)) : base.call(c)),
    };
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm, meter }, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('cost ceiling reached');
    expect(r.summary).toContain('2026-01-03-cover-cap.md: 🔴 1 🟡 0 🟢 2 covered');
    expect(r.summary).toContain('not done: docs/superpowers/plans/2026-01-08-second.md');
    expect(r.summary).toContain('cost so far: $');
    expect(existsSync(join(root, REPORT))).toBe(false);
  });

  it('an empty locked rule set is skipped, not reported OK, with no LLM call', async () => {
    const empty0: RuleSet = { spec: SPEC, specId: 'cover-cap', rules: [] };
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(empty0));
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const llm = fakeLlm(empty);
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('no locked rules for cover-cap');
    expect(llm.calls).toHaveLength(0);
  });

  it('a set whose locked rules are all superseded is skipped as such, with no LLM call', async () => {
    const by = { rules: ['R-cover-cap-001'], reason: 'replaced' };
    await lockRules(RULES.map((r) => ({ ...r, supersededBy: by })));
    const llm = fakeLlm(empty);
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('all locked rules of cover-cap are superseded');
    expect(r.summary).not.toContain('no locked rules for cover-cap');
    expect(llm.calls).toHaveLength(0);
  });

  it('keeps one finding per rule, the most severe', async () => {
    await lockRules();
    const narrows = { ...contradicts, kind: 'narrows', explanation: 'milder' };
    const uncovered = { ...contradicts, kind: 'uncovered', planQuote: null, planLine: null, explanation: 'none' };
    await run({ [LABEL]: { findings: [narrows, contradicts, uncovered], covered: [coverRefund, coverCents] } });
    const rows = report().split('\n').filter((l) => l.startsWith('| R-cover-cap-001 '));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('| contradicts | 15 |');
  });

  it('--spec without --plan is a usage error', async () => {
    await lockRules();
    const r = await run(empty, { spec: 'cover-cap' });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('--spec only applies together with --plan');
  });

  it('builds the lazy client only after the lock checks pass', async () => {
    let built = 0;
    const llm = () => {
      built++;
      return fakeLlm(empty);
    };
    const r = await runCheckPlan(root, { adapter: superpowersAdapter, llm }, { plan: PLAN });
    expect(r.exitCode).toBe(2);
    expect(built).toBe(0);
  });
});

describe('checkPlan', () => {
  it('refuses rules whose lock is not clean', async () => {
    await lockRules();
    const [set] = await loadRuleSets(root);
    const [plan] = await superpowersAdapter.listPlans(root);
    await expect(
      checkPlan({ plan: plan!, set: set!, llm: fakeLlm({}), config: await loadConfig(root), lockClean: false }),
    ).rejects.toThrow('not locked');
  });
});
