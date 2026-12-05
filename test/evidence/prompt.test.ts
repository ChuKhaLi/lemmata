import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_SURVIVORS_SYSTEM,
  EvidenceOutputSchema,
  evidenceUser,
  type EvidencePromptContext,
} from '../../src/evidence/prompt.js';
import type { SurvivorRecord } from '../../src/evidence/survivors.js';

const record: SurvivorRecord = {
  file: 'src/a.ts',
  line: 3,
  column: 10,
  endLine: 3,
  endColumn: 16,
  mutator: 'ConditionalExpression',
  replacement: 'true',
  original: 'x > 36',
  function: 'Cart.total',
  why: 'survived',
};

const base: EvidencePromptContext = {
  specId: 'demo',
  specDir: 'tests/lemmata/demo',
  rules: [
    {
      id: 'R-demo-001',
      statement: 'A cart caps at 36 clips.',
      source: { file: 'spec.md', line: 1 },
      kind: 'limit',
      criticality: 'normal',
      pinned: { max: 36 },
      target_level: 'L2',
      witness: null,
    },
  ],
  plans: [],
  declarations: new Map([['src/a.ts', 'export declare function total(): number;']]),
  helpers: new Map(),
  contract: null,
  wiring: [],
};

describe('evidence prompt survivors mode', () => {
  it('survivors mode adds the existing tests read-only and the numbered survivors', () => {
    const out = evidenceUser({
      ...base,
      survivors: {
        ruleId: 'R-demo-001',
        list: [{ id: 'S1', record }],
        existing: [{ path: 'R-demo-001.test.ts', content: "it('caps [R-demo-001]', () => {});" }],
      },
    });
    expect(out).toContain('S1 src/a.ts:3 in Cart.total [survived]: ConditionalExpression `x > 36` → `true`');
    expect(out).toContain('stay as they are');
    expect(out).toContain("--- R-demo-001.test.ts\nit('caps [R-demo-001]', () => {});");
  });

  it('without survivors the prompt is unchanged', () => {
    const out = evidenceUser(base);
    expect(out).not.toContain('Existing tests of');
    expect(out).not.toContain('Surviving mutants of');
    expect(out).toBe(
      [
        'Spec: demo',
        'Test files live in tests/lemmata/demo/ (so the repository root is "../../../" from a test file; e.g. src/a.ts is imported as "../../../src/a").',
        '',
        'Rules to write evidence for:',
        'R-demo-001 [kind: limit] [criticality: normal] [target_level: L2] A cart caps at 36 clips.',
        '  pinned: {"max":36}',
        '',
        'Plans:',
        '(none)',
        '',
        'Exported declarations of existing modules (no bodies):',
        '--- src/a.ts',
        'export declare function total(): number;',
        '',
        'Existing helpers in tests/lemmata/demo/helpers (declarations only; import them instead of duplicating):',
        '(none)',
        '',
        '',
        'Contract so far:',
        '(none)',
      ].join('\n'),
    );
  });

  it('the schema accepts notAboutRule and stays valid without it', () => {
    const ok = { files: [], contract: [], skipped: [] };
    expect(EvidenceOutputSchema.safeParse(ok).success).toBe(true);
    expect(
      EvidenceOutputSchema.safeParse({
        ...ok,
        notAboutRule: [{ ruleId: 'R-demo-001', survivor: 'S1', reason: 'equivalent mutant' }],
      }).success,
    ).toBe(true);
  });

  it('the survivors system text keeps the black-box rule', () => {
    expect(EVIDENCE_SURVIVORS_SYSTEM).toContain('because the rule would then be broken');
    expect(EVIDENCE_SURVIVORS_SYSTEM).toContain('notAboutRule');
    expect(EVIDENCE_SURVIVORS_SYSTEM).toContain('never assert something the rule does not require');
  });

  it('the survivors system text says the file is saved separately and must import what it uses', () => {
    expect(EVIDENCE_SURVIVORS_SYSTEM).not.toContain('merged');
    expect(EVIDENCE_SURVIVORS_SYSTEM).toContain('it is saved as a new file next to the existing ones');
    expect(EVIDENCE_SURVIVORS_SYSTEM).toContain('import everything it uses (do not rely on imports or locals of the existing files)');
  });

  it('the survivors system text allows no file when every survivor is in notAboutRule', () => {
    expect(EVIDENCE_SURVIVORS_SYSTEM).toContain(
      'If every listed survivor goes in "notAboutRule", return no file at all',
    );
  });
});
