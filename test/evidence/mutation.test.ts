import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Mutant } from '../../src/adapters/types.js';
import { applyRecheck, applyScope, countedTimeouts, mutationScoreFor, recheckRanges } from '../../src/evidence/mutation.js';
import type { SurvivorRecord } from '../../src/evidence/survivors.js';

const m = (status: Mutant['status'], coveredBy: string[], killedBy: string[]): Mutant => ({
  file: 'src/a.ts',
  line: 1,
  status,
  coveredBy,
  killedBy,
});
const T = 'refund cap [R-money-001]';

describe('mutationScoreFor', () => {
  it('covered by a rule test but killed only by another test counts covered, not killed', () => {
    expect(mutationScoreFor('R-money-001', [m('Killed', [T, 'other test'], ['other test'])])).toEqual({
      covered: 1,
      killed: 0,
      score: 0,
    });
  });
  it('ignores CompileError and unrelated mutants', () => {
    const r = mutationScoreFor('R-money-001', [m('CompileError', [T], [T]), m('Survived', ['other'], [])]);
    expect(r).toEqual({ covered: 0, killed: 0, score: 0 });
  });
  it('a Timeout mutant covered by a rule test counts as killed for that rule (Stryker leaves killedBy empty)', () => {
    const r = mutationScoreFor('R-money-001', [m('Timeout', [T], []), m('Timeout', ['other test'], [])]);
    expect(r).toEqual({ covered: 1, killed: 1, score: 1 });
  });
  it('with a file set, mutants outside it are ignored', () => {
    const r = mutationScoreFor(
      'R-money-001',
      [m('Killed', [T], [T]), { ...m('Survived', [T], []), file: 'src/other.ts' }],
      new Set(['src/a.ts']),
    );
    expect(r).toEqual({ covered: 1, killed: 1, score: 1 });
  });
  it("a Timeout also covered by another rule's test is not credited (that test may be the one that hung)", () => {
    const r = mutationScoreFor('R-money-001', [m('Timeout', [T, 'n [R-other-002]'], [])]);
    expect(r).toEqual({ covered: 1, killed: 0, score: 0 });
  });
  it('a Timeout covered by an untagged test is not credited either', () => {
    expect(mutationScoreFor('R-money-001', [m('Timeout', [T, 'helper smoke'], [])]).killed).toBe(0);
  });
  it('3 killed of 4 covered = 0.75', () => {
    const r = mutationScoreFor('R-money-001', [
      m('Killed', [T], [T]),
      m('Timeout', [T], [T]),
      m('Killed', [T], [T]),
      m('Survived', [T], []),
    ]);
    expect(r).toEqual({ covered: 4, killed: 3, score: 0.75 });
  });
});

describe('Timeout re-check helpers', () => {
  const R = 'refund cap [R-money-001]';
  const mk = (o: Partial<Mutant>): Mutant => ({
    file: 'src/a.ts',
    line: 3,
    column: 5,
    endLine: 3,
    endColumn: 9,
    mutator: 'ConditionalExpression',
    replacement: 'true',
    status: 'Timeout',
    coveredBy: [R],
    killedBy: [],
    ...o,
  });
  const targets = new Set(['src/a.ts']);

  describe('countedTimeouts', () => {
    it("keeps only Timeouts in the targets that the rule's tests alone cover", () => {
      const own = mk({});
      const shared = mk({ line: 4, coveredBy: [R, 'other test'] });
      const outside = mk({ file: 'src/b.ts' });
      const uncovered = mk({ line: 5, coveredBy: [] });
      const killed = mk({ line: 6, status: 'Killed', killedBy: [R] });
      expect(countedTimeouts('R-money-001', [own, shared, outside, uncovered, killed], targets)).toEqual([own]);
    });
    it.runIf(process.platform === 'win32')('matches target paths case-insensitively on Windows', () => {
      expect(countedTimeouts('R-money-001', [mk({ file: 'SRC/A.ts' })], targets)).toHaveLength(1);
    });
  });

  describe('recheckRanges', () => {
    it('one range per mutant from its start to its end line, deduplicated, by file then line', () => {
      // A loop body `{}` (BlockStatement) spans lines: a one-line range would never generate it again.
      const block = mk({ line: 3, endLine: 5, mutator: 'BlockStatement', replacement: '{}' });
      const same = mk({ line: 3, endLine: 3 });
      const again = mk({ line: 3, endLine: 3, column: 12 });
      const b = mk({ file: 'src/b.ts', line: 1, endLine: 1 });
      const late = mk({ line: 10, endLine: 10 });
      expect(recheckRanges([late, block, b, same, again])).toEqual(['src/a.ts:3-3', 'src/a.ts:3-5', 'src/a.ts:10-10', 'src/b.ts:1-1']);
    });
    it('without an end line the range is the start line', () => {
      expect(recheckRanges([mk({ endLine: undefined })])).toEqual(['src/a.ts:3-3']);
    });
  });

  describe('applyRecheck', () => {
    it('takes the status of the re-run mutant with the same start, end, mutator and replacement', () => {
      const s = mk({});
      const out = applyRecheck([s], [s], [mk({ status: 'Killed', killedBy: [R] })]);
      expect(out[0]).toMatchObject({ status: 'Killed', killedBy: [R], coveredBy: [R] });
    });
    it('two mutants starting at the same place but ending elsewhere are told apart', () => {
      // `if (a === b && c)`: the whole test and its left operand both become `true` from the column of `a`.
      const whole = mk({ endColumn: 20 });
      const left = mk({ endColumn: 12 });
      const out = applyRecheck([whole, left], [whole, left], [mk({ endColumn: 12, status: 'Timeout' }), mk({ endColumn: 20, status: 'Survived' })]);
      expect(out.map((x) => x.status)).toEqual(['Survived', 'Timeout']);
    });
    it('a key the re-check reports twice is ambiguous: the suspect counts as Survived', () => {
      const s = mk({});
      const out = applyRecheck([s], [s], [mk({ status: 'Timeout' }), mk({ status: 'Survived' })]);
      expect(out[0]!.status).toBe('Survived');
    });
    it('a suspect missing from the re-check, or re-checked as NoCoverage/RuntimeError/CompileError, counts as Survived', () => {
      const a = mk({ line: 1, endLine: 1 });
      const b = mk({ line: 2, endLine: 2 });
      const c = mk({ line: 4, endLine: 4 });
      const out = applyRecheck([a, b, c], [a, b, c], [mk({ line: 2, endLine: 2, status: 'NoCoverage' }), mk({ line: 4, endLine: 4, status: 'RuntimeError' })]);
      expect(out.map((x) => x.status)).toEqual(['Survived', 'Survived', 'Survived']);
      expect(mutationScoreFor('R-money-001', out)).toEqual({ covered: 3, killed: 0, score: 0 });
    });
    it('leaves mutants that were not suspects alone, even when the re-check reports them again', () => {
      const s = mk({});
      const other = mk({ line: 3, column: 30, endColumn: 34, status: 'Killed', killedBy: [R] });
      const out = applyRecheck([s, other], [s], [mk({ status: 'Timeout' }), mk({ line: 3, column: 30, endColumn: 34, status: 'Survived' })]);
      expect(out[1]).toBe(other);
    });
  });
});

describe('applyScope', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'apply-scope-'));
  mkdirSync(path.join(tmp, 'src'), { recursive: true });
  writeFileSync(path.join(tmp, 'src/a.ts'), 'export function f() {\n  return 1;\n}\nexport function g() {\n  return 2;\n}\n');
  const targets = new Set(['src/a.ts']);
  const counts = { 'src/a.ts#f': { covered: 4, killed: 3 }, 'src/a.ts#g': { covered: 6, killed: 1 } };
  const sv = (fn: string): SurvivorRecord => ({
    file: 'src/a.ts',
    line: 1,
    column: null,
    endLine: null,
    endColumn: null,
    mutator: 'X',
    replacement: 'y',
    original: 'z',
    function: fn,
    chain: [fn],
    why: 'survived',
  });
  const survivors = [sv('f'), sv('g'), sv('g'), sv('g'), sv('g'), sv('g')];
  const base = { covered: 10, killed: 4, counts, survivors };

  it("applyScope without scope equals today's numbers and has no whole", () => {
    expect(applyScope(tmp, base, undefined, targets)).toEqual({ covered: 10, killed: 4, score: 0.4, survivors });
  });
  it('applyScope with scope: covered/killed from matching keys, whole = all keys, survivors filtered, outOfScope counted', () => {
    expect(applyScope(tmp, base, ['src/a.ts#f'], targets)).toEqual({
      covered: 4,
      killed: 3,
      score: 0.75,
      whole: { covered: 10, killed: 4, score: 0.4 },
      scope: ['src/a.ts#f'],
      staleScope: [],
      survivors: [sv('f')],
      outOfScope: 5,
    });
  });
  it('stale entries listed', () => {
    const r = applyScope(tmp, base, ['src/a.ts#f', 'src/a.ts#gone', 'src/other.ts#f'], targets);
    expect(r.staleScope).toEqual(['src/a.ts#gone', 'src/other.ts#f']);
    expect(r).toMatchObject({ covered: 4, killed: 3 });
  });
  it('a scope selecting nothing scores 0/0 as 0', () => {
    expect(applyScope(tmp, { ...base, counts: {} }, ['src/a.ts#f'], targets)).toMatchObject({ covered: 0, killed: 0, score: 0, staleScope: [] });
  });
});
