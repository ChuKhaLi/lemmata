import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Mutant } from '../../src/adapters/types.js';
import { mutationScoreFor } from '../../src/evidence/mutation.js';
import {
  chainMatches,
  functionCountsFor,
  keyMatches,
  proposeScope,
  scopeMutateRanges,
  scopedCounts,
  staleScopeEntries,
  survivorInScope,
} from '../../src/evidence/scope.js';
import { enclosingChain, survivorsFor, type SurvivorRecord } from '../../src/evidence/survivors.js';

// line 1 class Cart / 2 total / 3 inner arrow / 4 return / 5 } / 6 } / 7 top fn / 8 module const
const SRC = [
  'export class Cart {',
  '  total(items: number[]): number {',
  '    const inner = (x: number) => x + 1;',
  '    return items.length + inner(1);',
  '  }',
  '}',
  'export function top(n: number) { return n > 3 ? 1 : 2; }',
  'const LIMIT = 3 + 4;',
  '',
].join('\n');

let root: string;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'lemmata-scope-'));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'a.ts'), SRC);
  writeFileSync(path.join(root, 'src', 'p.ts'), ['export class C {', '  #p(): number {', '    return 1 + 2;', '  }', '}', ''].join('\n'));
  writeFileSync(path.join(root, 'src', 'c.ts'), ['export class C {', '  handler = () => {', '    return 1 + 2;', '  };', '}', ''].join('\n'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const RULE = 't [R-x-001]';
const OTHER = 'o [R-y-002]';
const mk = (o: Partial<Mutant>): Mutant => ({
  file: 'src/a.ts',
  line: 3,
  status: 'Survived',
  coveredBy: [RULE],
  killedBy: [],
  column: 30,
  endLine: 3,
  endColumn: 35,
  mutator: 'M',
  replacement: 'r',
  ...o,
});
const targets = new Set(['src/a.ts']);
const chainAt = (text: string, needle: string) => {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  return enclosingChain(sf, text.indexOf(needle));
};

describe('enclosingChain', () => {
  it('chain of a nested arrow in a method is [Class, Class.method, inner]', () => {
    expect(chainAt(SRC, 'x + 1')).toEqual(['Cart', 'Cart.total', 'inner']);
  });
  it('module-level code has an empty chain', () => {
    expect(chainAt(SRC, '3 + 4')).toEqual([]);
  });
  it('a class property holding an arrow is one level', () => {
    const t = 'export class C {\n  handler = () => {\n    return 1 + 2;\n  };\n}\n';
    expect(chainAt(t, '1 + 2')).toEqual(['C', 'C.handler']);
  });
  it('survivor record carries chain', () => {
    const [r] = survivorsFor(root, 'R-x-001', [mk({})], targets);
    expect(r!.chain).toEqual(['Cart', 'Cart.total', 'inner']);
    expect(r!.function).toBe('inner');
    const [m] = survivorsFor(root, 'R-x-001', [mk({ line: 8, column: 17, endColumn: 22 })], targets);
    expect(m!.chain).toEqual([]);
    expect(m!.function).toBe('(module)');
  });
});

const mutants = [
  mk({ line: 3, status: 'Killed', killedBy: [RULE] }), // inner: killed
  mk({ line: 4, column: 12, endColumn: 30, status: 'Killed', killedBy: [OTHER], coveredBy: [RULE, OTHER] }), // total: other kills
  mk({ line: 7, column: 40, endColumn: 45, status: 'Timeout', coveredBy: [RULE] }), // top: timeout, credited
  mk({ line: 7, column: 40, endColumn: 45, status: 'Timeout', coveredBy: [RULE, OTHER] }), // top: shared timeout, not credited
  mk({ line: 8, column: 17, endColumn: 22 }), // module: survived
  mk({ line: 8, status: 'NoCoverage', coveredBy: [] }), // ignored
  mk({ file: 'src/z.ts' }), // not a target
];
let counts: ReturnType<typeof functionCountsFor>;
beforeAll(() => {
  counts = functionCountsFor(root, 'R-x-001', mutants, targets);
});

describe('functionCountsFor', () => {
  it('counts sum to mutationScoreFor', () => {
    const total = Object.values(counts).reduce((a, c) => ({ covered: a.covered + c.covered, killed: a.killed + c.killed }), { covered: 0, killed: 0 });
    const s = mutationScoreFor('R-x-001', mutants, targets);
    expect(total).toEqual({ covered: s.covered, killed: s.killed });
    expect(counts['src/a.ts#Cart/Cart.total/inner']).toEqual({ covered: 1, killed: 1 });
    expect(counts['src/a.ts#Cart/Cart.total']).toEqual({ covered: 1, killed: 0 });
    expect(counts['src/a.ts#top']).toEqual({ covered: 2, killed: 1 });
    expect(counts['src/a.ts#(module)']).toEqual({ covered: 1, killed: 0 });
  });
  it('an unreadable source is keyed (unavailable)', () => {
    const c = functionCountsFor(root, 'R-x-001', [mk({ file: 'src/gone.ts' })], new Set(['src/gone.ts']));
    expect(c).toEqual({ 'src/gone.ts#(unavailable)': { covered: 1, killed: 0 } });
    expect(keyMatches('src/gone.ts#(unavailable)', 'src/gone.ts#(module)')).toBe(false);
  });
});

describe('matching', () => {
  it('entry on an outer function matches mutants in nested helpers', () => {
    expect(scopedCounts(counts, ['src/a.ts#Cart.total'])).toEqual({ covered: 2, killed: 1 });
    expect(chainMatches('src/a.ts', ['Cart', 'Cart.total', 'inner'], 'src/a.ts#Cart.total')).toBe(true);
    expect(chainMatches('src/a.ts', ['Cart', 'Cart.total'], 'src/a.ts#inner')).toBe(false);
  });
  it('file#Class matches every member', () => {
    expect(scopedCounts(counts, ['src/a.ts#Cart'])).toEqual({ covered: 2, killed: 1 });
  });
  it('(module) matches only module-level mutants', () => {
    expect(scopedCounts(counts, ['src/a.ts#(module)'])).toEqual({ covered: 1, killed: 0 });
    expect(chainMatches('src/a.ts', ['top'], 'src/a.ts#(module)')).toBe(false);
  });
  it.skipIf(process.platform !== 'win32')('folds case on win32', () => {
    expect(chainMatches('src/A.ts', ['top'], 'src/a.ts#top')).toBe(true);
    expect(keyMatches('SRC/a.ts#top', 'src/A.ts#top')).toBe(true);
  });
  it('an unparsable entry matches nothing', () => {
    expect(chainMatches('src/a.ts', [], 'nohash')).toBe(false);
    expect(keyMatches('src/a.ts#top', 'nohash')).toBe(false);
  });
  it('scopedCounts counts a key once when two entries match it', () => {
    expect(scopedCounts(counts, ['src/a.ts#Cart', 'src/a.ts#Cart.total', 'src/a.ts#inner'])).toEqual({ covered: 2, killed: 1 });
  });
});

describe('staleScopeEntries', () => {
  it('renamed function is stale', () => {
    expect(staleScopeEntries(root, counts, ['src/a.ts#renamed'], targets)).toEqual(['src/a.ts#renamed']);
  });
  it('file outside targets is stale', () => {
    expect(staleScopeEntries(root, counts, ['src/c.ts#C'], targets)).toEqual(['src/c.ts#C']);
  });
  it('existing uncovered function is not stale', () => {
    const only = functionCountsFor(root, 'R-x-001', [mk({})], targets);
    expect(staleScopeEntries(root, only, ['src/a.ts#top', 'src/a.ts#(module)', 'src/a.ts#Cart.total'], targets)).toEqual([]);
  });
  it('an unparsable entry is stale', () => {
    expect(staleScopeEntries(root, counts, ['nohash'], targets)).toEqual(['nohash']);
  });
});

describe('survivorInScope', () => {
  let r: SurvivorRecord;
  beforeAll(() => {
    r = survivorsFor(root, 'R-x-001', [mk({})], targets)[0]!;
  });
  it('is true for an enclosing entry and false for another function or file', () => {
    expect(survivorInScope(r, ['src/a.ts#Cart.total'])).toBe(true);
    expect(survivorInScope(r, ['src/a.ts#top'])).toBe(false);
    expect(survivorInScope(r, ['src/b.ts#Cart'])).toBe(false);
    expect(survivorInScope(r, [])).toBe(false);
  });
});

describe('ES private members', () => {
  const PT = new Set(['src/p.ts']);
  const pm = mk({ file: 'src/p.ts', line: 3, column: 12, endColumn: 17 });
  it('a mutant in a #private method is counted under file#Class and file#C.#p, and is in scope for survivors', () => {
    const c = functionCountsFor(root, 'R-x-001', [pm], PT);
    expect(Object.keys(c)).toEqual(['src/p.ts#C/C.#p']);
    expect(scopedCounts(c, ['src/p.ts#C'])).toEqual({ covered: 1, killed: 0 });
    expect(scopedCounts(c, ['src/p.ts#C.#p'])).toEqual({ covered: 1, killed: 0 });
    const [r] = survivorsFor(root, 'R-x-001', [pm], PT);
    expect(r!.chain).toEqual(['C', 'C.#p']);
    expect(survivorInScope(r!, ['src/p.ts#C'])).toBe(true);
    expect(survivorInScope(r!, ['src/p.ts#C.#p'])).toBe(true);
  });
  it('file#C.#p is not stale when it exists', () => {
    expect(staleScopeEntries(root, {}, ['src/p.ts#C.#p'], PT)).toEqual([]);
    expect(staleScopeEntries(root, {}, ['src/p.ts#C.#q'], PT)).toEqual(['src/p.ts#C.#q']);
  });
});

describe('proposeScope', () => {
  const sr = (file: string, chain: string[]): SurvivorRecord => ({
    file,
    line: 1,
    column: null,
    endLine: null,
    endColumn: null,
    mutator: 'M',
    replacement: 'r',
    original: 'o',
    function: chain[chain.length - 1] ?? '(module)',
    chain,
    why: 'survived',
  });
  // S0 in top (kept: 4 killed), S1..S3 in Cart.total and its inner arrow (all not about the rule, nothing killed)
  const survivors = [
    sr('src/a.ts', ['top']),
    sr('src/a.ts', ['Cart', 'Cart.total']),
    sr('src/a.ts', ['Cart', 'Cart.total']),
    sr('src/a.ts', ['Cart', 'Cart.total', 'inner']),
  ];
  const counts = {
    'src/a.ts#top': { covered: 5, killed: 4 },
    'src/a.ts#Cart/Cart.total': { covered: 2, killed: 0 },
    'src/a.ts#Cart/Cart.total/inner': { covered: 1, killed: 0 },
    'src/a.ts#(module)': { covered: 1, killed: 1 },
    'src/b.ts#(unavailable)': { covered: 2, killed: 2 },
  };

  it('proposeScope excludes a group whose survivors are all not-about and nothing killed', () => {
    expect(proposeScope(counts, survivors, new Set([1, 2, 3]))).toEqual({
      scope: ['src/a.ts#(module)', 'src/a.ts#top'],
      excluded: [{ entry: 'src/a.ts#Cart.total', survivors: 3, reasonIndex: 1 }],
      classBody: [],
      reincluded: [],
    });
  });
  it('keeps a group with one killed mutant', () => {
    const c = { ...counts, 'src/a.ts#Cart/Cart.total/inner': { covered: 2, killed: 1 } };
    expect(proposeScope(c, survivors, new Set([1, 2, 3]))).toBeNull();
  });
  it('keeps a group with one survivor lacking a verdict', () => {
    expect(proposeScope(counts, survivors, new Set([1, 3]))).toBeNull();
  });
  it('methods are separate groups, not the class', () => {
    const c = {
      'src/a.ts#Cart/Cart.total': { covered: 1, killed: 0 },
      'src/a.ts#Cart/Cart.add': { covered: 2, killed: 1 },
      'src/a.ts#Cart/Cart.constructor': { covered: 1, killed: 1 },
    };
    const s = [sr('src/a.ts', ['Cart', 'Cart.total']), sr('src/a.ts', ['Cart', 'Cart.add'])];
    expect(proposeScope(c, s, new Set([0]))).toEqual({
      scope: ['src/a.ts#Cart.add', 'src/a.ts#Cart.constructor'],
      excluded: [{ entry: 'src/a.ts#Cart.total', survivors: 1, reasonIndex: 0 }],
      classBody: [],
      reincluded: [],
    });
  });
  it('class-body code outside any member is left out of the scope, never proposed as file#Class', () => {
    const c = {
      'src/a.ts#Cart/Cart.total': { covered: 1, killed: 0 },
      'src/a.ts#Cart/Cart.add': { covered: 2, killed: 1 },
      'src/a.ts#Cart': { covered: 3, killed: 1 },
    };
    const s = [sr('src/a.ts', ['Cart', 'Cart.total']), sr('src/a.ts', ['Cart', 'Cart.add']), sr('src/a.ts', ['Cart']), sr('src/a.ts', ['Cart'])];
    const p = proposeScope(c, s, new Set([0]))!;
    expect(p.scope).toEqual(['src/a.ts#Cart.add']);
    expect(p.classBody).toEqual([{ entry: 'src/a.ts#Cart', mutants: 3 }]);
    expect(p.reincluded).toEqual([]);
    // a one-level chain that is not known as a class in the file is a function
    expect(proposeScope({ ...c, 'src/a.ts#top': { covered: 1, killed: 1 } }, s, new Set([0]))!.scope).toEqual(['src/a.ts#Cart.add', 'src/a.ts#top']);
  });
  it('an excluded group still matched by a kept entry is reported as re-included', () => {
    const c = { 'src/a.ts#helper': { covered: 2, killed: 1 }, 'src/a.ts#outer/helper': { covered: 1, killed: 0 } };
    const s = [sr('src/a.ts', ['helper']), sr('src/a.ts', ['outer', 'helper'])];
    expect(proposeScope(c, s, new Set([1]))).toEqual({
      scope: ['src/a.ts#helper'],
      excluded: [{ entry: 'src/a.ts#outer', survivors: 1, reasonIndex: 1 }],
      classBody: [],
      reincluded: [{ entry: 'src/a.ts#outer', by: 'src/a.ts#helper' }],
    });
  });
  it.runIf(process.platform === 'win32')('survivor and count files are matched case-folded on Windows', () => {
    const c = { 'src/A.ts#top': { covered: 2, killed: 1 }, 'src/A.ts#other': { covered: 1, killed: 0 } };
    const s = [sr('src/A.ts', ['top']), sr('src/a.ts', ['other'])];
    expect(proposeScope(c, s, new Set([1]))!.excluded).toEqual([{ entry: 'src/A.ts#other', survivors: 1, reasonIndex: 1 }]);
  });
  it('null when nothing excluded', () => {
    expect(proposeScope(counts, survivors, new Set())).toBeNull();
    expect(proposeScope(counts, survivors, new Set([0]))).toBeNull();
  });
  it('null when everything excluded', () => {
    const c = { 'src/a.ts#Cart/Cart.total': { covered: 2, killed: 0 }, 'src/a.ts#Cart/Cart.total/inner': { covered: 1, killed: 0 } };
    expect(proposeScope(c, survivors.slice(1), new Set([0, 1, 2]))).toBeNull();
  });
});

describe('scopeMutateRanges', () => {
  it('a method entry is its line range; the class entry spans the class; a nested arrow is inside its method', () => {
    expect(scopeMutateRanges(root, ['src/a.ts#Cart.total'], targets)).toEqual(['src/a.ts:2-5']);
    expect(scopeMutateRanges(root, ['src/a.ts#Cart'], targets)).toEqual(['src/a.ts:1-6']);
    expect(scopeMutateRanges(root, ['src/a.ts#top'], targets)).toEqual(['src/a.ts:7-7']);
  });

  it('several entries in one file: sorted, merged when they touch or overlap', () => {
    expect(scopeMutateRanges(root, ['src/a.ts#top', 'src/a.ts#Cart.total'], targets)).toEqual(['src/a.ts:2-5', 'src/a.ts:7-7']);
    expect(scopeMutateRanges(root, ['src/a.ts#Cart', 'src/a.ts#Cart.total'], targets)).toEqual(['src/a.ts:1-6']);
  });

  it('(module) or an unreadable file mutates the whole file, which drops its ranges', () => {
    expect(scopeMutateRanges(root, ['src/a.ts#(module)', 'src/a.ts#top'], targets)).toEqual(['src/a.ts']);
    const t = new Set(['src/a.ts', 'src/gone.ts']);
    expect(scopeMutateRanges(root, ['src/gone.ts#f', 'src/a.ts#top'], t)).toEqual(['src/a.ts:7-7', 'src/gone.ts']);
  });

  it('an entry naming no scope in the file, or a file that is not a target, adds nothing (it is stale)', () => {
    expect(scopeMutateRanges(root, ['src/a.ts#nope'], targets)).toEqual([]);
    expect(scopeMutateRanges(root, ['src/other.ts#top'], targets)).toEqual([]);
    expect(scopeMutateRanges(root, ['not-an-entry'], targets)).toEqual([]);
  });

  it('private members and arrow-valued class fields resolve like the survivor list names them', () => {
    const t = new Set(['src/p.ts', 'src/c.ts']);
    expect(scopeMutateRanges(root, ['src/p.ts#C.#p'], t)).toEqual(['src/p.ts:2-4']);
    expect(scopeMutateRanges(root, ['src/c.ts#C.handler'], t)).toEqual(['src/c.ts:2-4']);
  });
});
