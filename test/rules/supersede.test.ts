import { describe, expect, it } from 'vitest';
import { RuleSetSchema, type Rule, type RuleSet } from '../../src/rules/schema.js';
import { activeRules, isOlderSpec, isSuperseded, specDate, supersedeState } from '../../src/rules/supersede.js';

const rule = (id: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  statement: 's',
  source: { file: 'x.md', line: 1 },
  kind: 'behavior',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...extra,
});
const set = (specId: string, rules: Rule[]): RuleSet => ({ spec: `docs/${specId}.md`, specId, rules });
const by = (...rules: string[]) => ({ supersededBy: { rules, reason: 'replaced' } });

describe('specDate', () => {
  it('reads the date from the file name', () => {
    expect(specDate('docs/superpowers/specs/2026-12-13-x-design.md')).toBe('2026-12-13');
  });
  it('is null without a date', () => {
    expect(specDate('docs/x-design.md')).toBeNull();
  });
  it('reads only a date at the start of the file name', () => {
    expect(specDate('docs/superpowers/specs/fix-2026-01-01-design.md')).toBeNull();
    expect(specDate('docs/2026-01-01/x-design.md')).toBeNull();
    expect(specDate('docs\\specs\\2026-01-01-x-design.md')).toBe('2026-01-01');
  });
});

describe('isOlderSpec', () => {
  it('is true only when both are dated and the first is earlier', () => {
    expect(isOlderSpec('specs/2026-12-01-a.md', 'specs/2026-12-13-b.md')).toBe(true);
    expect(isOlderSpec('specs/2026-12-13-a.md', 'specs/2026-12-13-b.md')).toBe(false);
    expect(isOlderSpec('specs/2026-12-13-a.md', 'specs/2026-12-01-b.md')).toBe(false);
    expect(isOlderSpec('specs/a.md', 'specs/2026-12-13-b.md')).toBe(false);
    expect(isOlderSpec('specs/2026-12-01-a.md', 'specs/b.md')).toBe(false);
  });
});

describe('supersedeState', () => {
  it('marks a rule superseded when every replacement exists', () => {
    const a = set('a', [rule('R-a-001', by('R-b-001'))]);
    const b = set('b', [rule('R-b-001')]);
    const st = supersedeState([a, b]);
    expect(st.superseded.size).toBe(1);
    expect(isSuperseded(st, 'a', 'R-a-001')).toBe(true);
    expect(isSuperseded(st, 'b', 'R-b-001')).toBe(false);
    expect(st.dangling.size).toBe(0);
    expect(activeRules(a, st)).toEqual([]);
    expect(activeRules(b, st).map((r) => r.id)).toEqual(['R-b-001']);
  });

  it('marks a rule dangling when a replacement is absent', () => {
    const a = set('a', [rule('R-a-001', by('R-b-001'))]);
    const st = supersedeState([a]);
    expect(st.dangling.size).toBe(1);
    expect(isSuperseded(st, 'a', 'R-a-001')).toBe(false);
    expect(st.superseded.size).toBe(0);
    expect(activeRules(a, st).map((r) => r.id)).toEqual(['R-a-001']);
  });

  it('follows a chain', () => {
    const sets = [
      set('a', [rule('R-a-001', by('R-b-001'))]),
      set('b', [rule('R-b-001', by('R-c-001'))]),
      set('c', [rule('R-c-001')]),
    ];
    const st = supersedeState(sets);
    expect(st.superseded.size).toBe(2);
    expect(isSuperseded(st, 'a', 'R-a-001') && isSuperseded(st, 'b', 'R-b-001')).toBe(true);
  });

  it('a marker affects only the rule in its own set, not a rule of another set with the same id', () => {
    const locked = set('a', [rule('R-a-001')]);
    const reuse = set('z', [rule('R-a-001', by('R-b-001'))]);
    const b = set('b', [rule('R-b-001')]);
    const st = supersedeState([locked, reuse, b]);
    expect(isSuperseded(st, 'z', 'R-a-001')).toBe(true);
    expect(isSuperseded(st, 'a', 'R-a-001')).toBe(false);
    expect(activeRules(locked, st).map((r) => r.id)).toEqual(['R-a-001']);
    expect(activeRules(reuse, st)).toEqual([]);
  });
});

describe('RuleSetSchema supersededBy', () => {
  const parse = (supersededBy: unknown) =>
    RuleSetSchema.safeParse({ spec: 'x.md', specId: 'x', rules: [{ ...rule('R-x-001'), supersededBy }] });
  it('accepts a marker', () => {
    const r = parse({ rules: ['R-y-001'], reason: 'why' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.rules[0]!.supersededBy).toEqual({ rules: ['R-y-001'], reason: 'why' });
  });
  it('rejects empty rules and a malformed id', () => {
    expect(parse({ rules: [], reason: 'why' }).success).toBe(false);
    expect(parse({ rules: ['nope'], reason: 'why' }).success).toBe(false);
  });
});
