import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditSpec } from '../../src/init/audit.js';
import { loadConfig } from '../../src/config.js';
import type { Config } from '../../src/config.js';
import type { Rule } from '../../src/rules/schema.js';
import type { PlanDoc, SpecDoc } from '../../src/specs/types.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const SPEC_PATH = 'docs/superpowers/specs/2026-02-01-cap-design.md';
const PLAN_PATH = 'docs/superpowers/plans/2026-02-01-cap.md';

const rule = (id: string): Rule =>
  ({
    id,
    statement: 'A call returns at most 36 covers.',
    source: { file: SPEC_PATH, line: 5 },
    kind: 'invariant',
    criticality: 'high',
    pinned: { limit: 36 },
    target_level: 'L1',
    witness: null,
  }) as Rule;

let root: string;
let spec: SpecDoc;
let plan: PlanDoc;
let config: Config;

const lines = (p: string): string[] =>
  readFileSync(join(root, p), 'utf8')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'sp-init-'));
  cpSync(join(__dirname, '../fixtures/init-repo'), root, { recursive: true, filter: skipTempFiles });
  spec = { path: SPEC_PATH, specId: 'cap', lines: lines(SPEC_PATH) };
  plan = { path: PLAN_PATH, specPath: SPEC_PATH, lines: lines(PLAN_PATH) };
  config = await loadConfig(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const noPick = { 'init-files:cap': { files: [] } };
const violated = (over: Record<string, unknown> = {}) => ({
  results: [
    {
      ruleId: 'R1',
      verdict: 'violated',
      file: 'src/cap.ts',
      line: 2,
      quote: 'COVER_LIMIT = 40',
      explanation: 'limit is 40',
      ...over,
    },
  ],
});
const run = (llm: ReturnType<typeof fakeLlm>, rules = [rule('R1')], cfg = config) =>
  auditSpec({ root, spec, rules, plans: [plan], llm, config: cfg });

describe('auditSpec', () => {
  it('locates a violation at its real file:line', async () => {
    const llm = fakeLlm({ ...noPick, 'init-audit:cap': violated() });
    const r = await run(llm);
    expect(r.findings).toEqual([{ ruleId: 'R1', verdict: 'violated', file: 'src/cap.ts', line: 2, explanation: 'limit is 40' }]);
  });

  it('corrects a wrong line within +-5', async () => {
    const llm = fakeLlm({ ...noPick, 'init-audit:cap': violated({ line: 5 }) });
    expect((await run(llm)).findings[0]).toMatchObject({ verdict: 'violated', line: 2 });
  });

  it('marks a missing quote or unsent file as unverified', async () => {
    for (const over of [{ quote: 'COVER_LIMIT = 99' }, { file: 'src/other.ts' }, { file: 'src/ghost.ts' }]) {
      const llm = fakeLlm({ ...noPick, 'init-audit:cap': violated(over) });
      const f = (await run(llm)).findings[0]!;
      expect(f).toMatchObject({ verdict: 'unverified', file: null, line: null });
      expect(f.explanation.startsWith('(quote not found in code)')).toBe(true);
    }
  });

  it('gives an omitted rule an unclear finding', async () => {
    const llm = fakeLlm({ ...noPick, 'init-audit:cap': { results: [] } });
    expect((await run(llm)).findings).toEqual([
      { ruleId: 'R1', verdict: 'unclear', file: null, line: null, explanation: 'no verdict returned' },
    ]);
  });

  it('adds picked extra files, ignoring unknown paths', async () => {
    const llm = fakeLlm({ 'init-files:cap': { files: ['src/other.ts', 'src/nope.ts'] }, 'init-audit:cap': { results: [] } });
    const r = await run(llm);
    expect(r.files).toContain('src/other.ts');
    expect(r.files).not.toContain('src/nope.ts');
  });

  it('with extraFiles 0 makes no pick call and adds nothing', async () => {
    const llm = fakeLlm({ 'init-audit:cap': { results: [] } });
    const r = await run(llm, [rule('R1')], { ...config, init: { ...config.init, extraFiles: 0 } });
    expect(llm.calls.map((c) => c.label)).toEqual(['init-audit:cap']);
    expect(r.files).toEqual(['src/cap.ts']);
  });

  it('skips a file larger than maxBytes', async () => {
    const llm = fakeLlm(noPick);
    const r = await run(llm, [rule('R1')], { ...config, init: { ...config.init, maxBytes: 20 } });
    expect(r.skipped).toContainEqual({ path: 'src/cap.ts', reason: 'too-large' });
    expect(r.findings[0]!.verdict).toBe('unclear');
    expect(llm.calls.some((c) => c.label.startsWith('init-audit'))).toBe(false);
  });

  it('never sends a test file even when a plan names one', async () => {
    writeFileSync(join(root, 'src/cap.test.ts'), 'expect(COVER_LIMIT).toBe(40);\n');
    const llm = fakeLlm({ ...noPick, 'init-audit:cap': { results: [] } });
    const r = await run(llm);
    expect(r.files).not.toContain('src/cap.test.ts');
    expect(r.skipped).toContainEqual({ path: 'src/cap.test.ts', reason: 'not-source' });
    expect(llm.calls.every((c) => !c.user.includes('cap.test.ts'))).toBe(true);
  });
});

describe('auditSpec merge (satisfied vs unverified)', () => {
  const sat = { ruleId: 'R1', verdict: 'satisfied', file: 'src/cap.ts', line: 2, quote: 'COVER_LIMIT = 40', explanation: 'fine' };
  const badViolated = { ruleId: 'R1', verdict: 'violated', file: 'src/cap.ts', line: 2, quote: 'COVER_LIMIT = 99', explanation: 'bad' };
  const nf = { ruleId: 'R1', verdict: 'not-found', file: null, line: null, quote: null, explanation: 'n/a' };

  it('keeps a satisfied and an unverified finding from one chunk', async () => {
    const llm = fakeLlm({ ...noPick, 'init-audit:cap': { results: [sat, badViolated] } });
    const f = (await run(llm)).findings;
    expect(f.map((x) => x.verdict).sort()).toEqual(['satisfied', 'unverified']);
  });

  it('a satisfied alone stays satisfied', async () => {
    const llm = fakeLlm({ ...noPick, 'init-audit:cap': { results: [sat, nf] } });
    expect((await run(llm)).findings.map((x) => x.verdict)).toEqual(['satisfied']);
  });
});

describe('auditSpec map + rule batches', () => {
  const sizeOf = (p: string): number => readFileSync(join(root, p)).length;
  const res = (ruleId: string, verdict = 'not-found') => ({ ruleId, verdict, file: null, line: null, quote: null, explanation: 'n/a' });
  const pickOther = { 'init-files:cap': { files: ['src/other.ts'] } };
  const tight = () => ({ ...config, init: { ...config.init, maxBytes: Math.max(sizeOf('src/cap.ts'), sizeOf('src/other.ts')) + 1 } });
  const auditCalls = (llm: ReturnType<typeof fakeLlm>) => llm.calls.filter((c) => c.label.startsWith('init-audit'));

  it('two rules mapped to disjoint files that do not fit together get two audit calls', async () => {
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': {
        rules: [
          { ruleId: 'R1', files: ['src/cap.ts'] },
          { ruleId: 'R2', files: ['src/other.ts'] },
        ],
      },
      'init-audit:cap': violated(),
      'init-audit:cap#2': { results: [res('R2', 'unclear')] },
    });
    const r = await run(llm, [rule('R1'), rule('R2')], tight());
    expect(llm.calls.map((c) => c.label)).toEqual(['init-files:cap', 'init-map:cap', 'init-audit:cap', 'init-audit:cap#2']);
    const [a, b] = auditCalls(llm);
    expect(a!.user).toContain('R1 ');
    expect(a!.user).not.toContain('R2 ');
    expect(a!.user).toContain('=== src/cap.ts ===');
    expect(a!.user).not.toContain('=== src/other.ts ===');
    expect(b!.user).toContain('R2 ');
    expect(b!.user).not.toContain('R1 ');
    expect(b!.user).toContain('=== src/other.ts ===');
    expect(b!.user).not.toContain('=== src/cap.ts ===');
    expect(r.findings.map((f) => [f.ruleId, f.verdict])).toEqual([
      ['R1', 'violated'],
      ['R2', 'unclear'],
    ]);
  });

  it('a rule mapped to two files gets ONE call containing both', async () => {
    const both = sizeOf('src/cap.ts') + sizeOf('src/other.ts');
    // 41 rules force the map call even though everything fits (the small-case shortcut needs <= 40)
    const many = Array.from({ length: 41 }, (_, i) => rule(`R${i + 1}`));
    const noFiles = many.slice(1).map((m) => ({ ruleId: m.id, files: [] as string[] }));
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': { rules: [{ ruleId: 'R1', files: ['src/other.ts', 'src/cap.ts'] }, ...noFiles] },
      'init-audit:cap': violated(),
    });
    const r = await run(llm, many, { ...config, init: { ...config.init, maxBytes: both + 1 } });
    expect(auditCalls(llm)).toHaveLength(1);
    expect(auditCalls(llm)[0]!.user).toContain('=== src/cap.ts ===');
    expect(auditCalls(llm)[0]!.user).toContain('=== src/other.ts ===');
    expect(r.findings[0]).toMatchObject({ ruleId: 'R1', verdict: 'violated' });
  });

  it('drops unknown paths and rule ids; a rule without files is not-found with no audit mention', async () => {
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': {
        rules: [
          { ruleId: 'R1', files: ['src/cap.ts', 'src/ghost.ts', 'README.md'] },
          { ruleId: 'RX', files: ['src/other.ts'] },
          { ruleId: 'R2', files: ['src/nope.ts'] },
          { ruleId: 'R3', files: [] },
        ],
      },
      'init-audit:cap': violated(),
    });
    const r = await run(llm, [rule('R1'), rule('R2'), rule('R3')], { ...tight(), init: { ...tight().init, extraFiles: 5 } });
    expect(auditCalls(llm)).toHaveLength(1);
    const u = auditCalls(llm)[0]!.user;
    expect(u).toContain('R1 ');
    expect(u).not.toContain('R2 ');
    expect(u).not.toContain('R3 ');
    expect(u).not.toContain('ghost');
    expect(u).not.toContain('src/other.ts');
    const nf = { verdict: 'not-found', file: null, line: null, explanation: 'no file was mapped to this rule' };
    expect(r.findings.slice(1)).toEqual([
      { ruleId: 'R2', ...nf },
      { ruleId: 'R3', ...nf },
    ]);
  });

  it('keeps the first fitting files of an over-budget rule and skips the rest', async () => {
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': { rules: [{ ruleId: 'R1', files: ['src/other.ts', 'src/cap.ts'] }] },
      'init-audit:cap': { results: [res('R1')] },
    });
    const r = await run(llm, [rule('R1')], tight());
    const u = auditCalls(llm)[0]!.user;
    expect(u).toContain('=== src/other.ts ===');
    expect(u).not.toContain('=== src/cap.ts ===');
    expect(r.skipped).toContainEqual({ path: 'src/cap.ts', reason: 'over-budget' });
    expect(r.files).toEqual(['src/other.ts']);
  });

  it('skips the map call when everything fits and there are at most 40 rules', async () => {
    const llm = fakeLlm({ ...pickOther, 'init-audit:cap': { results: [] } });
    await run(llm, [rule('R1'), rule('R2')]);
    expect(llm.calls.map((c) => c.label)).toEqual(['init-files:cap', 'init-audit:cap']);
  });

  it('the map prompt lists rules, file sizes and declared names', async () => {
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': { rules: [{ ruleId: 'R1', files: ['src/cap.ts'] }] },
      'init-audit:cap': { results: [] },
    });
    await run(llm, [rule('R1')], tight());
    const m = llm.calls.find((c) => c.label === 'init-map:cap')!;
    expect(m.user).toContain('R1 ');
    expect(m.user).toContain('src/cap.ts');
    expect(m.user).toContain('COVER_LIMIT');
    expect(m.user).toContain(`${sizeOf('src/cap.ts')} bytes`);
  });
});

describe('audit prompt', () => {
  it('demands counterexamples before satisfied', async () => {
    const { INIT_AUDIT_SYSTEM } = await import('../../src/init/prompt.js');
    for (const s of ['counterexample', 'fallback', 'silent', 'free text', 'AI output', 'every path', 'happy path', 'unclear', 'missing file']) {
      expect(INIT_AUDIT_SYSTEM.toLowerCase()).toContain(s.toLowerCase());
    }
  });
});

describe('auditSpec map gaps and caveats', () => {
  const sizeOf = (p: string): number => readFileSync(join(root, p)).length;
  const res = (ruleId: string, verdict = 'not-found') => ({ ruleId, verdict, file: null, line: null, quote: null, explanation: 'n/a' });
  const pickOther = { 'init-files:cap': { files: ['src/other.ts'] } };
  const tight = () => ({ ...config, init: { ...config.init, maxBytes: Math.max(sizeOf('src/cap.ts'), sizeOf('src/other.ts')) + 1 } });
  const auditCalls = (llm: ReturnType<typeof fakeLlm>) => llm.calls.filter((c) => c.label.startsWith('init-audit'));
  const filler = Array.from({ length: 39 }, (_, i) => rule(`Q${i}`));
  const fillerMap = filler.map((m) => ({ ruleId: m.id, files: [] as string[] }));
  const firstLine = (p: string): string => readFileSync(join(root, p), 'utf8').split('\n')[0]!.replace(/\r$/, '');

  it('a rule omitted from the map is audited against the plan files, not the picks', async () => {
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': { rules: [{ ruleId: 'R1', files: ['src/other.ts'] }] },
      'init-audit:cap': { results: [res('R1', 'unclear')] },
      'init-audit:cap#2': { results: [{ ...violated().results[0]!, ruleId: 'R2' }] },
    });
    const r = await run(llm, [rule('R1'), rule('R2')], tight());
    const second = auditCalls(llm)[1]!.user;
    expect(second).toContain('R2 ');
    expect(second).toContain('=== src/cap.ts ===');
    expect(second).not.toContain('=== src/other.ts ===');
    expect(r.findings[1]).toMatchObject({ ruleId: 'R2', verdict: 'violated' });
  });

  it('a rule omitted from the map with no loaded plan file is unclear', async () => {
    writeFileSync(join(root, 'src/cap.ts'), 'x'.repeat(5000));
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': { rules: [{ ruleId: 'R1', files: ['src/other.ts'] }, ...fillerMap] },
      'init-audit:cap': { results: [res('R1')] },
    });
    const r = await run(llm, [rule('R1'), rule('R2'), ...filler], { ...config, init: { ...config.init, maxBytes: sizeOf('src/other.ts') + 1 } });
    expect(r.findings[1]).toMatchObject({ ruleId: 'R2', verdict: 'unclear', explanation: 'the map returned nothing for this rule' });
  });

  it('a rule mapped to a too-large file notes it and cannot be satisfied', async () => {
    writeFileSync(join(root, 'src/cap.ts'), 'export const COVER_LIMIT = 40;\n' + '// pad\n'.repeat(500));
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': {
        rules: [
          { ruleId: 'R1', files: ['src/cap.ts', 'src/other.ts'] },
          { ruleId: 'R2', files: ['src/cap.ts'] },
          ...fillerMap,
        ],
      },
      'init-audit:cap': {
        results: [{ ruleId: 'R1', verdict: 'satisfied', file: 'src/other.ts', line: 1, quote: firstLine('src/other.ts'), explanation: 'ok' }],
      },
    });
    const r = await run(llm, [rule('R1'), rule('R2'), ...filler], { ...config, init: { ...config.init, maxBytes: sizeOf('src/other.ts') + 1 } });
    const map = llm.calls.find((c) => c.label === 'init-map:cap')!;
    expect(map.user).toContain('src/cap.ts');
    expect(map.user).toContain('too large, not sent');
    expect(r.findings[0]).toMatchObject({ ruleId: 'R1', verdict: 'unclear' });
    expect(r.findings[0]!.explanation).toContain('needs src/cap.ts (too-large, not audited)');
    expect(r.findings[1]).toMatchObject({ ruleId: 'R2', verdict: 'unclear' });
    expect(r.findings[1]!.explanation).toContain('needs src/cap.ts (too-large, not audited)');
  });

  it('a rule that lost files to the budget is told so and cannot be satisfied', async () => {
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': { rules: [{ ruleId: 'R1', files: ['src/other.ts', 'src/cap.ts'] }] },
      'init-audit:cap': {
        results: [{ ruleId: 'R1', verdict: 'satisfied', file: 'src/other.ts', line: 1, quote: firstLine('src/other.ts'), explanation: 'ok' }],
      },
    });
    const r = await run(llm, [rule('R1')], tight());
    expect(auditCalls(llm)[0]!.user).toContain('R1: files omitted for size: src/cap.ts');
    expect(auditCalls(llm)[0]!.user).toContain('answer unclear if the rule depends on them');
    expect(r.findings[0]).toMatchObject({ verdict: 'unclear', file: null, line: null });
    expect(r.findings[0]!.explanation).toContain('files omitted for size: src/cap.ts');
  });

  it('batches rules with overlapping files together', async () => {
    const both = sizeOf('src/cap.ts') + sizeOf('src/other.ts');
    const many = [rule('R1'), rule('R2'), ...Array.from({ length: 39 }, (_, i) => rule(`Q${i}`))];
    const noFiles = many.slice(2).map((m) => ({ ruleId: m.id, files: [] as string[] }));
    const llm = fakeLlm({
      ...pickOther,
      'init-map:cap': {
        rules: [
          { ruleId: 'R1', files: ['src/cap.ts', 'src/other.ts'] },
          { ruleId: 'R2', files: ['src/cap.ts'] },
          ...noFiles,
        ],
      },
      'init-audit:cap': { results: [res('R1'), res('R2')] },
    });
    await run(llm, many, { ...config, init: { ...config.init, maxBytes: both + 1 } });
    expect(auditCalls(llm)).toHaveLength(1);
    expect(auditCalls(llm)[0]!.user).toContain('R1 ');
    expect(auditCalls(llm)[0]!.user).toContain('R2 ');
  });

  it('three disjoint rules make a #3 call; out-of-batch citations and rules are handled', async () => {
    writeFileSync(join(root, 'src/third.ts'), `export const T = 1;
// ${'p'.repeat(120)}
`);
    const llm = fakeLlm({
      'init-files:cap': { files: ['src/other.ts', 'src/third.ts'] },
      'init-map:cap': {
        rules: [
          { ruleId: 'R1', files: ['src/cap.ts'] },
          { ruleId: 'R2', files: ['src/other.ts'] },
          { ruleId: 'R3', files: ['src/third.ts'] },
        ],
      },
      // batch 1 holds only R1: it cites a file outside its batch and also answers for R2
      'init-audit:cap': { results: [violated({ file: 'src/other.ts' }).results[0]!, { ...violated().results[0]!, ruleId: 'R2' }] },
      'init-audit:cap#2': { results: [res('R2', 'unclear')] },
      'init-audit:cap#3': { results: [res('R3', 'unclear')] },
    });
    const r = await run(llm, [rule('R1'), rule('R2'), rule('R3')], tight());
    expect(auditCalls(llm).map((c) => c.label)).toEqual(['init-audit:cap', 'init-audit:cap#2', 'init-audit:cap#3']);
    expect(r.findings[0]).toMatchObject({ ruleId: 'R1', verdict: 'unverified', file: null });
    expect(r.findings[1]).toMatchObject({ ruleId: 'R2', verdict: 'unclear' });
    expect(r.findings).toHaveLength(3);
  });
});
