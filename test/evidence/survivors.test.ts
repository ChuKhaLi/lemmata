import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseStrykerReport } from '../../src/adapters/stryker.js';
import type { Mutant } from '../../src/adapters/types.js';
import { mutationScoreFor } from '../../src/evidence/mutation.js';
import { survivorsFor, unreachedFor } from '../../src/evidence/survivors.js';

const SRC = [
  'export class Cart {',
  '  total(items: number[]): number {',
  '    return items.reduce((s, x) => s + x, 0);',
  '  }',
  '}',
  'export const cap = (n: number) => (n > 36 ? 36 : n);',
  'const LIMIT = 3;',
  '',
].join('\n');

let root: string;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'lemmata-surv-'));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'a.ts'), SRC);
  writeFileSync(path.join(root, 'src', 'c.ts'), ['export class C {', '  handler = () => {', '    return 1 + 2;', '  };', '}', 'const after = 9;', ''].join('\n'));
  writeFileSync(path.join(root, 'src', 'long.ts'), `const s = '${'x'.repeat(300)}';\n`);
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
  column: 12,
  endLine: 3,
  endColumn: 44,
  mutator: 'M',
  replacement: 'r',
  ...o,
});
const targets = new Set(['src/a.ts']);

describe('survivorsFor', () => {
  it('lists exactly the mutants that hold the score down, with why', () => {
    const mutants = [
      mk({ line: 3 }),
      mk({ line: 4, status: 'Killed', killedBy: [OTHER], coveredBy: [RULE, OTHER] }),
      mk({ line: 5, status: 'Timeout', coveredBy: [RULE, OTHER] }),
      mk({ line: 6, status: 'Killed', killedBy: [RULE] }),
      mk({ line: 7, status: 'Timeout', coveredBy: [RULE] }),
      mk({ line: 8, status: 'NoCoverage', coveredBy: [] }),
      mk({ line: 9, file: 'src/other.ts' }),
    ];
    const r = survivorsFor(root, 'R-x-001', mutants, targets);
    expect(r.map((s) => [s.line, s.why])).toEqual([
      [3, 'survived'],
      [4, 'killed-by-other'],
      [5, 'shared-timeout'],
    ]);
    const score = mutationScoreFor('R-x-001', mutants, targets);
    expect(r.length).toBe(score.covered - score.killed);
  });

  it('reads the original snippet and the enclosing function', () => {
    const r = survivorsFor(
      root,
      'R-x-001',
      [
        mk({ line: 3, column: 12, endLine: 3, endColumn: 44 }),
        mk({ line: 6, column: 36, endLine: 6, endColumn: 37 }),
        mk({ line: 7, column: 15, endLine: 7, endColumn: 16 }),
      ],
      targets,
    );
    expect(r[0]).toMatchObject({ original: 'items.reduce((s, x) => s + x, 0)', function: 'Cart.total' });
    expect(r[1]).toMatchObject({ original: 'n', function: 'cap' });
    expect(r[2]).toMatchObject({ original: '3', function: '(module)' });
  });

  it('reads columns as the report gives them: 1-based, end exclusive (parseStrykerReport copies them unchanged)', () => {
    const report = {
      files: {
        'src/a.ts': {
          mutants: [
            {
              status: 'Survived',
              location: { start: { line: 3, column: 12 }, end: { line: 3, column: 44 } },
              coveredBy: ['1'],
              killedBy: [],
              mutatorName: 'M',
              replacement: 'r',
            },
          ],
        },
      },
      testFiles: { 't.ts': { tests: [{ id: '1', name: RULE }] } },
    };
    const parsed = parseStrykerReport(report, (f) => f);
    expect(parsed[0]).toMatchObject({ column: 12, endColumn: 44 });
    expect(survivorsFor(root, 'R-x-001', parsed, targets)[0]!.original).toBe('items.reduce((s, x) => s + x, 0)');
  });

  it('cuts long snippets and joins multi-line spans', () => {
    const multi = survivorsFor(root, 'R-x-001', [mk({ line: 2, column: 3, endLine: 4, endColumn: 4 })], targets)[0]!;
    expect(multi.original).toBe('total(items: number[]): number { … }');
    const long = survivorsFor(root, 'R-x-001', [mk({ file: 'src/long.ts', line: 1, column: 11, endLine: 1, endColumn: 312 })], new Set(['src/long.ts']))[0]!;
    expect(long.original).toHaveLength(200);
    expect(long.original.endsWith('…')).toBe(true);
  });

  it('joins and cuts the replacement like the original', () => {
    const body = 'items.filter((x) => {\n    const secret = internal(x);\n    return secret > 0;\n  })';
    const multi = survivorsFor(root, 'R-x-001', [mk({ replacement: body })], targets)[0]!;
    expect(multi.replacement).toBe('items.filter((x) => { … })');
    const long = survivorsFor(root, 'R-x-001', [mk({ replacement: `  ${'a'.repeat(300)}  ` })], targets)[0]!;
    expect(long.replacement).toHaveLength(200);
    expect(long.replacement).toBe(`${'a'.repeat(199)}…`);
    expect(survivorsFor(root, 'R-x-001', [mk({ replacement: ' x - 1 ' })], targets)[0]!.replacement).toBe('x - 1');
    expect(survivorsFor(root, 'R-x-001', [mk({ replacement: undefined })], targets)[0]!.replacement).toBe('');
  });

  it('a mutant without column or endColumn reads to the end of its line, not the end of the file', () => {
    const a = survivorsFor(root, 'R-x-001', [mk({ column: undefined, endLine: undefined, endColumn: undefined, line: 3 })], targets)[0]!;
    expect(a.original).toBe('return items.reduce((s, x) => s + x, 0);');
    const b = survivorsFor(root, 'R-x-001', [mk({ line: 3, column: 12, endLine: 3, endColumn: undefined })], targets)[0]!;
    expect(b.original).toBe('items.reduce((s, x) => s + x, 0);');
  });

  it('names an arrow held by a class property Class.prop', () => {
    const r = survivorsFor(root, 'R-x-001', [mk({ file: 'src/c.ts', line: 3, column: 12, endLine: 3, endColumn: 17 })], new Set(['src/c.ts']))[0]!;
    expect(r.function).toBe('C.handler');
  });

  it('a file that is gone gives (unavailable), never throws', () => {
    const r = survivorsFor(root, 'R-x-001', [mk({ file: 'src/gone.ts' })], new Set(['src/gone.ts']));
    expect(r[0]).toMatchObject({ original: '(unavailable)', function: '(unavailable)' });
  });

  it('sorted by file then line then column', () => {
    const r = survivorsFor(
      root,
      'R-x-001',
      [mk({ line: 6, column: 5 }), mk({ line: 3, column: 20 }), mk({ line: 3, column: 12 }), mk({ file: 'src/b.ts', line: 1 })],
      new Set(['src/a.ts', 'src/b.ts']),
    );
    expect(r.map((s) => [s.file, s.line, s.column])).toEqual([
      ['src/a.ts', 3, 12],
      ['src/a.ts', 3, 20],
      ['src/a.ts', 6, 5],
      ['src/b.ts', 1, 12],
    ]);
  });
});

describe('unreachedFor', () => {
  const targets = new Set(['src/a.ts']);
  const none = { status: 'NoCoverage' as const, coveredBy: [] };
  const at = (line: number, o: Partial<Mutant>): Mutant => ({ ...mk({}), line, column: line === 3 ? 12 : 35, endLine: line, ...o });
  it('lists a place no test of the rule reached in a function its tests run', () => {
    expect(unreachedFor(root, 'R-x-001', [at(3, {}), at(3, { ...none, column: 30 })], targets)).toEqual([{ file: 'src/a.ts', line: 3, function: 'Cart.total', chain: ['Cart', 'Cart.total'] }]);
    // reached by another rule's test only
    expect(unreachedFor(root, 'R-x-001', [at(3, {}), at(3, { coveredBy: [OTHER] })], targets)).toHaveLength(1);
  });
  it('leaves out functions the rule never runs, module-level code and other files', () => {
    expect(unreachedFor(root, 'R-x-001', [at(3, {}), at(6, none), at(7, { ...none, column: 15 }), { ...at(3, none), file: 'src/c.ts' }], targets)).toEqual([]);
  });
});
