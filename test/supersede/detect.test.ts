import { describe, expect, it } from 'vitest';
import { detectSuperseded, type Candidate } from '../../src/supersede/detect.js';
import type { Rule } from '../../src/rules/schema.js';
import type { SpecDoc } from '../../src/specs/types.js';
import { fakeLlm } from '../helpers/fakeLlm.js';

const rule = (id: string, statement: string, o: Partial<Rule> = {}): Rule => ({
  id,
  statement,
  source: { file: 'a.md', line: 1 },
  kind: 'limit',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...o,
});
const spec: SpecDoc = { path: 'docs/superpowers/specs/2026-02-01-cap-v2-design.md', specId: 'cap-v2', lines: ['x'] };
const newRules = [rule('R-cap-v2-001', 'Covers must be at most 50 per call', { pinned: { limit: 50 } })];
const older: Candidate[] = [
  {
    specId: 'cap',
    specPath: 'docs/superpowers/specs/2026-01-02-cap-design.md',
    rules: [rule('R-cap-001', 'Covers must be at most 36 per call', { pinned: { limit: 36 } }), rule('R-cap-002', 'Refunds must never exceed payment')],
  },
];
const label = 'supersede:cap-v2';
const ans = (o: Partial<{ oldId: string; newIds: string[]; kind: 'full' | 'partial'; reason: string }> = {}) => ({
  oldId: 'R-cap-001',
  newIds: ['R-cap-v2-001'],
  kind: 'full' as const,
  reason: 'limit raised',
  ...o,
});

describe('detectSuperseded', () => {
  it('turns a full answer into a proposal', async () => {
    const llm = fakeLlm({ [label]: { answers: [ans()] } });
    const r = await detectSuperseded(spec, newRules, older, llm);
    expect(r.proposals).toEqual([{ rule: 'R-cap-001', by: ['R-cap-v2-001'], reason: 'limit raised' }]);
    expect(r.partial).toEqual([]);
    expect(r.problems).toEqual([]);
  });

  it('turns a partial answer into a note only', async () => {
    const llm = fakeLlm({ [label]: { answers: [ans({ kind: 'partial' })] } });
    const r = await detectSuperseded(spec, newRules, older, llm);
    expect(r.proposals).toEqual([]);
    expect(r.partial).toEqual([{ rule: 'R-cap-001', by: ['R-cap-v2-001'], reason: 'limit raised' }]);
  });

  it('drops unknown ids and empty newIds, naming each', async () => {
    const llm = fakeLlm({
      [label]: { answers: [ans({ oldId: 'R-ghost-001' }), ans({ newIds: ['R-cap-v2-099'] }), ans({ newIds: [] }), ans({ oldId: 'R-cap-002' })] },
    });
    const r = await detectSuperseded(spec, newRules, older, llm);
    expect(r.proposals).toEqual([{ rule: 'R-cap-002', by: ['R-cap-v2-001'], reason: 'limit raised' }]);
    expect(r.problems).toHaveLength(3);
    expect(r.problems[0]).toContain('R-ghost-001');
    expect(r.problems[1]).toContain('R-cap-v2-099');
    expect(r.problems[2]).toContain('R-cap-001');
  });

  it('merges two answers for the same old rule', async () => {
    const two = [...newRules, rule('R-cap-v2-002', 'Another')];
    const llm = fakeLlm({
      [label]: { answers: [ans(), ans({ newIds: ['R-cap-v2-002', 'R-cap-v2-001'], reason: 'second' })] },
    });
    const r = await detectSuperseded(spec, two, older, llm);
    expect(r.proposals).toHaveLength(1);
    expect(r.proposals[0]!.by).toEqual(['R-cap-v2-001', 'R-cap-v2-002']);
    expect(r.proposals[0]!.reason).toBe('limit raised');
  });

  it('drops an answer mixing a valid and an unknown new id', async () => {
    const llm = fakeLlm({ [label]: { answers: [ans({ newIds: ['R-cap-v2-001', 'R-cap-v2-077'] })] } });
    const r = await detectSuperseded(spec, newRules, older, llm);
    expect(r.proposals).toEqual([]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('R-cap-v2-077');
  });

  it('lets full win over partial for the same old rule', async () => {
    const llm = fakeLlm({ [label]: { answers: [ans({ kind: 'partial' }), ans()] } });
    const r = await detectSuperseded(spec, newRules, older, llm);
    expect(r.proposals).toHaveLength(1);
    expect(r.partial).toEqual([]);
  });

  it('makes one call for several older specs', async () => {
    const other: Candidate = { specId: 'pay', specPath: 'docs/specs/2026-01-05-pay-design.md', rules: [rule('R-pay-001', 'Pay within 5 days')] };
    const llm = fakeLlm({ [label]: { answers: [ans({ oldId: 'R-pay-001' })] } });
    const r = await detectSuperseded(spec, newRules, [older[0]!, other], llm);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.label).toBe('supersede:cap-v2');
    const user = llm.calls[0]!.user;
    expect(user).toContain(older[0]!.specPath);
    expect(user).toContain(other.specPath);
    expect(user).toContain('R-cap-001');
    expect(user).toContain('R-pay-001: Pay within 5 days');
    expect(r.proposals.map((p) => p.rule)).toEqual(['R-pay-001']);
  });

  it('does not call the model without candidates', async () => {
    const llm = fakeLlm({});
    const r = await detectSuperseded(spec, newRules, [], llm);
    expect(r).toEqual({ proposals: [], partial: [], problems: [] });
    expect(llm.calls.length).toBe(0);
    const empty = await detectSuperseded(spec, newRules, [{ ...older[0]!, rules: [] }], llm);
    expect(empty.proposals).toEqual([]);
    expect(llm.calls.length).toBe(0);
  });

  it('shows statements and pinned values', async () => {
    const llm = fakeLlm({ [label]: { answers: [] } });
    await detectSuperseded(spec, newRules, older, llm);
    const user = llm.calls[0]!.user;
    expect(user).toContain('R-cap-001: Covers must be at most 36 per call');
    expect(user).toContain('limit=36');
    expect(user).toContain('R-cap-v2-001: Covers must be at most 50 per call');
    expect(user).toContain('limit=50');
  });

  it('tells the model a rename alone is not a partial change, unless the old rule pins the renamed text or path', async () => {
    const llm = fakeLlm({ [label]: { answers: [] } });
    await detectSuperseded(spec, newRules, older, llm);
    const system = llm.calls[0]!.system;
    expect(system).toMatch(/only renames something the old rule mentions \(a program name, command name or file path\)/);
    expect(system).toMatch(/is not a partial change/);
    expect(system).toMatch(/exact user-visible text or a file path that the rename changes/);
    expect(system).toContain('run specproof verify --cache first');
    expect(system).toContain('answer "partial" (or "full" when the old rule is only about that name or text)');
  });

  it('sends every candidate rule: a rule whose marker dangles is active and may be proposed again', async () => {
    const dangling = rule('R-cap-003', 'Dangling rule', { supersededBy: { rules: ['R-gone-001'], reason: 'r' } });
    const llm = fakeLlm({ [label]: { answers: [ans({ oldId: 'R-cap-003' })] } });
    const r = await detectSuperseded(spec, newRules, [{ ...older[0]!, rules: [...older[0]!.rules, dangling] }], llm);
    expect(llm.calls[0]!.user).toContain('R-cap-003: Dangling rule');
    expect(r.proposals).toEqual([{ rule: 'R-cap-003', by: ['R-cap-v2-001'], reason: 'limit raised' }]);
    expect(r.problems).toEqual([]);
  });

  it.each([[''], ['  ']])('drops an answer with an empty reason (%j), naming it', async (reason) => {
    const llm = fakeLlm({ [label]: { answers: [ans({ reason }), ans({ oldId: 'R-cap-002', kind: 'partial', reason })] } });
    const r = await detectSuperseded(spec, newRules, older, llm);
    expect(r.proposals).toEqual([]);
    expect(r.partial).toEqual([]);
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toContain('R-cap-001');
    expect(r.problems[0]).toContain('no reason');
    expect(r.problems[1]).toContain('R-cap-002');
  });
});
