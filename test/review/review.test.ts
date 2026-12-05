import { describe, it, expect } from 'vitest';
import { reviewRules, defaultReviewers } from '../../src/review/review.js';
import { CostMeter } from '../../src/llm/meter.js';
import { CostCeilingError, LlmError } from '../../src/llm/types.js';
import type { RuleSet } from '../../src/rules/schema.js';
import type { SpecDoc } from '../../src/specs/types.js';
import type { Config } from '../../src/config.js';
import { fakeLlm } from '../helpers/fakeLlm.js';

const spec: SpecDoc = { path: 'docs/s.md', specId: 'pay', lines: ['Refunds are capped at 100.', 'Users log in.'] };
const set: RuleSet = {
  spec: 'docs/s.md',
  specId: 'pay',
  rules: [
    {
      id: 'R-pay-001',
      statement: 'Refunds are capped at 100.',
      source: { file: 'docs/s.md', line: 1 },
      kind: 'limit',
      criticality: 'money',
      pinned: {},
      target_level: 'L3',
      witness: null,
    },
  ],
};
const finding = (over: Record<string, unknown> = {}) => ({
  ruleId: 'R-pay-001',
  problem: 'too-weak',
  detail: 'cap not pinned',
  line: 1,
  quote: 'Refunds are capped at 100.',
  ...over,
});
const label = (v: string) => `review:pay:${v}`;

describe('reviewRules', () => {
  it('collects findings from every reviewer, tagged with reviewer name', async () => {
    const a = fakeLlm({ [label('anthropic')]: { findings: [finding()] } }, { model: 'm1' });
    const g = fakeLlm(
      { [label('google')]: { findings: [finding({ ruleId: null, problem: 'missing', line: 2, quote: 'Users log in.' })] } },
      { vendor: 'google', model: 'm2' },
    );
    const r = await reviewRules(spec, set, [a, g]);
    expect(r.findings.map((f) => f.reviewer)).toEqual(['anthropic:m1', 'google:m2']);
    expect(r.findings[1]).toMatchObject({ ruleId: null, problem: 'missing', line: 2 });
    expect(r.skipped).toEqual([]);
    const sent = a.calls[0]!;
    expect(sent.user).toContain('1| Refunds are capped at 100.');
    expect(sent.user).toContain('R-pay-001');
  });

  it('verifies the cited line via the quote: wrong line fixed, unfound quote -> line null', async () => {
    const a = fakeLlm({
      [label('anthropic')]: {
        findings: [finding({ line: 2 }), finding({ quote: 'not anywhere in the spec' })],
      },
    });
    const r = await reviewRules(spec, set, [a]);
    expect(r.findings.map((f) => [f.line, f.citedLine])).toEqual([
      [1, 2],
      [null, 1],
    ]);
    expect(a.calls[0]!.system).toContain('"quote"');
  });

  it('drops findings for unknown rule ids', async () => {
    const a = fakeLlm({ [label('anthropic')]: { findings: [finding(), finding({ ruleId: 'R-pay-999' })] } });
    const r = await reviewRules(spec, set, [a]);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.ruleId).toBe('R-pay-001');
  });

  it('drops null-ruleId findings unless problem is missing', async () => {
    const a = fakeLlm({
      [label('anthropic')]: {
        findings: [finding({ ruleId: null, problem: 'vacuous' }), finding({ ruleId: null, problem: 'missing' })],
      },
    });
    const r = await reviewRules(spec, set, [a]);
    expect(r.findings.map((f) => f.problem)).toEqual(['missing']);
  });

  it('keeps a missing finding with an existing id, drops one with an unknown id', async () => {
    const a = fakeLlm({
      [label('anthropic')]: {
        findings: [finding({ problem: 'missing' }), finding({ problem: 'missing', ruleId: 'R-pay-404' })],
      },
    });
    const r = await reviewRules(spec, set, [a]);
    expect(r.findings.map((f) => f.ruleId)).toEqual(['R-pay-001']);
  });

  it('reviewer LlmError -> skipped entry, other reviewer findings kept', async () => {
    const a = fakeLlm({ [label('anthropic')]: new LlmError('boom') });
    const g = fakeLlm({ [label('google')]: { findings: [finding()] } }, { vendor: 'google', model: 'g' });
    const r = await reviewRules(spec, set, [a, g]);
    expect(r.findings).toHaveLength(1);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toContain('anthropic');
    expect(r.skipped[0]).toContain('boom');
  });

  it('CostCeilingError propagates', async () => {
    const a = fakeLlm({ [label('anthropic')]: new CostCeilingError(5, 5) });
    await expect(reviewRules(spec, set, [a])).rejects.toBeInstanceOf(CostCeilingError);
  });
});

describe('defaultReviewers', () => {
  it('no GEMINI_API_KEY -> only Claude, exact skipped message', () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const config = { model: 'claude-opus-5-5', effort: 'high', prices: {}, geminiModel: 'g', llmBackend: 'claude-code' } as unknown as Config;
      const r = defaultReviewers(config, new CostMeter('.', 5));
      expect(r.reviewers).toHaveLength(1);
      expect(r.reviewers[0]!.vendor).toBe('anthropic');
      expect(r.skipped).toEqual(['cross-vendor review skipped: GEMINI_API_KEY not set']);
    } finally {
      if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
  });
});
