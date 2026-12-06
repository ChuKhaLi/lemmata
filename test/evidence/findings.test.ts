import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { scanReachedModule, type Cheat } from '../../src/evidence/cheats.js';
import { matchFindings, normalizeFindingText, toBaseline } from '../../src/evidence/findings.js';

const mk = (file: string, line: number, text: string, code: Cheat['code'] = 'helper-registers-test'): Cheat => ({
  file,
  line,
  code,
  ruleIds: [],
  text,
});

describe('findings', () => {
  it('normalizes whitespace', () => {
    expect(normalizeFindingText('  it( "x" ,\t() => {} )  ')).toBe('it( "x" , () => {} )');
  });

  it('a moved line still matches', () => {
    const base = toBaseline([mk('a.ts', 3, 'it("x", () => {})')]);
    const r = matchFindings([mk('a.ts', 40, 'it("x",   () => {})')], base);
    expect(r.approved).toHaveLength(1);
    expect(r.fresh).toHaveLength(0);
  });

  it('a changed token is fresh', () => {
    const base = toBaseline([mk('a.ts', 3, 'it("x", () => {})')]);
    const r = matchFindings([mk('a.ts', 3, 'it("y", () => {})')], base);
    expect(r.approved).toHaveLength(0);
    expect(r.fresh).toHaveLength(1);
  });

  it('count matching: 2 approved, 3 present → 1 fresh (the last by line)', () => {
    const base = toBaseline([mk('a.ts', 1, 't()'), mk('a.ts', 2, 't()')]);
    const r = matchFindings([mk('a.ts', 30, 't()'), mk('a.ts', 10, 't()'), mk('a.ts', 20, 't()')], base);
    expect(r.approved.map((c) => c.line)).toEqual([10, 20]);
    expect(r.fresh.map((c) => c.line)).toEqual([30]);
  });

  it('toBaseline is sorted and counts duplicates', () => {
    const base = toBaseline([
      mk('b.ts', 1, 'x'),
      mk('a.ts', 5, 'y', 'source-map-comment'),
      mk('a.ts', 2, 'x'),
      mk('a.ts', 9, 'x'),
    ]);
    expect(base.map((b) => [b.file, b.code, b.count])).toEqual([
      ['a.ts', 'helper-registers-test', 2],
      ['a.ts', 'source-map-comment', 1],
      ['b.ts', 'helper-registers-test', 1],
    ]);
    expect(base[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(base[0]!.text).toBe('x');
  });

  it('a non-approvable code with a matching baseline entry stays fresh', () => {
    const f = mk('a.ts', 1, 'x', 'unscanned-evidence-file' as Cheat['code']);
    const base = [{ file: 'a.ts', code: f.code, hash: toBaseline([mk('a.ts', 1, 'x')])[0]!.hash, count: 1, text: 'x' }];
    const r = matchFindings([f], base);
    expect(r.approved).toHaveLength(0);
    expect(r.fresh).toHaveLength(1);
  });

  it('a finding without text stays fresh even if the baseline has the empty-text hash', () => {
    const noText: Cheat = { file: 'a.ts', line: 1, code: 'helper-registers-test', ruleIds: [] };
    const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const r = matchFindings([noText], [{ file: 'a.ts', code: 'helper-registers-test', hash: emptyHash, count: 1, text: '' }]);
    expect(r.approved).toHaveLength(0);
    expect(r.fresh).toHaveLength(1);
  });

  it('toBaseline drops non-approvable and text-less findings', () => {
    const noText: Cheat = { file: 'a.ts', line: 1, code: 'helper-registers-test', ruleIds: [] };
    const base = toBaseline([noText, mk('a.ts', 2, 'x', 'unscanned-evidence-file' as Cheat['code']), mk('a.ts', 3, 'ok')]);
    expect(base.map((b) => b.text)).toEqual(['ok']);
  });
});

describe('multi-line findings fingerprint the whole construct', () => {
  const MOD = (name: string, body: string, pad = '') =>
    `${pad}import { it } from 'vitest';\nexport const a = 1;\nit(\n  '${name}',\n  () => { ${body} },\n);\n`;
  const regs = (src: string) => scanReachedModule('src/x.ts', src).filter((c) => c.code === 'helper-registers-test');
  const base = toBaseline(regs(MOD('legit', 'expect(1).toBe(1);')));

  it('shows the first line with an ellipsis', () => {
    expect(base.map((b) => b.text)).toEqual(['it( …']);
  });

  it('editing the second line of an approved multi-line it() makes it fresh', () => {
    const r = matchFindings(regs(MOD('R-001 forged', 'expect(1).toBe(1);')), base);
    expect(r.fresh).toHaveLength(1);
    expect(r.approved).toHaveLength(0);
  });

  it('editing the body makes it fresh', () => {
    expect(matchFindings(regs(MOD('legit', 'expect(2).toBe(2);')), base).fresh).toHaveLength(1);
  });

  it('moving it stays approved', () => {
    const r = matchFindings(regs(MOD('legit', 'expect(1).toBe(1);', '// moved\n\n\n')), base);
    expect(r.approved).toHaveLength(1);
    expect(r.fresh).toHaveLength(0);
  });

  it('a single-line finding hashes as before (old lock entries still match)', () => {
    const one = scanReachedModule('src/x.ts', "it('x', () => {});\n").filter((c) => c.code === 'helper-registers-test');
    const legacy = { file: 'src/x.ts', code: 'helper-registers-test' as const, hash: createHash('sha256').update("it('x', () => {});").digest('hex'), count: 1, text: "it('x', () => {});" };
    expect(matchFindings(one, [legacy]).approved).toHaveLength(1);
  });
});
