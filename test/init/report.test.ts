import { describe, it, expect } from 'vitest';
import type { Config } from '../../src/config.js';
import type { Rule } from '../../src/rules/schema.js';
import type { SpecDoc } from '../../src/specs/types.js';
import type { AuditFinding } from '../../src/init/audit.js';
import {
  ExpectSchema,
  colorOfFinding,
  renderInitReport,
  renderInitSummary,
  scoreExpect,
  type InitSpecResult,
} from '../../src/init/report.js';

const config = { blockOn: ['money', 'security', 'data-loss'] } as Config;
const rule = (id: string, criticality: Rule['criticality']): Rule =>
  ({
    id,
    statement: 'A call returns at most 36 covers.',
    source: { file: 'docs/s.md', line: 5 },
    kind: 'invariant',
    criticality,
    pinned: { limit: 36 },
    target_level: 'L1',
    witness: null,
  }) as Rule;
const spec: SpecDoc = { path: 'docs/s.md', specId: 'cap', lines: [] };
const finding = (over: Partial<AuditFinding> = {}): AuditFinding => ({
  ruleId: 'R1',
  verdict: 'violated',
  file: 'src/cap.ts',
  line: 3,
  explanation: 'limit is 40',
  ...over,
});
const result = (
  findings: AuditFinding[],
  over: Partial<InitSpecResult> = {},
): InitSpecResult => ({
  spec,
  source: 'locked',
  rules: [rule('R1', 'normal' as Rule['criticality'])],
  audit: { findings, files: ['src/cap.ts'], skipped: [{ path: 'big.ts', reason: 'too-large' }] },
  costUsd: 0.12,
  ...over,
});

describe('colorOfFinding', () => {
  it('satisfied is always yellow, even for a blocking rule', () => {
    expect(colorOfFinding(finding({ verdict: 'satisfied' }), rule('R1', 'money'), config)).toBe('yellow');
  });
  it('violated is red for a blocking criticality', () => {
    expect(colorOfFinding(finding(), rule('R1', 'money'), config)).toBe('red');
  });
  it('violated is yellow for a non-blocking criticality', () => {
    expect(colorOfFinding(finding(), rule('R1', 'normal' as Rule['criticality']), config)).toBe('yellow');
  });
});

describe('renderInitReport', () => {
  it('renders file:line for a located finding and the header', () => {
    const out = renderInitReport(result([finding()]), config);
    expect(out).toContain('src/cap.ts:3');
    expect(out).toContain('docs/s.md');
    expect(out).toContain('0.12');
    expect(out).toContain('big.ts');
    expect(out).toContain('too-large');
  });
  it('renders a dash and the explanation for an unverified finding', () => {
    const out = renderInitReport(
      result([finding({ verdict: 'unverified', file: null, line: null, explanation: 'unverified: quote not found' })]),
      config,
    );
    expect(out).toContain('—');
    expect(out).toContain('unverified: quote not found');
  });
  it('lists extracted rules and points to lemmata lock', () => {
    const out = renderInitReport(result([finding()], { source: 'extracted' }), config);
    expect(out).toContain('A call returns at most 36 covers.');
    expect(out).toContain('lemmata lock');
  });
  it('does not show the lock note for locked rules', () => {
    expect(renderInitReport(result([finding()]), config)).not.toContain('lemmata lock');
  });
  it('marks a blocking violated finding red and a normal one yellow', () => {
    const red = renderInitReport(result([finding()], { rules: [rule('R1', 'money')] }), config);
    expect(red).toContain('🔴');
    const yellow = renderInitReport(result([finding()]), config);
    expect(yellow).toContain('🟡');
    expect(yellow).not.toContain('🔴');
  });
});

describe('renderInitSummary', () => {
  it('prints one line per spec with counts and source', () => {
    const r = result([
      finding(),
      finding({ ruleId: 'R2', verdict: 'not-found', file: null, line: null }),
      finding({ ruleId: 'R3', verdict: 'unclear' }),
      finding({ ruleId: 'R4', verdict: 'unverified' }),
      finding({ ruleId: 'R5', verdict: 'satisfied' }),
    ]);
    expect(renderInitSummary([r])).toContain(
      'cap: 1 violated, 1 not found, 2 unclear/unverified, 1 satisfied (rules: locked)',
    );
  });
});

describe('scoreExpect', () => {
  const expected = (lines: [number, number], extra: object[] = []) =>
    ExpectSchema.parse({
      deviations: [{ id: 'd1', spec: 'docs/s.md', file: 'src/cap.ts', lines }, ...extra],
    });
  it('is found by a violated finding within +3 lines', () => {
    expect(scoreExpect([result([finding({ line: 5 })])], expected([3, 3]))).toEqual({ found: ['d1'], missed: [] });
  });
  it('is missed outside the tolerance', () => {
    expect(scoreExpect([result([finding({ line: 7 })])], expected([3, 3]))).toEqual({ found: [], missed: ['d1'] });
  });
  it('is missed for satisfied or unverified findings', () => {
    for (const verdict of ['satisfied', 'unverified'] as const) {
      expect(scoreExpect([result([finding({ verdict })])], expected([3, 3])).missed).toEqual(['d1']);
    }
  });
  it('ignores findings of another spec', () => {
    const other = result([finding()], { spec: { ...spec, path: 'docs/other.md' } });
    expect(scoreExpect([other], expected([3, 3])).missed).toEqual(['d1']);
  });
  it('counts a shared id once when either entry is found', () => {
    const exp = ExpectSchema.parse({
      deviations: [
        { id: 'd2', spec: 'docs/s.md', file: 'src/a.ts', lines: [1, 1] },
        { id: 'd2', spec: 'docs/s.md', file: 'src/cap.ts', lines: [3, 3] },
      ],
    });
    expect(scoreExpect([result([finding()])], exp)).toEqual({ found: ['d2'], missed: [] });
  });
});
