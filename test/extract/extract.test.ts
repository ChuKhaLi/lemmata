import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { extractRules } from '../../src/extract/extract.js';
import { RuleSetSchema, type Rule, type RuleSet } from '../../src/rules/schema.js';
import type { SpecDoc } from '../../src/specs/types.js';
import type { Suite } from '../../src/suites.js';
import { fakeLlm } from '../helpers/fakeLlm.js';

const path = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const spec: SpecDoc = {
  path,
  specId: 'cover-cap',
  lines: readFileSync(`test/fixtures/sp-repo/${path}`, 'utf8').split('\n').map((l) => l.replace(/\r$/, '')),
};

type Out = {
  existingId: string | null;
  statement: string;
  quote: string;
  line: number;
  kind: string;
  criticality: string;
  witness: string;
  vague: { phrase: string; question: string }[];
};
const cap = (o: Partial<Out> = {}): Out => ({
  existingId: null,
  statement: 'The covers endpoint must create at most 36 covers per call',
  quote: 'creates at most 36 covers per call',
  line: 18,
  kind: 'limit',
  criticality: 'normal',
  witness: 'a request with 37 covers',
  vague: [],
  ...o,
});
const refund = (o: Partial<Out> = {}): Out => ({
  existingId: null,
  statement: 'A refund must never exceed the amount paid',
  quote: 'A refund must never exceed the amount the customer actually paid',
  line: 28,
  kind: 'limit',
  criticality: 'money',
  witness: 'a refund of 1001 cents on a 1000 cent payment',
  vague: [],
  ...o,
});
const run = (rules: Out[], existing: RuleSet | null = null) =>
  extractRules(spec, fakeLlm({ 'extract:cover-cap': { rules } }), existing);

const oldRule = (n: number, extra: Partial<Rule> = {}): Rule => ({
  id: `R-cover-cap-00${n}`,
  statement: 'old',
  source: { file: path, line: 1 },
  kind: 'limit',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...extra,
});
const existingSet = (rules: Rule[]): RuleSet => ({ spec: path, specId: 'cover-cap', rules });

describe('extractRules', () => {
  it('assigns sequential ids with the spec prefix', async () => {
    const r = await run([cap(), refund()]);
    expect(r.set.rules.map((x) => x.id)).toEqual(['R-cover-cap-001', 'R-cover-cap-002']);
    expect(r.set.spec).toBe(path);
    expect(r.set.specId).toBe('cover-cap');
  });

  it('carries a supersededBy marker onto the rule built from its prior', async () => {
    const supersededBy = { rules: ['R-other-001'], reason: 'replaced by the newer spec' };
    const r = await run([cap({ existingId: 'R-cover-cap-001' })], existingSet([oldRule(1, { supersededBy })]));
    expect(r.set.rules[0]!.supersededBy).toEqual(supersededBy);
  });

  it('fixes a line that is off by 2', async () => {
    const r = await run([refund({ line: 26 })]);
    expect(r.set.rules[0]!.source).toEqual({ file: path, line: 28 });
  });

  it('rejects a rule whose quote is not in the spec', async () => {
    const r = await run([cap({ quote: 'never appears anywhere in this document', statement: 'bogus' }), refund()]);
    expect(r.set.rules).toHaveLength(1);
    expect(r.set.rules[0]!.id).toBe('R-cover-cap-001');
    expect(r.rejected).toEqual([
      { statement: 'bogus', citedLine: 18, quote: 'never appears anywhere in this document', reason: 'quote-not-found' },
    ]);
  });

  it('vague phrase becomes TODO pin and an ambiguity', async () => {
    const q = 'What is the maximum time to fail?';
    const r = await run([
      cap({
        quote: 'should fail fast on malformed input',
        line: 23,
        vague: [{ phrase: 'fail fast', question: q }],
      }),
    ]);
    expect(r.set.rules[0]!.pinned).toEqual({ 'fail fast': 'TODO' });
    expect(r.ambiguities).toEqual([{ ruleId: r.set.rules[0]!.id, phrase: 'fail fast', question: q }]);
  });

  it('target_level defaults from criticality', async () => {
    const r = await run([refund(), cap()]);
    expect(r.set.rules.map((x) => x.target_level)).toEqual(['L3', 'L2']);
  });

  it('keeps existing id when existingId matches and continues after the highest number', async () => {
    const r = await run(
      [refund({ existingId: 'R-cover-cap-002' }), cap()],
      existingSet([oldRule(1), oldRule(2)]),
    );
    expect(r.set.rules.map((x) => x.id)).toEqual(['R-cover-cap-002', 'R-cover-cap-003']);
  });

  it('never reuses a retired number', async () => {
    const r = await run([cap()], existingSet([oldRule(1), oldRule(5)]));
    expect(r.set.rules[0]!.id).toBe('R-cover-cap-006');
  });

  it('never reuses a dropped top id: numbers after idHighWater and records the new high water', async () => {
    const r = await run([cap()], { ...existingSet([oldRule(1), oldRule(2)]), idHighWater: 3 });
    expect(r.set.rules[0]!.id).toBe('R-cover-cap-004');
    expect(r.set.idHighWater).toBe(4);
  });

  it('records idHighWater from existing ids when the set has none', async () => {
    const r = await run([cap({ existingId: 'R-cover-cap-002' })], existingSet([oldRule(1), oldRule(2)]));
    expect(r.set.idHighWater).toBe(2);
  });

  it('extraction prompt tells the model to copy a locked statement verbatim when the meaning is unchanged', async () => {
    const llm = fakeLlm({ 'extract:cover-cap': { rules: [] } });
    await extractRules(spec, llm, null);
    expect(llm.calls[0]!.system).toMatch(/copy the existing statement verbatim/i);
  });

  it('extraction prompt shows each existing rule its witness, so the model can copy it', async () => {
    const llm = fakeLlm({ 'extract:cover-cap': { rules: [] } });
    await extractRules(spec, llm, existingSet([oldRule(1, { witness: 'a request with 37 covers' }), oldRule(2)]));
    expect(llm.calls[0]!.user).toContain('R-cover-cap-001: old\n  witness: a request with 37 covers');
    expect(llm.calls[0]!.user).toMatch(/R-cover-cap-002: old\n(?!  witness)/);
  });

  it('unknown existingId gets a fresh id', async () => {
    const r = await run([cap({ existingId: 'R-cover-cap-099' })], existingSet([oldRule(1)]));
    expect(r.set.rules[0]!.id).toBe('R-cover-cap-002');
  });

  it('two rules claiming the same existingId: first keeps it, second gets a fresh id', async () => {
    const r = await run(
      [cap({ existingId: 'R-cover-cap-001' }), refund({ existingId: 'R-cover-cap-001' })],
      existingSet([oldRule(1)]),
    );
    expect(r.set.rules.map((x) => x.id)).toEqual(['R-cover-cap-001', 'R-cover-cap-002']);
  });

  it('existing pinned values are kept', async () => {
    const v = { phrase: 'fail fast', question: 'How fast?' };
    const r = await run(
      [cap({ existingId: 'R-cover-cap-001', vague: [v] })],
      existingSet([oldRule(1, { pinned: { 'fail fast': '200ms' } })]),
    );
    expect(r.set.rules[0]!.pinned).toEqual({ 'fail fast': '200ms' });
    expect(r.ambiguities).toEqual([]);
  });

  it('keeps the existing target_level when existingId matches', async () => {
    const r = await run(
      [cap({ existingId: 'R-cover-cap-001' }), refund({ existingId: 'R-cover-cap-002', criticality: 'normal' })],
      existingSet([oldRule(1, { target_level: 'L4' }), oldRule(2, { criticality: 'money', target_level: 'L3' })]),
    );
    expect(r.set.rules.map((x) => x.target_level)).toEqual(['L4', 'L3']);
    expect(r.set.rules[1]!.criticality).toBe('normal');
  });

  it('raising criticality lifts a lower kept target_level to the floor', async () => {
    const r = await run([cap({ existingId: 'R-cover-cap-001', criticality: 'money' })], existingSet([oldRule(1)]));
    expect(r.set.rules[0]!.target_level).toBe('L3');
  });

  it('reports existing rules the model omitted or whose quote was rejected as dropped', async () => {
    const r = await run(
      [cap({ existingId: 'R-cover-cap-001' }), refund({ existingId: 'R-cover-cap-002', quote: 'not in the spec at all' })],
      existingSet([oldRule(1), oldRule(2), oldRule(3)]),
    );
    expect(r.dropped).toEqual(['R-cover-cap-002', 'R-cover-cap-003']);
  });

  it('stores a prototype-like phrase as a normal own key, deduping ambiguities', async () => {
    const v = { phrase: 'constructor', question: 'q' };
    const r = await run([cap({ vague: [v, v, { phrase: '__proto__', question: 'p' }] })]);
    const pinned = r.set.rules[0]!.pinned;
    expect(Object.keys(pinned)).toEqual(['constructor', '__proto__']);
    expect(Object.getOwnPropertyDescriptor(pinned, 'constructor')!.value).toBe('TODO');
    expect(r.ambiguities.map((a) => a.phrase)).toEqual(['constructor', '__proto__']);
  });

  it('blank witness becomes null', async () => {
    const r = await run([cap({ witness: '   ' })]);
    expect(r.set.rules[0]!.witness).toBeNull();
  });

  it('output passes RuleSetSchema', async () => {
    const r = await run([cap(), refund()]);
    expect(RuleSetSchema.safeParse(r.set).success).toBe(true);
  });

  it('sends the numbered spec to the model under the extract label', async () => {
    const llm = fakeLlm({ 'extract:cover-cap': { rules: [] } });
    await extractRules(spec, llm, null);
    expect(llm.calls[0]!.label).toBe('extract:cover-cap');
    expect(llm.calls[0]!.user).toContain('18| A single call to the covers endpoint');
  });
});

describe('extraction prompt', () => {
  it('asks to keep enumerations and numbers, and to extract structure rules', async () => {
    const { EXTRACT_SYSTEM } = await import('../../src/extract/prompt.js');
    expect(EXTRACT_SYSTEM).toMatch(/every item of an enumeration/);
    expect(EXTRACT_SYSTEM).toMatch(/Never summarise a list/);
    expect(EXTRACT_SYSTEM).toMatch(/kind "structure"/);
    expect(EXTRACT_SYSTEM).toMatch(/keep every condition/i);
    expect(EXTRACT_SYSTEM).toMatch(/never turn a conditional requirement into an unconditional one/i);
  });

  it('reserves external-contract and global for things outside the repo, never its own routes or flags', async () => {
    const { EXTRACT_SYSTEM } = await import('../../src/extract/prompt.js');
    expect(EXTRACT_SYSTEM).toMatch(/kind "external-contract" only for .*outside this repository/i);
    expect(EXTRACT_SYSTEM).toMatch(/own (HTTP )?routes.*flags.*are "behavior"/i);
    expect(EXTRACT_SYSTEM).toMatch(/kind "global"/);
  });

  it('tells the model to copy a locked witness verbatim when the requirement is unchanged', async () => {
    const { EXTRACT_SYSTEM } = await import('../../src/extract/prompt.js');
    expect(EXTRACT_SYSTEM).toMatch(/copy the existing witness verbatim/i);
  });

  describe('suites', () => {
    const suite = (name: string, mutation: boolean, description = ''): Suite => ({
      name,
      evidenceDir: name === 'main' ? 'test/lemmata' : `test/${name}/lemmata`,
      runner: name === 'main' ? 'vitest' : 'angular',
      tsconfig: null,
      witness: mutation ? 'strict' : 'meta',
      description,
      mutation,
      trial: mutation,
    });
    const two = [suite('main', true, 'server rules'), suite('web', false, 'browser-side rules run by ng test')];
    const runWith = (rules: unknown[], suites: Suite[]) => {
      const llm = fakeLlm({ 'extract:cover-cap': { rules } });
      return extractRules(spec, llm, null, { suites }).then((r) => ({ r, llm }));
    };

    it('with two suites lists them in the prompt and accepts suite: web', async () => {
      const { r, llm } = await runWith([cap({ suite: 'web' } as Partial<Out>)], two);
      const user = (llm.calls[0] as { user: string }).user;
      expect(user).toContain('Test suites');
      expect(user).toContain('web: browser-side rules run by ng test');
      expect(r.set.rules[0]!.suite).toBe('web');
    });

    it('a web rule with security criticality gets L2; the same rule in main keeps L3', async () => {
      const { r } = await runWith(
        [cap({ criticality: 'security', suite: 'web' } as Partial<Out>), cap({ criticality: 'security' })],
        two,
      );
      expect(r.set.rules.map((x) => x.target_level)).toEqual(['L2', 'L3']);
      expect(r.set.rules[1]!.suite).toBeUndefined();
    });

    it('suite: main is stored as absent', async () => {
      const { r } = await runWith([cap({ suite: 'main' } as Partial<Out>)], two);
      expect(r.set.rules[0]!.suite).toBeUndefined();
    });

    it('with one suite there is no suite section and no suite on rules', async () => {
      const { r, llm } = await runWith([cap()], [suite('main', true)]);
      expect((llm.calls[0] as { user: string }).user).not.toContain('Test suites');
      expect(r.set.rules[0]!.suite).toBeUndefined();
      const schema = (llm.calls[0] as { schema: { safeParse(v: unknown): { success: boolean } } }).schema;
      expect(schema.safeParse({ rules: [cap({ suite: 'web' } as Partial<Out>)] }).success).toBe(true);
      expect(Object.keys((await extractRules(spec, fakeLlm({ 'extract:cover-cap': { rules: [cap({ suite: 'web' } as Partial<Out>)] } }), null)).set.rules[0]!)).not.toContain('suite');
    });

    it('an unknown suite falls back to main and a problem names it', async () => {
      const { r } = await runWith([cap({ suite: 'mobile' } as Partial<Out>)], two);
      expect(r.set.rules[0]!.suite).toBeUndefined();
      expect(r.problems.join('\n')).toContain('mobile');
    });

    it('the prompt carries the suite instruction', async () => {
      const { EXTRACT_SYSTEM } = await import('../../src/extract/prompt.js');
      expect(EXTRACT_SYSTEM).toContain(
        'When several test suites are listed, set "suite" to the one whose description fits how the rule can be checked; otherwise omit it.',
      );
    });
  });
});
