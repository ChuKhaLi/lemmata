import { describe, it, expect } from 'vitest';
import { RuleSetSchema, defaultTargetLevel } from '../../src/rules/schema.js';

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'R-demo-001',
  statement: 'Refund must not exceed the paid amount',
  source: { file: 'spec.md', line: 3 },
  kind: 'limit',
  criticality: 'money',
  pinned: { max: 100 },
  witness: null,
  ...over,
});
const set = (rules: unknown[]) => ({ spec: 'spec.md', specId: 'demo', rules });

describe('RuleSetSchema', () => {
  it('parses a valid rule set', () => {
    const r = RuleSetSchema.parse(set([rule()]));
    expect(r.rules[0]!.kind).toBe('limit');
    expect(r.rules[0]!.criticality).toBe('money');
  });
  it('rejects duplicate ids', () => {
    const res = RuleSetSchema.safeParse(set([rule(), rule()]));
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error!.issues)).toContain('R-demo-001');
  });
  it('rejects bad id format', () => {
    expect(RuleSetSchema.safeParse(set([rule({ id: 'rule1' })])).success).toBe(false);
  });
  it('fills default target_level', () => {
    const n = RuleSetSchema.parse(set([rule({ criticality: 'normal' })]));
    const s = RuleSetSchema.parse(set([rule({ criticality: 'security' })]));
    expect(n.rules[0]!.target_level).toBe('L2');
    expect(s.rules[0]!.target_level).toBe('L3');
    expect(defaultTargetLevel('money')).toBe('L3');
  });
  it.each(['L0', 'L1'])('rejects target_level %s (below L2)', (lvl) => {
    const res = RuleSetSchema.safeParse(set([rule({ target_level: lvl })]));
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error!.issues)).toContain('L2 or higher');
  });
  it('accepts explicit target_level L2 and L4', () => {
    expect(RuleSetSchema.safeParse(set([rule({ target_level: 'L2' })])).success).toBe(true);
    expect(RuleSetSchema.safeParse(set([rule({ target_level: 'L4' })])).success).toBe(true);
  });
  it.each(['demo', 'a', 'checkout-v2', 'x.y_z', '0abc'])('accepts specId %j', (specId) => {
    expect(RuleSetSchema.safeParse({ ...set([rule()]), specId }).success).toBe(true);
  });
  it.each(['', '../evil', 'a/b', 'a' + String.fromCharCode(92) + 'b', 'a..b', 'Demo', '-x', '.hidden', 'a b'])(
    'rejects specId %j',
    (specId) => {
      expect(RuleSetSchema.safeParse({ ...set([rule()]), specId }).success).toBe(false);
    },
  );
});
