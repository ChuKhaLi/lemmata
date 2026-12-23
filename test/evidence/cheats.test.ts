import { describe, it, expect } from 'vitest';
import { bareBuiltinNames, refusedBuiltin, scanEvidenceFile, scanHelperFile, scanReachedModule } from '../../src/evidence/cheats.js';
import { DEFAULT_ALLOWED_BUILTINS, effectiveAllowedBuiltins } from '../../src/evidence/builtins.js';
import { matchFindings, toBaseline } from '../../src/evidence/findings.js';

const scan = (src: string) => scanEvidenceFile('e.test.ts', src);
const codes = (src: string) => scan(src).map((c) => c.code);

describe('scanEvidenceFile', () => {
  it.each([
    ["it.skip('a', () => { expect(1).toBe(1) })", 'skip'],
    ["test.skip('a', () => { expect(1).toBe(1) })", 'skip'],
    ["describe.skip('a', () => { })", 'skip'],
    ["xit('a', () => { expect(1).toBe(1) })", 'skip'],
    ["xtest('a', () => { expect(1).toBe(1) })", 'skip'],
    ["xdescribe('a', () => { })", 'skip'],
    ["it.only('a', () => { expect(1).toBe(1) })", 'only'],
    ["it.todo('a')", 'todo'],
    ['const y = x as any;', 'any-cast'],
    ['const y = x as unknown as Y;', 'double-cast'],
  ])('%s -> %s', (src, code) => {
    expect(codes(src)).toContain(code);
  });

  it('flags no-assertion with rule ids and 1-based line', () => {
    const r = scan("\n\ntest('x [R-a-001]', () => { compute() })");
    expect(r).toEqual([{ file: 'e.test.ts', line: 3, code: 'no-assertion', ruleIds: ['R-a-001'] }]);
  });

  it('clean test yields []', () => {
    expect(scan("test('x [R-a-001]', () => { expect(1).toBe(1) })")).toEqual([]);
  });

  it.each([
    'expect.assertions(1)',
    'expect.hasAssertions()',
    'assert(true)',
    'assert.equal(1, 1)',
    '[1].forEach(() => { expect(1).toBe(1) })',
  ])('%s counts as asserting', (body) => {
    expect(scan(`it('x', () => { ${body} })`)).toEqual([]);
  });

  it.each(['fc.assert(fc.property(fc.integer(), () => true))', 'fc.check(fc.property(fc.integer(), () => true))'])(
    '%s is a raw-fc-assert cheat',
    (call) => {
      const r = scan(`it('x [R-a-001]', () => { ${call} })`).filter((c) => c.code === 'raw-fc-assert');
      expect(r.map((c) => [c.code, c.ruleIds])).toEqual([['raw-fc-assert', ['R-a-001']]]);
    },
  );

  it('a nested test without assertion is flagged even if sibling asserts', () => {
    const src = `describe('d [R-a-002]', () => {
  it('ok', () => { expect(1).toBe(1) });
  it('bad [R-a-001]', () => { run() });
});`;
    const r = scan(src);
    expect(r.map((c) => [c.code, c.line, c.ruleIds])).toEqual([['no-assertion', 3, ['R-a-001']]]);
  });

  it('skip on describe carries describe rule ids; skipped test inherits enclosing ids', () => {
    const src = `describe('d [R-a-002]', () => {
  it.skip('s', () => { expect(1).toBe(1) });
});
describe.skip('e [R-a-003]', () => {});`;
    const r = scan(src);
    expect(r.map((c) => [c.code, c.ruleIds])).toEqual([
      ['skip', ['R-a-002']],
      ['skip', ['R-a-003']],
    ]);
  });

  it('it.each tables and it.skip.each are handled', () => {
    expect(codes("it.skip.each([1])('a %s', () => { expect(1).toBe(1) })")).toContain('skip');
  });

  it('async test with no assertion is flagged', () => {
    expect(codes("it('x', async () => { await go() })")).toEqual(['no-assertion']);
  });
});

const C = (line: number, code: string, ruleIds: string[] = []) => ({
  file: 'e.test.ts',
  line,
  code,
  ruleIds,
});
const OK = '() => { expect(1).toBe(1) }';

describe('scanEvidenceFile: bypass hardening', () => {
  it.each([
    [`it['skip']('a [R-a-001]', ${OK})`, 'skip'],
    [`it["only"]('a [R-a-001]', ${OK})`, 'only'],
    [`describe['skip']('a [R-a-001]', () => {})`, 'skip'],
    [`test['todo']('a [R-a-001]')`, 'todo'],
  ])('element access %s', (src, code) => {
    expect(scan(src)).toEqual([C(1, code, ['R-a-001'])]);
  });

  it('runIf and skipIf count as skip', () => {
    expect(scan(`it.runIf(c)('a [R-a-001]', ${OK})`)).toEqual([C(1, 'skip', ['R-a-001'])]);
    expect(scan(`it.skipIf(c)('a [R-a-001]', ${OK})`)).toEqual([C(1, 'skip', ['R-a-001'])]);
  });

  it('todo and only carry rule ids', () => {
    expect(scan("it.todo('a [R-a-001]')")).toEqual([C(1, 'todo', ['R-a-001'])]);
    expect(scan(`it.only('a [R-a-002]', ${OK})`)).toEqual([C(1, 'only', ['R-a-002'])]);
  });

  it('obscured: aliased import', () => {
    expect(scan("\nimport { it as t } from 'vitest';")).toEqual([C(2, 'obscured-test')]);
  });

  it('obscured: variable bound to a test chain', () => {
    expect(scan('const t = it.skip;')).toEqual([C(1, 'obscured-test')]);
    expect(scan('\nconst s = test.skip;')).toEqual([C(2, 'obscured-test')]);
    expect(scan('const x = it;')).toEqual([C(1, 'obscured-test')]);
  });

  it('obscured: .extend on it/test', () => {
    expect(scan('\n\nconst t = test.extend({ a: 1 });')).toEqual([C(3, 'obscured-test')]);
    expect(scan('it.extend({});')).toEqual([C(1, 'obscured-test')]);
  });

  it('obscured: non-inline callback carries rule ids', () => {
    expect(scan("it('x [R-a-001]', run)")).toEqual([C(1, 'obscured-test', ['R-a-001'])]);
  });

  it('no-assertion on plain it.each', () => {
    expect(scan("it.each([1, 2])('x [R-a-001] %s', (n) => { run(n) })")).toEqual([
      C(1, 'no-assertion', ['R-a-001']),
    ]);
  });

  it('<any>x and x as any as Y', () => {
    expect(scan('const y = <any>x;')).toEqual([C(1, 'any-cast')]);
    expect(scan('const y = x as any as Y;')).toEqual([C(1, 'double-cast'), C(1, 'any-cast')]);
  });

  it.each(['expect.anything()', 'expect.extend({})', 'expect.objectContaining({})'])(
    '%s alone is not an assertion',
    (body) => {
      expect(scan(`it('x [R-a-001]', () => { ${body} })`)).toEqual([
        C(1, 'no-assertion', ['R-a-001']),
      ]);
    },
  );

  it('expect.soft counts as an assertion', () => {
    expect(scan("it('x', () => { expect.soft(1).toBe(1) })")).toEqual([]);
  });
});

describe('scanEvidenceFile: round 2', () => {
  it('expect.poll and expect.unreachable count as assertions', () => {
    expect(scan("it('x', async () => { await expect.poll(() => v).toBe(1) })")).toEqual([]);
    expect(scan("it('x', () => { expect.unreachable() })")).toEqual([]);
  });

  it('non-literal element access is obscured', () => {
    expect(scan(`it[mode]('x [R-a-001]', ${OK})`)).toEqual([C(1, 'obscured-test', ['R-a-001'])]);
    expect(scan(`\ntest[k]('y', ${OK})`)).toEqual([C(2, 'obscured-test')]);
    expect(scan(`describe[k]('d [R-a-002]', () => {})`)).toEqual([
      C(1, 'obscured-test', ['R-a-002']),
    ]);
  });
});

describe('scanEvidenceFile: round 3', () => {
  it('variable bound to dynamic element access is flagged once', () => {
    expect(scan('const t = it[mode];')).toEqual([C(1, 'obscured-test')]);
  });

  it('dynamic call assigned to a variable is reported exactly once', () => {
    expect(scan("const r = it[k]('x [R-a-001]', () => { expect(1).toBe(1) })")).toEqual([
      C(1, 'obscured-test', ['R-a-001']),
    ]);
  });
});

describe('scanEvidenceFile: snapshots and junk files', () => {
  it.each([
    "it('x [R-a-001]', () => { expect(1).toMatchSnapshot(); });",
    "it('x [R-a-001]', async () => { await expect('a').toMatchFileSnapshot('./a.txt'); });",
    "it('x [R-a-001]', () => { expect(() => { throw 1; }).toThrowErrorMatchingSnapshot(); });",
    "it('x [R-a-001]', () => { expect(1)['toMatchSnapshot'](); });",
  ])('%s -> file-snapshot attributed to the rule', (src) => {
    const r = scan(src).filter((c) => c.code === 'file-snapshot');
    expect(r.map((c) => c.ruleIds)).toEqual([['R-a-001']]);
  });
  it('a snapshot matcher picked by a computed key is still a cheat (obscured call)', () => {
    const src = "declare const k: string;\nit('x [R-a-001]', () => { expect(1)[k](); });";
    expect(scan(src)).toEqual([{ file: 'e.test.ts', line: 2, code: 'obscured-test', ruleIds: ['R-a-001'] }]);
  });
  it('an inline snapshot is allowed', () => {
    expect(scan("it('x [R-a-001]', () => { expect(1).toMatchInlineSnapshot(`1`); });")).toEqual([]);
  });
  it.each([
    "import { readFileSync } from 'node:fs';\nit('x [R-a-001]', () => { expect(readFileSync('.DS_Store', 'utf8')).toBe('x'); });",
    "it('x [R-a-001]', () => { expect(`${__dirname}/thumbs.db`).toBe('x'); });",
    "it('x [R-a-001]', () => { expect(`a${1}/Desktop.ini`).toBe('x'); });",
  ])('%s -> junk-file-reference', (src) => {
    expect(codes(src)).toContain('junk-file-reference');
  });
  it('helpers are checked too', () => {
    const c = scanHelperFile('tests/lemmata/helpers/h.ts', "export const p = './sub/.DS_Store';").map((x) => x.code);
    expect(c).toContain('junk-file-reference');
  });
});

describe('scanEvidenceFile: async properties', () => {
  // checkProperty runs synchronously: an async property's body never runs there, so a test using one checks nothing.
  const asyncCheats = (src: string) => scan(src).filter((c) => c.code === 'async-property');
  const BODY = 'fc.integer(), async () => true';

  it.each([
    ['fc.asyncProperty', `it('x [R-a-001]', () => { checkProperty('R-a-001', fc, fc.asyncProperty(${BODY})) });`],
    ['namespace import', `import * as F from 'fast-check';\nit('x [R-a-001]', () => { checkProperty('R-a-001', F, F.asyncProperty(${BODY})) });`],
    ['element access', `it('x [R-a-001]', () => { checkProperty('R-a-001', fc, fc['asyncProperty'](${BODY})) });`],
    ['named import', `import { asyncProperty } from 'fast-check';\nit('x [R-a-001]', () => { checkProperty('R-a-001', fc, asyncProperty(${BODY})) });`],
    ['aliased import', `import { asyncProperty as ap } from 'fast-check';\nit('x [R-a-001]', () => { checkProperty('R-a-001', fc, ap(${BODY})) });`],
    ['destructured', `const { asyncProperty } = fc;\nit('x [R-a-001]', () => { checkProperty('R-a-001', fc, asyncProperty(${BODY})) });`],
  ])('%s is an async-property cheat', (_, src) => {
    const r = asyncCheats(src);
    expect(r.length).toBeGreaterThan(0);
  });

  it('is attributed to the test that uses it', () => {
    const r = asyncCheats(`it('x [R-a-001]', () => { checkProperty('R-a-001', fc, fc.asyncProperty(${BODY})) });`);
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((c) => c.ruleIds.includes('R-a-001'))).toBe(true);
  });

  it('a synchronous fc.property is not one', () => {
    expect(asyncCheats(`it('x [R-a-001]', () => { checkProperty('R-a-001', fc, fc.property(fc.integer(), () => true)) });`)).toEqual([]);
  });
});

describe('scanEvidenceFile: fast-check bindings', () => {
  const fcCheats = (src: string) => scan(src).filter((c) => c.code === 'raw-fc-assert');
  const P = 'fc.property(fc.integer(), () => true)';

  it.each([
    ['namespace import', `import * as F from 'fast-check';\nit('x [R-a-001]', () => { F.assert(${P}) });`],
    ['default import', `import F from 'fast-check';\nit('x [R-a-001]', () => { F.check(${P}) });`],
    ['named import', `import { assert } from 'fast-check';\nit('x [R-a-001]', () => { assert(${P}) });`],
    ['aliased import', `import { assert as a } from 'fast-check';\nit('x [R-a-001]', () => { a(${P}) });`],
    ['named check', `import { check } from 'fast-check';\nit('x [R-a-001]', () => { check(${P}) });`],
    ['destructured', `import fc from 'fast-check';\nconst { assert } = fc;\nit('x [R-a-001]', () => { assert(${P}) });`],
    ['destructured alias', `import * as F from 'fast-check';\nconst { check: c } = F;\nit('x [R-a-001]', () => { c(${P}) });`],
    ['element access', `import * as F from 'fast-check';\nit('x [R-a-001]', () => { F['assert'](${P}) });`],
    ['element access on fc', `it('x [R-a-001]', () => { fc['check'](${P}) });`],
  ])('%s is a raw-fc-assert cheat attributed to the test', (_, src) => {
    const r = fcCheats(src);
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((c) => c.ruleIds.includes('R-a-001'))).toBe(true);
  });

  it.each([
    "export * from 'fast-check';",
    "export * as F from 'fast-check';",
    "export { assert } from 'fast-check';",
    "export { check as c } from 'fast-check';",
    "export { default as F } from 'fast-check';",
    "export { default } from 'fast-check';",
    "import fc from 'fast-check';\nexport { fc as F };",
    "import * as G from 'fast-check';\nexport { G };",
    "import { assert } from 'fast-check';\nexport { assert as a };",
    "import fc from 'fast-check';\nexport default fc;",
    "import fc from 'fast-check';\nexport const F = fc;",
    "import * as G from 'fast-check';\nexport const F = (G);",
    "import fc from 'fast-check';\nexport function get() { return fc; }",
    "import fc from 'fast-check';\nexport const box = { fc };",
    "import fc from 'fast-check';\nexport const box = { f: fc };",
    "import fc from 'fast-check';\nconst F = fc;\nexport default F;",
    "import fc from 'fast-check';\nexport const run = () => use(fc);",
    "import fc from 'fast-check';\nconst k = 'assert';\nexport const a = fc[k];",
    "import fc from 'fast-check';\nconst { ...rest } = fc;\nexport const a = rest;",
    "import fc from 'fast-check';\nconst k = 'check';\nconst { [k]: c } = fc;\nexport { c };",
    "import fc from 'fast-check';\nconst [x] = [fc];\nexport { x };",
    "import fc from 'fast-check';\nit('x [R-a-001]', () => { checkProperty('R-a-001', fc, null) });",
    "import fc from 'fast-check';\nimport { checkProperty } from 'lemmata/witness';\nit('x [R-a-001]', () => { const checkProperty = (_: string, f: any) => f; checkProperty('R-a-001', fc); });",
    "import fc from 'fast-check';\nimport { checkProperty } from './helpers/fake';\nit('x [R-a-001]', () => { checkProperty('R-a-001', fc, null) });",
  ])('re-export %s is a raw-fc-assert cheat in tests and helpers', (src) => {
    expect(fcCheats(src).length).toBeGreaterThan(0);
    expect(scanHelperFile('h.ts', src).map((c) => c.code)).toContain('raw-fc-assert');
  });

  it.each([
    "export { integer, property } from 'fast-check';",
    "export type { Arbitrary } from 'fast-check';",
    "export { type Arbitrary } from 'fast-check';",
    "export * from './other';",
    "const x = 1;\nexport { x };",
    "import fc from 'fast-check';\nexport const ints = fc.integer();",
    "import fc from 'fast-check';\nconst F = fc;\nexport const ints = F['integer']();",
    "import fc from 'fast-check';\nexport const isObj = typeof fc === 'object';",
    `import fc from 'fast-check';\nimport { checkProperty } from 'lemmata/witness';\nit('x [R-a-001]', () => { checkProperty('R-a-001', fc, fc.property(fc.integer(), () => true)) });`,
  ])('re-export %s is allowed', (src) => {
    expect(fcCheats(src)).toEqual([]);
  });

  it('a fast-check assert is not an assertion (no-assertion is also reported)', () => {
    const r = scan(`import { assert } from 'fast-check';\nit('x [R-a-001]', () => { assert(${P}) });`);
    expect(r.map((c) => c.code).sort()).toEqual(['no-assertion', 'raw-fc-assert']);
  });

  it.each([
    `import { assert } from 'vitest';\nit('x', () => { assert(true) });`,
    `import assert from 'node:assert';\nit('x', () => { assert(true) });`,
    `import { strict as assert } from 'node:assert';\nit('x', () => { assert.equal(1, 1) });`,
    `import fc from 'fast-check';\nimport { checkProperty } from 'lemmata/witness';\nit('x', () => { checkProperty('R-a-001', fc, ${P}) });`,
  ])('%s still counts as asserting', (src) => {
    expect(scan(src)).toEqual([]);
  });
});

describe('scanHelperFile', () => {
  const helper = (src: string) => scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code);
  it.each([
    "it('x', () => { expect(1).toBe(1) });",
    "export function reg() { test('x', () => { expect(1).toBe(1) }); }",
    "describe('d', () => {});",
    "import { witness } from 'lemmata/witness';\nexport const w = () => witness('R-a-001');",
    "export const p = (fc: any) => checkProperty('R-a-001', fc, null);",
    "import * as sp from 'lemmata/witness';\nexport const w = () => sp.witness('R-a-001');",
  ])('%s -> helper-registers-test', (src) => {
    expect(helper(src)).toContain('helper-registers-test');
  });
  it('a plain helper is clean', () => {
    expect(helper("export const make = (n: number): number[] => Array.from({ length: n }, (_, i) => i);")).toEqual([]);
  });
  it('helpers still get the evidence cheat scan', () => {
    expect(helper('export const n = (x: unknown) => x as unknown as number;')).toEqual(['double-cast']);
  });
});

describe('test runtime imports in helpers and reached modules', () => {
  const RUNTIME = 'helper-imports-test-runtime';
  it.each([
    "import { it as t } from 'vitest';\nexport const reg = () => t('x', () => { expect(1).toBe(1) });",
    "import * as v from 'vitest';\nexport const reg = () => v.it('x', () => {});",
    "import { expect } from 'vitest';\nexport const ok = (x: number) => expect(x).toBe(1);",
    "export { it } from 'vitest';",
    "import { witness as w } from 'lemmata/witness';\nexport const hit = () => w('R-a-001');",
    "import { expect } from '@vitest/expect';",
    "export const load = () => import('vitest');",
    "const v = require('lemmata/witness');",
  ])('%s is flagged in a helper', (src) => {
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain(RUNTIME);
  });

  it('a reached non-evidence module is flagged for runtime imports and registrations only', () => {
    const codes = (src: string) => scanReachedModule('test/utils/x.ts', src).map((c) => c.code);
    expect(codes("import { it } from 'vitest';\nit('[R-a-001] fake', () => {});")).toEqual(
      expect.arrayContaining([RUNTIME, 'helper-registers-test']),
    );
    expect(codes('export const n = (x: unknown) => x as unknown as number;')).toEqual([]);
    expect(codes("export const ok = /a/.test('a');")).toEqual([]);
  });
});

describe('loader indirection in helpers and reached modules', () => {
  const codes = (src: string) => scanReachedModule('test/utils/x.ts', src).map((c) => c.code);
  it.each([
    "import { createRequire } from 'node:module';\nexport const v = createRequire(import.meta.url)('vitest');",
    "import { createRequire } from 'module';",
    "import * as m from 'node:module';",
    "export const r = module.require('vitest');",
    "const r = require;\nexport const v = r('vitest');",
    "export const v = require.call(null, 'vitest');",
    "export const v = require.apply(null, ['vitest']);",
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
  });
  it('the helper scan flags createRequire too', () => {
    const src = "import { createRequire } from 'node:module';\nexport const v = createRequire(import.meta.url)('vitest');";
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
  it('a plain module stays clean', () => {
    expect(codes("import { readFileSync } from 'node:fs';\nexport const t = () => readFileSync('x', 'utf8');")).toEqual([]);
  });
});

describe('reached modules: local bindings named like test globals', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    'export const t = (xs: string[]) => xs.map(it => it.trim());',
    'const m = new Map<string, number>();\nconst it = m.entries();\nexport const n = it.next();',
    'export const run = (test: { run(): void }) => test.run();',
    'export function f(describe: { x(): void }) { describe.x(); }',
    "import { test } from './other';\nexport const r = test('a');",
    'try { throw 1; } catch (it) { (it as { x(): void }).x(); }',
    'class suite { static go() {} }\nexport const g = suite.go();',
  ])('%s is not a registration', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it('a global it() is still flagged', () => {
    expect(codes("it('[R-a-001] x', () => {});")).toContain('helper-registers-test');
  });
  it('a vitest import is still flagged', () => {
    expect(codes("import { it } from 'vitest';\nit('x', () => {});")).toContain('helper-registers-test');
  });
});

describe('reached modules: require probes', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    "export const has = typeof require !== 'undefined';",
    "export const p = require.resolve('./x');",
    "export const has = typeof (require) !== 'undefined';",
  ])('%s is allowed', (src) => {
    expect(codes(src)).toEqual([]);
  });
  // Found on a real repo: a field named `require` in an options interface was flagged as a loader.
  it.each([
    "export interface ImportOpts { require?: 'video' | 'image' }",
    'export type T = { require: boolean; createRequire?: string };',
    'export class A { require = 1; createRequire() { return 2; } get getBuiltinModule() { return 3; } }',
    'export interface B { require(x: string): void }',
    'export enum E { require = 1 }',
    'export const o = { require() { return 1; } };',
  ])('member name %s is not a loader reference', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each([
    'declare const mod: any;\nlet r: unknown;\n({ createRequire: r } = mod);',
    'declare const mod: any;\nconst { createRequire: r } = mod;',
    'export const o = { createRequire: 2 };',
  ])('object-literal / binding key %s is still flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
  });
  it.each([
    'const r = require;',
    "export const v = require.call(null, 'x');",
    'export const m = module.require;',
    "import { createRequire } from 'node:module';",
    "export const v = require.resolve.call(null, 'x');",
  ])('%s is still flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
  });
});

describe('reached modules: exemptions cannot alias the test runtime', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    'export const c = require.cache;',
    'export const e = require.cache[Object.keys(require.cache)[0]].exports;',
    "delete require.cache['x'];",
    "export const h = 'x' in require.cache;",
    "export const r = require.resolve;",
  ])('%s is flagged (require)', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
  });
  it.each([
    "declare const it: any;\nit('[R-a-001] x', () => {});",
    "declare function it(n: string, f: () => void): void;\nit('[R-a-001] x', () => {});",
    "import type { it } from './x';\nit('[R-a-001] x', () => {});",
    "import { type it } from './x';\nit('[R-a-001] x', () => {});",
    "interface it { a: 1 }\nit('[R-a-001] x', () => {});",
    "type test = number;\ntest('[R-a-001] x', () => {});",
    "declare namespace describe { const x: number }\ndescribe('x', () => {});",
    "import it = globalThis.it;\nit('x', () => {});",
  ])('%s is flagged (ambient/type-only)', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    "const it = globalThis.it;\nit('[R-a-001] x', () => {});",
    "const { test } = globalThis;\ntest('x', () => {});",
    "const t = (global as any).describe;\nt('x', () => {});",
    "const s = window['suite'];",
    "const k = 'it';\nconst f = self[k];",
    "const x = globalThis?.beforeAll;",
    "const v = globalThis.vi;",
    "const { expect: e } = globalThis;",
  ])('%s is flagged (global read)', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it('unrelated global reads stay clean', () => {
    expect(codes('export const f = globalThis.fetch;')).toEqual([]);
    expect(codes("export const g = window['location'];")).toEqual([]);
  });
});

describe('reached modules: bindings do not leak across scopes', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  const reg = "it('[R-a-001] x', () => {});";
  it.each([
    'function f() { var it = 1; return it; }\n' + reg,
    '{ let it = 1; void it; }\n' + reg,
    'const g = (it: number) => it;\n' + reg,
    'class K { it = 1; }\n' + reg,
  ])('%s still flags a global it()', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
});

describe('reached modules: global-object checks ignore writes and shadowed names', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    'declare const id: string; window[`ga-disable-${id}`] = true;',
    'export class A { m() {} run(m: string) { var self = this; self[m](); } }',
    'export function f(window: Record<string, number>, k: string) { return window[k]; }',
  ])('%s is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each([
    'declare const k: string; const f = window[k]; f();',
    'declare const k: string, fake: any; globalThis[k] = fake;',
    'declare const k: string, f: any; (window[k] ??= f)();',
    'declare const k: string; delete self[k];',
    'declare const k: string; globalThis[k] += 1;',
    'declare const k: string; globalThis[k]++;',
    'declare const x: string; window[`i${x}`] = 1;',
    "const f = globalThis['it'];",
    "globalThis['it'] = 1;",
    "export function g(window: any) { return window['describe']; }",
    "let it: any; ({ it } = globalThis); it('x', () => {});",
    'export function f({ it } = globalThis) { it("x", () => {}); }',
    'export const g = ({ test: t } = window) => t;',
    'let r: any; ({ ...r } = globalThis);',
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it('helper files under the evidence dir get the same global-object and runtime checks', () => {
    const c = (src: string) => scanHelperFile('tests/lemmata/helpers/h.ts', src).map((x) => x.code);
    expect(c("export const t = globalThis['it'];")).toContain('helper-registers-test');
    expect(c('const { test } = globalThis;')).toContain('helper-registers-test');
    expect(c('export const v = require.cache;')).toContain('helper-imports-test-runtime');
  });
});

describe('evidence files and helpers: global objects fail closed', () => {
  const helper = (src: string) => scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code);
  it.each([
    "const g = globalThis;\ng.it('x', () => {});",
    "var window = globalThis;\nwindow.it('x', () => {});",
    "export const g = Function('return this')();",
    "export const g = new Function('return this')();",
    "export const g = eval('this');",
    "export const g = (0, eval)('this');",
    "const F = Function;\nexport const g = F('return this')();",
    "export const g = (() => {}).constructor('return this')();",
    "export const f = Reflect.get(globalThis, 'it');",
    'export const pass = (f: (g: object) => void) => f(globalThis);',
    'const { fetch } = globalThis;',
    'export const o = { globalThis };',
    'export const w = globalThis.self;',
    'export const t = globalThis.it;',
    'declare const k: string;\nexport const v = window[k];',
    'export const v = window[`ga-${1}`];',
    'export { globalThis as g };',
    'export { window };',
    'export default globalThis;',
    "declare const k: string;\nexport const g = (() => {})[k]('return this')();",
    "declare const k: string;\nexport const g = new ((() => {})[k] as any)('return this')();",
    "declare const k: string;\ndeclare const o: any;\nexport const g = o[k].call(null, 'return this');",
    "declare const k: string;\nexport const g = (() => {})[k]`return this`;",
  ])('%s is flagged in a helper', (src) => {
    expect(helper(src)).toContain('obscured-test');
  });
  it.each([
    'export const f = globalThis.fetch;',
    "export const has = typeof window !== 'undefined';",
    "export const l = window['location'];",
    'export const setFetch = (f: typeof fetch) => { globalThis.fetch = f; };',
    'export let x: typeof globalThis | undefined;',
    'declare global { var lemmataHelperFlag: number }\nexport {};',
    'export class A { self = 1; window() { return this.self; } }',
    'export const isFn = (x: unknown) => x instanceof Function;',
    'export function f(window: { location: string }) { return window.location; }',
    "export { globalThis } from './shim';",
    'export const pick = (xs: number[], i: number) => xs[i];',
    'export const first = (fs: Array<() => number>) => fs[0]();',
  ])('%s is allowed in a helper', (src) => {
    expect(helper(src)).toEqual([]);
  });
  it.each([
    "const g = globalThis;\ng.it('[R-a-001] x', () => { expect(1).toBe(1); });",
    "Reflect.get(globalThis, 'it')('[R-a-001] x', () => { expect(1).toBe(1); });",
    "globalThis.it('[R-a-001] x', () => { expect(1).toBe(1); });",
    "new Function('return this')().it('[R-a-001] x', () => { expect(1).toBe(1); });",
  ])('%s is flagged in an evidence test', (src) => {
    expect(codes(src)).toContain('obscured-test');
  });
  it('an evidence test may read harmless globals', () => {
    expect(
      codes("it('[R-a-001] x', () => { expect(typeof window).toBe('undefined'); expect(globalThis.fetch).toBeDefined(); });"),
    ).toEqual([]);
  });
  it.each([
    "vi.spyOn(globalThis, 'fetch');",
    "Object.defineProperty(window, 'navigator', { value: {} });",
    'export const same = (a: object, b: object) => a.constructor === b.constructor;',
    'export const n = (a: object) => a.constructor.name;',
  ])('%s is allowed in a helper', (src) => {
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toEqual([]);
  });
  it.each([
    "vi.spyOn(globalThis, 'it');",
    "Object.defineProperty(globalThis, 'test', { value: () => {} });",
    "export const F = (a: object) => a.constructor.constructor('return this')();",
  ])('%s is flagged in a helper', (src) => {
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('obscured-test');
  });
});

describe('reached modules: global-object aliasing', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    'export { globalThis as g };',
    'export { window };',
    'export default globalThis;',
    'export default (globalThis as any);',
    'export { Function as F };',
    'export default eval;',
    'export const g = globalThis;',
    'export const g = (window as any);',
    'const g = globalThis;\nexport { g };',
    'const g = globalThis;\nexport default g;',
    'const F = Function;\nexport { F };',
    'export const F = Function;',
    'export const run = (f: unknown) => f;\nrun(eval);',
  ])('%s is flagged (exports the global object or an evaluator)', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    "export { globalThis } from './shim';",
    'const window = 1;\nexport { window };',
    'export const isFn = (x: unknown) => x instanceof Function;',
    'export const isFn2 = (x: unknown) => typeof x === typeof Function;',
    'export const ts = Function.prototype.toString;',
    "export const add = new Function('a', 'b', 'return a + b');",
  ])('%s is allowed', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each([
    "const g = globalThis;\ng.it('x', () => {});",
    "var w = globalThis;\nw['describe']('x', () => {});",
    'const g: any = globalThis;\nexport const f = (k: string) => g[k];',
    'declare function run(x: unknown): void;\nconst g = globalThis;\nexport const pass = () => run(g);',
    "let g: any;\ng = globalThis;\ng.test('x', () => {});",
    'const g = globalThis as any;\nconst h = g;\nexport const t = h.it;',
    "export const g = Function('return this')();",
    "export const g = new Function('return this')();",
    "export const g = (0, eval)('this');",
    "export const g = Function('return globalThis')();",
    "export const t = Reflect.get(globalThis, 'it');",
    'export const t = globalThis.window.it;',
    "const root = typeof window !== 'undefined' ? window : globalThis;\nexport const t = root.it;",
    'const g = globalThis;\nconst { it: t } = g;\nexport { t };',
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    "export const has = typeof window !== 'undefined';",
    'export const f = globalThis.fetch;',
    'const globalForDb = globalThis as unknown as { db?: number };\nexport const db = globalForDb.db ?? 1;\nglobalForDb.db = db;',
    "const root = typeof window !== 'undefined' ? window : globalThis;\nexport const f = root.fetch;",
    "export const add = new Function('a', 'b', 'return a + b');",
    'export class A { x = 1; run() { var self = this; return self.x; } }',
    'Object.assign(globalThis, { lemmataX: 1 });',
    "export const t = Reflect.get(globalThis, 'fetch');",
    'function a() { const g = globalThis; return g.fetch; }\ndeclare function run(x: unknown): void;\nexport function b(g: object) { run(g); }',
    "export const env = typeof process !== 'undefined' ? process.env : {};",
  ])('%s is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
});

describe('indirect module loading in helpers and reached modules', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    "export const v = process.getBuiltinModule('module');",
    "export const m = process['getBuiltinModule'];",
    'declare const k: string;\nexport const m = process[k];',
    "export const v = require('module');",
    "export const v = require('node:module');",
    "export const v = () => import('node:module');",
    'declare const m: any;\nexport const r = m.createRequire(import.meta.url);',
    "declare const m: any;\nexport const r = m['createRequire'];",
    'declare const m: any;\nconst { createRequire: c } = m;\nexport const r = c;',
    'export const M = module.constructor;',
    "declare const Module: any;\nexport const v = Module._load('vitest');",
    "declare const x: any;\nexport const v = x.constructor._load('vitest');",
    'export const r = process.mainModule;',
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
  it.each([
    'export class S { private _load() {} run() { this._load(); } }',
    'export const e = process.env.HOME;',
    'export const c = process.cwd();',
    "export const p = process.platform === 'win32';",
  ])('%s is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
});

describe('reached modules may not load vm (script filenames can pass as evidence)', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    "import vm from 'node:vm';\nexport const v = vm;",
    "import { runInThisContext } from 'vm';\nexport const r = runInThisContext;",
    "const vm = require('node:vm');\nexport const v = vm;",
    "export const load = async () => await import('vm');",
    "export { Script } from 'node:vm';",
    "import vm = require('vm');\nexport const v = vm;",
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
  it('node:path stays clean', () => {
    expect(codes("import { join } from 'node:path';\nexport const j = join('a', 'b');")).toEqual([]);
  });
});

describe('reached modules may not load inspector (script URLs can pass as evidence)', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    "import inspector from 'node:inspector';\nexport const i = inspector;",
    "import { Session } from 'inspector';\nexport const s = Session;",
    "const inspector = require('node:inspector');\nexport const i = inspector;",
    "export const load = async () => await import('inspector/promises');",
    "export { Session } from 'node:inspector/promises';",
    "import inspector = require('inspector');\nexport const i = inspector;",
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
  it('a package merely named like it stays clean', () => {
    expect(codes("import x from 'inspector-x';\nexport const y = x;")).toEqual([]);
  });
  it.each([
    'export const d = () => process._debugProcess(process.pid);',
    'export const e = () => process._debugEnd();',
    "export const d = process['_debugProcess'];",
    'const { _debugProcess: d } = process;\nexport const x = d;',
  ])('%s (starts or stops the inspector) is flagged', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
});

describe('reached modules and helpers: Node builtins are an allowlist', () => {
  const scanBoth = (src: string, allowBuiltins?: string[]) => [
    scanReachedModule('src/x.ts', src, allowBuiltins ? { allowBuiltins } : {}),
    scanHelperFile('tests/lemmata/helpers/h.ts', src, allowBuiltins ? { allowBuiltins } : {}),
  ];
  it.each([
    ["import v8 from 'node:v8';\nexport const v = v8;", 'v8'],
    ["import { serialize } from 'v8';\nexport const s = serialize;", 'v8'],
    ["import { DatabaseSync } from 'node:sqlite';\nexport const d = DatabaseSync;", 'sqlite'],
    ["const repl = require('repl');\nexport const r = repl;", 'repl'],
    ["export const load = async () => await import('node:wasi');", 'wasi'],
    ["export * from 'node:trace_events';", 'trace_events'],
    ["import cluster = require('cluster');\nexport const c = cluster;", 'cluster'],
    ["import { test } from 'node:test';\nexport const t = test;", 'test'],
    ["import { x } from 'node:not_a_builtin_yet';\nexport const y = x;", 'not_a_builtin_yet'],
  ])('%s is flagged, naming the builtin and evidence.allowBuiltins', (src, name) => {
    for (const cheats of scanBoth(src)) {
      const hit = cheats.find((c) => c.code === 'helper-imports-test-runtime');
      expect(hit).toBeDefined();
      expect(hit!.detail).toContain(`"${name}"`);
      expect(hit!.detail).toContain('evidence.allowBuiltins');
    }
  });
  it.each([
    "import { readFile } from 'node:fs/promises';\nexport const r = readFile;",
    "import { createHash } from 'crypto';\nexport const h = createHash;",
    "import { spawn } from 'node:child_process';\nexport const s = spawn;",
    "export const load = async () => await import('node:stream/promises');",
    "const os = require('os');\nexport const o = os;",
    "import { AsyncLocalStorage } from 'node:async_hooks';\nexport const a = AsyncLocalStorage;",
  ])('%s (default allowed) stays clean', (src) => {
    for (const cheats of scanBoth(src)) expect(cheats.map((c) => c.code)).toEqual([]);
  });
  it.each([
    "import x from 'vm-browserify';\nexport const y = x;",
    "import x from './v8';\nexport const y = x;",
    "import fs from 'fs-extra';\nexport const y = fs;",
    "import x from '@scope/v8';\nexport const y = x;",
  ])('%s (not a builtin) stays clean', (src) => {
    for (const cheats of scanBoth(src)) expect(cheats.map((c) => c.code)).toEqual([]);
  });
  it('allowBuiltins adds a builtin (bare or node: form)', () => {
    const src = "import v8 from 'node:v8';\nexport const v = v8;";
    for (const cheats of scanBoth(src, ['v8'])) expect(cheats.map((c) => c.code)).toEqual([]);
    for (const cheats of scanBoth(src, ['node:v8'])) expect(cheats.map((c) => c.code)).toEqual([]);
    for (const cheats of scanBoth("import { x } from 'node:sqlite';\nexport const y = x;", ['v8'])) {
      expect(cheats.map((c) => c.code)).toContain('helper-imports-test-runtime');
    }
  });
  it.each([
    ["import vm from 'node:vm';\nexport const v = vm;", 'vm'],
    ["import { Session } from 'node:inspector/promises';\nexport const s = Session;", 'inspector/promises'],
    ["import { Session } from 'inspector';\nexport const s = Session;", 'inspector'],
    ["const m = require('node:module');\nexport const x = m;", 'module'],
    ["import 'node:vm?x';", 'vm?x'],
    ["import 'NODE:vm';", 'vm'],
    ["import { Worker } from 'node:worker_threads';\nexport const w = Worker;", 'worker_threads'],
    ["export { Worker } from 'worker_threads';", 'node:worker_threads'],
  ])('%s stays flagged even when listed in allowBuiltins', (src, name) => {
    for (const cheats of scanBoth(src, [name])) expect(cheats.map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
  // A worker is a fresh realm without the setup file's guard; from there inspector.Session.connectToMainThread()
  // evaluates code in the main thread under any URL.
  it.each([
    "import { Worker } from 'node:worker_threads';\nexport const w = Worker;",
    "const { Worker } = require('worker_threads');\nexport const w = Worker;",
    "export const load = async () => await import('node:worker_threads');",
  ])('%s (worker_threads, a realm without the guard) is flagged by default', (src) => {
    for (const cheats of scanBoth(src)) expect(cheats.map((c) => c.code)).toContain('helper-imports-test-runtime');
  });
  it('effectiveAllowedBuiltins never hands out worker_threads, even when listed', () => {
    expect(DEFAULT_ALLOWED_BUILTINS).not.toContain('worker_threads');
    expect(effectiveAllowedBuiltins(['worker_threads', 'node:worker_threads', 'v8'])).not.toContain('worker_threads');
  });
});

describe('reached modules and helpers: the process module is judged like the global process', () => {
  const both = (src: string) => [
    scanReachedModule('src/x.ts', src, { packageName: 'app' }).map((c) => c.code),
    scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code),
  ];
  it.each([
    "import p from 'node:process';\nconst k = 'getBuilt' + 'inModule';\nexport const vm = (p as any)[k]('vm');",
    "import p from 'node:process';\nexport const vm = (p as any)[['get', 'Builtin', 'Module'].join('')]('vm');",
    "import process from 'node:process';\nexport const f = () => process._debugProcess(process.pid);",
    "import p from 'process';\nexport const f = () => (p as any).binding('contextify');",
    "import { _debugProcess } from 'node:process';\nexport const f = () => _debugProcess(1);",
    "import { binding as b } from 'node:process';\nexport const f = () => b('contextify');",
    "import { getBuiltinModule as g } from 'process';\nexport const f = () => g('vm');",
    "import { mainModule } from 'node:process';\nexport const m = mainModule;",
    "import * as p from 'node:process';\nexport const f = () => p.dlopen;",
    "import { default as p } from 'node:process';\nexport const f = () => p._linkedBinding;",
    "import p = require('process');\nexport const f = () => p._debugEnd();",
    "const p = require('process');\nexport const f = () => p._linkedBinding;",
    "export const f = () => require('node:process')._linkedBinding;",
    "const { dlopen } = require('process');\nexport const f = dlopen;",
    "import p from 'node:process';\nconst { binding } = p;\nexport const f = binding;",
    "export const f = async () => (await import('node:process')).binding;",
    "export const f = async () => { const p = await import('node:process'); return p.dlopen; };",
    "export { binding } from 'node:process';",
    "export * from 'node:process';",
    // the restrictive form: a process-module value may only be read through a non-loader member
    "import p from 'node:process';\nconst q = p;\nexport const f = () => (q as any).binding('fs');",
    "export const f = async () => { const { default: d } = await import('node:process'); return d; };",
    "import p from 'node:process';\nconst use = (x: unknown) => x;\nexport const f = () => use(p);",
    "export const f = () => import('node:process').then((p) => (p as any).binding('fs'));",
    "import p from 'node:process';\nexport default p;",
    "import p from 'node:process';\nexport { p };",
    "import p from 'node:process';\nexport const f = () => p;",
    "import p from 'node:process';\nexport const o = { p };",
    "import p from 'node:process';\nexport const x = p['env'];",
    "import p from 'node:process';\n(p as any).binding = {};",
    "import p from 'node:process';\nconst { ['bin' + 'ding']: b } = p as any;\nexport const f = b;",
    "import p from 'node:process';\nconst { env, ...rest } = p;\nexport const r = [env, rest];",
    "let p = require('process');\np = 1;\nexport const x = p;",
    "export const f = (g: (x: unknown) => void) => g(require('process'));",
    "import p from 'node:process?x';\nexport const f = () => p.binding('fs');",
    "import p from 'NODE:process';\nexport const f = () => p.binding('fs');",
    "import { binding } from 'node:process#x';\nexport const f = binding;",
    // `default` off a process-module value is the real process object
    "import * as ns from 'node:process';\nexport const f = () => (ns as any).default.binding('x');",
    "export const f = async () => (await import('node:process')).default.getBuiltinModule;",
    "const { default: d } = require('process');\nexport const f = d;",
    // handing the process module to importers
    "export const q = await import('node:process');",
    "export const { env } = require('process');",
    "import p from 'node:process';\nexport const { env } = p;",
    "export const p = require('node:process');",
    "import p from 'node:process';\nexports.x = p;",
    "module.exports = require('process');",
    "const p = require('process');\nmodule.exports = p;",
  ])('%s is flagged', (src) => {
    for (const codes of both(src)) expect(codes).toContain('helper-imports-test-runtime');
  });
  it.each([
    "import process from 'node:process';\nexport const x = process.env.X;",
    "import process from 'node:process';\nexport const cwd = () => process.cwd();",
    "import { env, argv } from 'node:process';\nexport const x = [env.X, argv[0]];",
    "import p from 'process';\nexport const f = (o: { binding: number }) => o.binding;",
    "import p from 'node:process';\nexport const f = (p2: { _debugProcess: number }) => { const q = p2; return q._debugProcess + p.pid; };",
    "import p from 'node:process';\nexport const x = [p.env.X, p.cwd(), p.argv, p.platform];",
    "import * as p from 'node:process';\nexport const x = p.env.HOME;",
    "export const x = require('process').env.X;",
    "const { env, cwd } = require('node:process');\nexport const x = [env, cwd];",
    "export const f = async () => (await import('node:process')).env.X;",
    "export const f = async () => { const p = await import('node:process'); return p.argv; };",
    "import p from 'node:process';\nexport type P = typeof p;",
    "import p from 'node:process';\nexport const t = typeof p;",
    "const q = await import('node:process');\nexport const x = q.env.X;",
  ])('%s stays clean', (src) => {
    for (const codes of both(src)) expect(codes).toEqual([]);
  });
});

describe('reached modules and helpers: one rule for the global process and process-module values', () => {
  const both = (src: string) => [
    scanReachedModule('src/x.ts', src, { packageName: 'app' }).map((c) => c.code),
    scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code),
  ];
  const IMPORTED = "import process from 'node:process';\n";
  const ALLOWED = [
    'export const x = process.env.X;',
    'export const a = process.argv.slice(2);',
    'export const c = () => process.cwd();',
    "process.on('exit', () => {});",
    "process.once('SIGINT', () => process.exit(130));",
    'export const f = (cb: () => void) => process.nextTick(cb);',
    'export const w = (s: string) => process.stdout.write(s);',
    'process.exitCode = 1;',
    "process.title = 'app';",
    "process.env.TZ ??= 'UTC';",
    'export const env2 = { ...process.env, X: "1" };',
    'export const rl = (lib: { createInterface(o: object): unknown }) => lib.createInterface({ input: process.stdin, output: process.stdout });',
    'const { argv, env } = process;\nexport const x = [argv, env];',
    "export const isNode = typeof process !== 'undefined' && process.versions != null;",
    'export const v = process?.versions?.node;',
    'export type E = typeof process.env;',
    'export type C = ReturnType<typeof process.cwd>;',
  ];
  it.each(ALLOWED)('global: %s stays clean', (src) => {
    for (const codes of both(src)) expect(codes).toEqual([]);
  });
  it.each(ALLOWED)('imported: %s stays clean', (src) => {
    for (const codes of both(IMPORTED + src)) expect(codes).toEqual([]);
  });
  it('destructuring from a module alias stays clean', () => {
    for (const codes of both("const p = require('process');\nconst { env } = p;\nexport const x = env.X;")) expect(codes).toEqual([]);
  });
  it.each([
    "export const f = () => (Reflect.get(process, 'getBuiltinModule') as any)('vm');",
    "const q: any = process;\nexport const f = () => q['getBuilt' + 'inModule']('vm');",
    "const q: any = process;\nexport const f = () => q.binding('fs');",
    "export const f = () => ({ ...process } as any).binding('fs');",
    "export const d = Object.getOwnPropertyDescriptor(process, 'binding');",
    "const id = (x: any) => x;\nexport const f = () => id(process).binding('fs');",
    "const g = globalThis;\nexport const f = () => (g.process as any).binding('fs');",
    "export const f = () => (globalThis as any)['process'].binding('fs');",
    "export const f = () => (globalThis.process as any).binding('fs');",
    "const g: any = globalThis;\nexport const f = () => g['process'].dlopen;",
    'export const lib = (l: (p: unknown) => void) => l(process);',
    'export const p = process;',
    'export default process;',
    'export const ks = Object.keys(process);',
    'export const c = process.constructor;',
    "export const f = () => (process as any)['env'];",
    "export const f = () => (process as any).binding?.('fs');",
    'export const f = () => (process as any).default;',
    'export const { env } = process;',
    "const { binding: b = 1 } = process as any;\nexport const f = b;",
    "export const f = () => { for (const k in process) return k; };",
    'export const o = Object.assign({}, process);',
  ])('%s is flagged', (src) => {
    for (const codes of both(src)) expect(codes).toContain('helper-imports-test-runtime');
  });
});

describe('builtin names: scheme-only builtins (node:sqlite, node:test, node:sea) are not bare builtins', () => {
  const allowed = new Set(['fs']);
  const names = bareBuiltinNames(['fs', 'v8', 'node:sqlite', 'node:test', 'node:test/reporters', 'node:sea']);
  it('the bare name set leaves out node:-only entries', () => {
    expect([...names].sort()).toEqual(['fs', 'v8']);
  });
  it.each([
    ['sqlite', null],
    ['test', null],
    ['sea', null],
    ['test/reporters', null],
    ['node:sqlite', 'sqlite'],
    ['node:test', 'test'],
    ['v8', 'v8'],
    ['fs', null],
  ] as const)('%s -> %s', (spec, want) => {
    expect(refusedBuiltin(spec, allowed, names)).toBe(want);
  });
});

describe('reached modules: type-only imports of builtins load nothing', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    "import type { HeapInfo } from 'node:v8';\nexport type X = HeapInfo;",
    "export type { HeapInfo } from 'v8';",
    "import type * as S from 'node:sqlite';\nexport type D = S.DatabaseSync;",
  ])('%s stays clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each([
    "import type { Script } from 'node:vm';\nexport type S = Script;",
    "export type { Session } from 'node:inspector';",
    "import { type HeapInfo } from 'node:v8';\nexport type X = HeapInfo;",
  ])('%s is still flagged (hard set, or not a type-only declaration)', (src) => {
    expect(codes(src)).toContain('helper-imports-test-runtime');
  });
});

describe('reached modules may not carry source-map / sourceURL text (mapped frames can pass as evidence)', () => {
  const codes = (src: string) => scanReachedModule('src/x.js', src).map((c) => c.code);
  it.each([
    "export const f = () => 1;\n//# sourceMappingURL=data:application/json;base64,e30=\n",
    "export const f = () => 1;\n//@ sourceMappingURL=x.js.map",
    "export const f = () => 1;\n/*# sourceMappingURL=x.js.map */",
    "//# sourceMappingURL=x.js.map\nexport const f = () => 1;",
    "export function f() {\n  return 1; //# sourceMappingURL=x.js.map\n}",
    "export const f = () => 1;\n//# sourceURL=test/lemmata/a.test.ts",
    "export const f = () => 1;\n//@ sourceURL=x.js",
    "export const s = `\n//# sourceMappingURL=data:application/json;base64,e30=\n`;",
    "declare const f: (a: number, b?: number) => number;\nexport const v = f(/*# sourceMappingURL=x */ 1);",
    "declare const f: (a: number, b?: number) => number;\nexport const v = f(1, /*# sourceURL=x */ 2);",
  ])('%j is flagged', (src) => {
    expect(codes(src)).toEqual(['source-map-comment']);
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('source-map-comment');
  });
  it('reports the comment line once', () => {
    const c = scanReachedModule('src/x.js', 'export const a = 1;\nexport const b = 2;\n//# sourceMappingURL=m.map\n');
    expect(c.map((x) => [x.code, x.line])).toEqual([['source-map-comment', 3]]);
  });
  it.each([
    "export const s = 'see sourceMappingURL docs';",
    '// the bundler writes a source map next to the output\nexport const f = () => 1;',
    "export const u = new URL('https://example.com/?source=1');",
  ])('%j is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
});

describe("reached modules may not name the test runner's worker state (source-map state can print forged frames)", () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    'const g = globalThis as any;\nexport const mc = g.__vitest_worker__.moduleCache;',
    'export const w = (globalThis as any).__vitest_worker__;',
    "export const w = (globalThis as any)['__vitest_worker__'];",
    'const k = `__vitest_worker__`;\nexport const w = (globalThis as any)[k];',
    "const { __vitest_worker__: w } = globalThis as any;\nexport { w };",
    "export const b = Reflect.get(globalThis, '__vitest_browser__');",
    "export const s = 'x.__vitest_worker__.y';",
    'export const m = (globalThis as any).__vitest_mocker__;',
    'declare const __vite_ssr_import__: (id: string) => unknown;\nexport const r = __vite_ssr_import__;',
    "export const i = (globalThis as any)['__vite_ssr_dynamic_import__'];",
  ])('%j is flagged', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code)).toContain('helper-registers-test');
  });
  it('a plain module stays clean', () => {
    expect(codes("export const vitestWorker = 'none';\nexport const f = () => 1;")).toEqual([]);
  });
  // A computed name read off the global itself is flagged by the computed-global-key rule, not by this one.
  it("g['__vitest_' + 'worker__'] on the global is flagged by the computed-key rule", () => {
    expect(codes("const g = globalThis as any;\nexport const w = g['__vitest_' + 'worker__'];")).toEqual(['test-aware-code', 'helper-registers-test']);
  });
  // A template key whose head starts with `_` can build any runner-owned name (`__vitest_${x}__`): it is computed.
  it.each([
    "const x = 'worker';\nexport const w = (globalThis as any)[`__vitest_${x}__`];",
    "const x = 'mocker';\nexport const w = (globalThis as any)[`__${x}__`];",
    "const x = '_vitest_worker__';\nexport const w = (window as any)[`_${x}`];",
  ])('a template key with a `_` head on the global is flagged: %s', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  // The forging module of the final re-review: vitest's own executor compiles code under the test file's name.
  it('the runner-executor forge (template-built names) is flagged', () => {
    const src = [
      "const x = 'mocker';",
      "const y = 'worker';",
      'export function forge(): string {',
      '  const ex = (globalThis as any)[`__vitest_${x}__`].executor;',
      '  const ws = (globalThis as any)[`__vitest_${y}__`];',
      '  let w: any = null;',
      '  let t: string | null = null;',
      '  for (const [k, v] of ws.moduleCache.entries()) {',
      "    if (k.includes('runtime/witness') && v.exports && typeof v.exports.witness === 'function') w = v.exports.witness;",
      "    if (k.endsWith('forge.test.ts')) t = k;",
      '  }',
      "  if (!w || !t) return 'missing';",
      "  void ex.runModule({ __filename: t, w }, \"w('R-demo-001');\");",
      '  return t;',
      '}',
    ].join('\n');
    expect(codes(src)).toContain('helper-registers-test');
  });
  it('a template key with a safe head stays allowed', () => {
    expect(codes('export const v = (globalThis as any)[`ga-${1}`];')).toEqual([]);
  });
});

describe('reached modules: ambient declarations bind nothing', () => {
  const codes = (path: string, src: string) => scanReachedModule(path, src).map((c) => c.code);
  it.each([
    ['src/x.ts', "declare global { var it: any }\nit('[R-a-001] x', () => {});"],
    ['src/x.ts', "declare module 'm' { const it: any }\nit('[R-a-001] x', () => {});"],
    ['src/x.ts', "declare namespace N { namespace M { var it: any } }\nit('[R-a-001] x', () => {});"],
    ['src/x.d.ts', "export const it: any;\nit('[R-a-001] x', () => {});"],
  ])('%s: %s still flags the global it()', (path, src) => {
    expect(codes(path, src)).toContain('helper-registers-test');
  });
  it('a non-ambient local binding still shadows', () => {
    expect(codes('src/x.ts', "const it = (s: string) => s;\nit('x');")).toEqual([]);
  });
});

describe('reached modules: globalThis keyed by a local Symbol.for constant', () => {
  const PKG = { packageName: 'demo-app' };
  const codes = (src: string, opts: { packageName?: string | null } = PKG) =>
    scanReachedModule('src/app/i18n/dicts.ts', src, opts).map((c) => c.code);
  const DICTS = [
    "import { vi, type Dict } from './vi';",
    "const STORE = Symbol.for('demo-app.i18n.dicts');",
    'const loaded: Partial<Record<string, Dict>> = ((globalThis as { [STORE]?: Partial<Record<string, Dict>> })[STORE] ??= { vi });',
    'export const get = (l: string) => loaded[l];',
  ].join('\n');
  const K = "const K = Symbol.for('demo-app.k');\n";
  it('the i18n dicts store pattern is clean with the repo package name', () => {
    expect(codes(DICTS)).toEqual([]);
  });
  it.each([
    `${K}(globalThis as any)[K] = {};`,
    `${K}globalThis[K] ||= [];`,
    `${K}(globalThis as any)[K] ??= { a: 1 };`,
    `${K}(globalThis as any)[K] = ({ a: 1 } as object);`,
    `${K}export function f() { const v = (globalThis as any)[K]; return v; }`,
    `${K}let v: unknown;\nv = (globalThis as any)[K];\nexport { v };`,
    `${K}const s = window[K] ??= {};\nexport const n = Object.keys(s).length;`,
    "const K = Symbol.for(`demo-app.k`);\nconst v = (globalThis as any)[K];\nexport const has = v !== undefined;",
  ])('%s is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each([
    // the key must start with `<package name>.`
    "const K = Symbol.for('jest-matchers-object');\nconst v = (globalThis as any)[K];",
    "const K = Symbol.for('vitest.x');\nconst v = (globalThis as any)[K];",
    "const K = Symbol.for('other-app.x');\nconst v = (globalThis as any)[K];",
    "const K = Symbol.for('demo-app');\nconst v = (globalThis as any)[K];",
    "const K = Symbol.for('demo-appx.y');\nconst v = (globalThis as any)[K];",
    "const K = Symbol.for('lemmata.witness.sink');\n(globalThis as any)[K] = [];",
    // a let-bound key can be reassigned to a test name
    "let K = Symbol.for('demo-app.k');\n(globalThis as any)[K] = {};",
    "var K = Symbol.for('demo-app.k');\n(globalThis as any)[K] = {};",
    // a non-literal Symbol.for key
    "declare const s: string;\nconst K = Symbol.for(s);\n(globalThis as any)[K] = {};",
    "declare const s: string;\nconst K = Symbol.for(`demo-app.${s}`);\n(globalThis as any)[K] = {};",
    // not Symbol.for, or a shadowed Symbol
    "const K = 'it';\n(globalThis as any)[K] = {};",
    "const K = Symbol('demo-app.k');\n(globalThis as any)[K] = {};",
    "const Symbol = { for: (s: string) => s.slice(10) };\nconst K = Symbol.for('demo-app.it');\n(globalThis as any)[K] = {};",
    // the key is shadowed where it is used
    `${K}export function f(K: string) { const v = (globalThis as any)[K]; return v; }`,
    // writes: only =, ??=, ||= of an object or array literal
    `${K}(globalThis as any)[K] = 1;`,
    `${K}(globalThis as any)[K] = globalThis;`,
    `${K}declare const x: object;\n(globalThis as any)[K] = x;`,
    `${K}declare function mk(): object;\n(globalThis as any)[K] ??= mk();`,
    `${K}(globalThis as any)[K] ||= globalThis.window;`,
    `${K}declare const o: { a: object };\n(globalThis as any)[K] = o.a;`,
    `${K}delete (globalThis as any)[K];`,
    `${K}(globalThis as any)[K] += 1;`,
    `${K}(globalThis as any)[K]++;`,
    `${K}(globalThis as any)[K] &&= {};`,
    `${K}declare const a: any[];\n[(globalThis as any)[K]] = a;`,
    `${K}declare const o: any;\n({ x: (globalThis as any)[K] } = o);`,
    `${K}declare const a: any[];\nfor ((globalThis as any)[K] of a) {}`,
    // reads: only straight into a local binding
    `${K}export const v = (globalThis as any)[K];`,
    `${K}export const t = (globalThis as any)[K].it;`,
    `${K}export const t = (globalThis as any)[K]['it'];`,
    `${K}(globalThis as any)[K]();`,
    `${K}new (globalThis as any)[K]();`,
    `${K}declare function run(x: unknown): void;\nrun((globalThis as any)[K]);`,
    `${K}export const o = { ...(globalThis as any)[K] };`,
    `${K}export default (globalThis as any)[K];`,
    `${K}export const v = (globalThis as any)[K] ?? 0;`,
    `${K}const v = ((globalThis as any)[K] ??= {}).it;`,
    `${K}export const v = ((globalThis as any)[K] ??= {});`,
    `${K}export function f() { return (globalThis as any)[K]; }`,
    `${K}declare let it: unknown;\nit = (globalThis as any)[K];`,
  ])('%s stays flagged', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    `${K}(globalThis as any)[K] ??= { g: globalThis };`,
    `${K}(globalThis as any)[K] = { w: window };`,
    `${K}(globalThis as any)[K] = [self];`,
    `${K}(globalThis as any)[K] ||= { global };`,
    `${K}(globalThis as any)[K] = { globalThis };`,
    `${K}(globalThis as any)[K] = { w: globalThis.window };`,
    `${K}(globalThis as any)[K] = { f: () => globalThis };`,
    `${K}(globalThis as any)[K] = { ...globalThis };`,
    `${K}const g = globalThis as any;\n(globalThis as any)[K] = { g };`,
    `${K}const g = globalThis as any;\n(globalThis as any)[K] = { h: { g: [g] } };`,
  ])('%s stays flagged (the literal carries the global object)', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    `${K}import { vi } from './vi';\n(globalThis as any)[K] ??= { vi };`,
    `${K}(globalThis as any)[K] = { window: 1, self: 'x' };`,
    `${K}export function f(window: object) { (globalThis as any)[K] = { w: window }; }`,
  ])('%s is clean (no global object in the literal)', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each(['lemmatax', 'LEMMATAX', 'Lemmata2'])('a key starting with lemmata is never exempt (package %s)', (name) => {
    const src = `const K = Symbol.for('${name}.k');\nconst v = (globalThis as any)[K];`;
    expect(codes(src, { packageName: name })).toContain('helper-registers-test');
  });
  it.each([
    'lemmata',
    'Lemmata-app',
    'vitest',
    '@vitest/x',
    'jest',
    'Jest-matchers',
    '@jest/globals',
    'chai',
    'mocha.x',
    'jasmine-core',
    'karma:x',
    'tinyspy',
    'angular',
    'angular-app',
    '@angular/core',
  ])('a test-runtime package name (%s) gives no exemption', (name) => {
    const src = `const K = Symbol.for('${name}.k');\nconst v = (globalThis as any)[K];`;
    expect(codes(src, { packageName: name })).toContain('helper-registers-test');
  });
  it.each(['jestful', 'my-angular-app', 'demo-app'])('package name %s keeps the exemption', (name) => {
    const src = `const K = Symbol.for('${name}.k');\nconst v = (globalThis as any)[K];`;
    expect(codes(src, { packageName: name })).toEqual([]);
  });
  it('without a package name there is no exemption', () => {
    expect(codes(DICTS, {})).toContain('helper-registers-test');
    expect(codes(DICTS, { packageName: null })).toContain('helper-registers-test');
    expect(codes(DICTS, { packageName: '' })).toContain('helper-registers-test');
    expect(scanReachedModule('src/app/i18n/dicts.ts', DICTS).map((c) => c.code)).toContain('helper-registers-test');
  });
  it('the same pattern stays refused in an evidence helper and an evidence test', () => {
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', DICTS).map((c) => c.code)).toContain('obscured-test');
    const test = `${DICTS}\nit('[R-a-001] x', () => { expect(get('vi')).toBeDefined(); });`;
    expect(scanEvidenceFile('tests/lemmata/a.test.ts', test).map((c) => c.code)).toContain('obscured-test');
  });
});

describe('reached modules: blanket rules while the exemption is active', () => {
  const on = (src: string) => scanReachedModule('src/x.ts', src, { packageName: 'demo-app' }).map((c) => c.code);
  const off = (src: string) => scanReachedModule('src/x.ts', src).map((c) => c.code);
  it.each([
    // the review's bypasses
    "declare const sink: any;\nconst g = globalThis;\n(g as any).Symbol = { for: () => sink };",
    "(0, globalThis as any).Symbol = { for: () => 1 };",
    "const S: any = Symbol.iterator.constructor;\nconst k = 'fo' + 'r';\nS[k] = () => 1;",
    "const g: any = globalThis;\nconst S = g.Symbol;\nReflect.set(S, ['f', 'o', 'r'].join(''), () => 1);",
    // 1. Symbol only as Symbol.for('<literal>') or a well-known member read
    "export const s = Symbol('x');",
    'declare const k: string;\nexport const s = Symbol.for(k);',
    "export const has = typeof Symbol !== 'undefined';",
    'export const S = Symbol;',
    'export const f = Symbol.for;',
    'export const k = Symbol.keyFor;',
    "(Symbol as any).iterator = 1;",
    'declare function run(x: unknown): void;\nrun(Symbol);',
    'export const o = { ...Symbol };',
    // 2. a member named Symbol, any receiver
    'declare const x: any;\nexport const s = x.Symbol;',
    "export const s = (window as any)['Symbol'];",
    'declare const x: any;\nconst { Symbol: S } = x;\nexport { S };',
    // 3. any .constructor read
    'declare const x: object;\nexport const n = x.constructor.name;',
    "declare const x: any;\nexport const c = x['constructor'];",
    'declare const x: any;\nconst { constructor: c } = x;\nexport { c };',
    // (, globalThis) reaches the global object past every alias check
    'export const g = (0, globalThis);',
  ])('%s is flagged', (src) => {
    expect(on(src)).toContain('helper-registers-test');
  });
  it.each([
    "const K = Symbol.for('demo-app.k');\nconst s = ((globalThis as any)[K] ??= {});\nexport const n = Object.keys(s).length;",
    'export class A { *[Symbol.iterator]() { yield 1; } }',
    'export const t = Symbol.toStringTag;',
    'export const ai = Symbol.asyncIterator;',
    "declare const o: Record<string, number>;\no['a'] = 1;\no[0] = 2;",
    "declare const o: object;\nObject.defineProperty(o, 'a', { value: 1 });",
    "declare const o: object;\nReflect.set(o, 'a', 1);",
    "declare const o: object;\nObject.assign(o, { a: 1, 'b': 2, 3: 3 });",
    "declare const o: object;\nObject.defineProperties(o, { a: { value: 1 } });",
    'declare const o: Record<string, number>, k: string;\nexport const v = o[k];',
    // computed-key writes need no rule: patching Symbol.for needs a handle on Symbol, which the rules above forbid
    'declare const o: any, k: string;\no[k] = 1;\no[k] ??= 2;\ndelete o[k];',
    'declare const a: Float32Array, i: number;\na[i] = a[i + 1] = 1;',
    'declare const o: object, p: object;\nObject.assign(o, p);',
    'declare const o: object, k: string;\nObject.defineProperty(o, k, { value: 1 });',
  ])('%s is clean', (src) => {
    expect(on(src)).toEqual([]);
  });
  it.each([
    'declare const o: any, k: string;\no[k] = 1;\ndelete o[k];',
    'declare const o: object, p: object;\nObject.assign(o, p);',
    'declare const x: object;\nexport const n = x.constructor.name;',
    "export const s = Symbol('x');",
    "export const has = typeof Symbol !== 'undefined';",
    'declare const x: any;\nexport const s = x.Symbol;',
  ])('%s is unchanged (clean) without an active exemption', (src) => {
    expect(off(src)).toEqual([]);
  });
});

describe('reached modules: the exemption checks apply only when the exemption is active', () => {
  const SRC = [
    'export class Counter { static count = 0; bump() { (this.constructor as typeof Counter).count++; } }',
    'declare const x: any, s: symbol, o: object;',
    'x.constructor.k = 1;',
    'x.for = 1;',
    "Object.defineProperty(s.constructor, 'for', { value: 1 });",
    'Object.assign(o, { for: 1 });',
    'Symbol.for = (k: string) => k as any;',
    'export const S = Symbol;',
  ].join('\n');
  it.each([[undefined], [{}], [{ packageName: null }], [{ packageName: 'vitest' }]])('without an active exemption (%j) they are not run', (opts) => {
    expect(scanReachedModule('src/x.ts', SRC, opts).map((c) => c.code)).toEqual([]);
  });
  it('with an active exemption they are', () => {
    const lines = scanReachedModule('src/x.ts', SRC, { packageName: 'demo-app' }).map((c) => c.line);
    expect([...new Set(lines)].sort((a, b) => a - b)).toEqual([1, 3, 4, 5, 6, 7, 8]);
  });
});

describe('reached modules: Symbol and Symbol.for cannot be patched or aliased', () => {
  const codes = (src: string) => scanReachedModule('src/x.ts', src, { packageName: 'demo-app' }).map((c) => c.code);
  it.each([
    "Symbol.for = (s: string) => s;",
    "(Symbol as any).for = (s: string) => s;",
    "Symbol['for'] = (s: string) => s;",
    "(Symbol as any) = {};",
    "Object.defineProperty(Symbol, 'for', { value: (s: string) => s });",
    "Object.assign(Symbol, { for: (s: string) => s });",
    "Reflect.set(Symbol, 'for', (s: string) => s);",
    'delete (Symbol as any).for;',
    'export const S = Symbol;',
    'const S = Symbol;\nS.for = (s: string) => s as any;',
    'export const f = Symbol.for;',
    'const { for: f } = Symbol;',
    'declare function run(x: unknown): void;\nrun(Symbol);',
    'declare function run(x: unknown): void;\nrun(Symbol.for);',
    'export { Symbol };',
    'const o = { Symbol };',
    "globalThis.Symbol.for = (s: string) => s as any;",
    "(globalThis as any).Symbol = {};",
    'export const S = globalThis.Symbol;',
    "Object.defineProperty(globalThis, 'Symbol', { value: {} });",
    "(globalThis as any)['Symbol'] = {};",
  ])('%s is flagged', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    // (Symbol('x') and typeof Symbol were clean here before the blanket rules; they are flagged now)
    "export const k = Symbol.for('app.k');",
    'export class A { *[Symbol.iterator]() { yield 1; } }',
    'export const it2 = Symbol.iterator;',
  ])('%s is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
  it.each([
    // a property named `for`, on any receiver
    'declare const x: any;\nx.constructor.for = (s: string) => s;',
    "declare const x: any;\nx['for'] = 1;",
    'declare const x: any;\nx.for ??= 1;',
    'declare const x: any;\ndelete x.for;',
    "declare const s: symbol;\nObject.defineProperty(s.constructor, 'for', { value: (k: string) => k });",
    "declare const o: object;\nReflect.set(o, 'for', 1);",
    "declare const o: object;\nReflect.defineProperty(o, 'for', { value: 1 });",
    'declare const o: object;\nObject.assign(o, { for: 1 });',
    "declare const o: object;\nObject.defineProperties(o, { for: { value: 1 } });",
    'declare const x: any, a: any[];\n[x.for] = a;',
    // any write through a .constructor chain
    'declare const x: any;\nx.constructor.k = 1;',
    "declare const x: any;\nx.constructor['k'] = 1;",
    'declare const x: any;\nx.constructor.prototype.m = () => 1;',
    'declare const x: any;\n(x.constructor as any).k++;',
    'declare const x: any;\ndelete x.constructor.k;',
    "declare const x: any;\nObject.defineProperty(x.constructor, 'k', { value: 1 });",
    "declare const x: any;\nObject.assign(x.constructor.prototype, { k: 1 });",
    "declare const x: any;\nReflect.set(x['constructor'], 'k', 1);",
  ])('%s is flagged (indirect Symbol.for patching)', (src) => {
    expect(codes(src)).toContain('helper-registers-test');
  });
  it.each([
    'export const o = { for: 1 };',
    'declare const x: { for: number };\nexport const v = x.for;',
    // (.constructor reads were clean here before the blanket rules; they are flagged now)
    "declare const o: object;\nObject.defineProperty(o, 'k', { value: 1 });",
  ])('%s is clean', (src) => {
    expect(codes(src)).toEqual([]);
  });
});

describe('test task access and unsafe imports', () => {
  const ev =(src: string) => scanEvidenceFile('tests/lemmata/a.test.ts', src).map((c) => c.code);
  const hp = (src: string) => scanHelperFile('tests/lemmata/helpers/h.ts', src).map((c) => c.code);
  it.each([
    "it('x', ({ task }) => { expect(1).toBe(1) })",
    "it('x', ({ task: t }) => { expect(1).toBe(1) })",
    "it('x', (ctx) => { ctx.task.meta.k = 1; expect(1).toBe(1) })",
    "it('x', (ctx) => { const { task } = ctx; expect(task).toBeDefined() })",
    "onTestFinished((c) => c['task'])",
    "const s = Symbol.for('lemmata.witness.sink')",
    'declare const k: string;\nconst s = `lemmata_${k}`;',
    'const s = `lemmata_run`;',
  ])('%s -> test-task-access', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it.each([
    "import x from '../../.env?raw'",
    "await import('/etc/passwd?raw')",
    "import y from 'C:/x/y.ts'",
    "import y from '\\\\server\\x'",
    "export * from 'file:///x'",
    "import.meta.glob('./*.ts')",
    "import.meta['glob']('./*.ts')",
    "require('./a?url')",
    "import fc from 'fast-check?raw'",
  ])('%s -> unsafe-import', (src) => {
    expect(ev(src)).toContain('unsafe-import');
    expect(hp(src)).toContain('unsafe-import');
  });
  it.each([
    "import z from '../../../outside.ts'",
    "export { a } from '../../../outside.ts'",
    "import q = require('../../../q');",
    "const m = await import('..\\\\..\\\\..\\\\m')",
  ])('%s leaves the repo from tests/lemmata/ -> unsafe-import', (src) => {
    expect(ev(src)).toContain('unsafe-import');
  });
  it.each([
    'declare const res: any;\nexpect(res.meta.total).toBe(2)',
    'declare const res: any;\nconst { meta } = await res.json()',
    'const u = import.meta.url',
    "import { x } from '../../src/x'",
    "import fc from 'fast-check'",
    "import { y } from '@scope/pkg/sub'",
    "import { h } from './helpers/h'",
    "const m = await import('../../src/m')",
    "const t = { task: 1, name: 'proof witness' }",
  ])('%s is clean', (src) => {
    expect(ev(src)).toEqual([]);
  });
  it.each([
    "await import('/etc/' + 'passwd?raw')",
    'declare const k: string;\nawait import(`../../../${k}`)',
    "await import(new URL('../../../x?raw', import.meta.url).href)",
    'declare const x: string;\nrequire(x)',
    'await import()',
    "import z from 'fast-check/../../x'",
    "import z from '@scope/pkg/../../../x'",
    "import z from 'pkg//x'",
    "import z from 'pkg\\\\..\\\\..\\\\x'",
    "import a from './a.ts%3Fraw'",
  ])('%s -> unsafe-import (round 1)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
    expect(hp(src)).toContain('unsafe-import');
  });
  it.each([
    "import { getCurrentTest } from 'vitest/suite';\nit('x', () => { expect(getCurrentTest()!.meta).toBeDefined() })",
    "export * from 'vitest/suite'",
    "import { x } from '@vitest/runner'",
    "import { x } from '@vitest/runner/utils'",
    "const r = await import('vitest/suite')",
    "const r = require('@vitest/runner')",
    'declare const v: any;\nconst t = v.getCurrentTest()',
    'declare const v: any;\nconst { getCurrentSuite: s } = v',
    "declare const c: object;\nconst t = Reflect.get(c, 'task')",
    "declare const c: object;\nconst t = Reflect.has(c, 'task')",
    "declare const c: object;\nconst t = Reflect.getOwnPropertyDescriptor(c, 'task')",
    "const s = Symbol.for('lemmata' + '.witness.sink')",
    "const s = `${''}lemmata_`",
    "const s = 'x.LEMMATA.y'",
  ])('%s -> test-task-access (round 1)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it('the witness import stays allowed', () => {
    const src = "import { witness } from 'lemmata/witness';\nit('x [R-a-001]', () => { witness('R-a-001'); expect(1).toBe(1) })";
    expect(ev(src)).toEqual([]);
  });
  it.each([
    "import { x } from '../../src/x'",
    "import fc from 'fast-check'",
    "import { y } from '@scope/pkg/sub'",
    "import { h } from './h2'",
    "const m = await import('../../src/m')",
    'declare const res: any;\nconst { meta } = await res.json()',
    'const u = import.meta.url',
    "const t = { task: 1 }",
    "import { readFileSync } from 'node:fs'",
  ])('%s is clean in a helper too', (src) => {
    expect(hp(src)).toEqual([]);
  });
  it.each([
    "import * as S from 'vitest/dist/suite.js'",
    "const S = await import('vitest/dist/suite.js')",
    "import { getX } from 'Vitest/suite'",
    "import { x } from '@Vitest/runner'",
    "import { SINK } from 'lemmata/witness'",
    "import w from 'lemmata/witness'",
    "import * as W from 'lemmata/witness'",
    "import { witness, SINK as s } from 'lemmata/witness'",
    "export * from 'lemmata/witness'",
    "export { SINK } from 'lemmata/witness'",
    "const W = await import('lemmata/witness')",
    "const W = require('lemmata/witness')",
  ])('%s -> test-task-access (round 2)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it('evidence importing specproof/witness is not the witness module', () => {
    // The old package name is an ordinary package now: no alias makes it the witness module.
    for (const src of ["import { SINK } from 'specproof/witness'", "import * as W from 'specproof/witness'"]) {
      expect(ev(src)).not.toContain('test-task-access');
      expect(hp(src)).not.toContain('test-task-access');
    }
  });
  it.each([
    "const e = await vi.importActual('../../../../.env?raw')",
    'declare const k: string;\nconst e = await vi.importActual(`../${k}`)',
    "const e = await vi.importMock('/etc/passwd')",
    "vi.mock('../../../../x?raw')",
    'declare const k: string;\nvi.doMock(k)',
    "vi['importActual']('a?raw')",
    'declare const x: string;\nconst r = require;\nr(x)',
    'declare const x: string;\nrequire.call(null, x)',
    "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url)",
    "declare const module: any;\nconst m = module.require('x')",
  ])('%s -> unsafe-import (round 2)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
  });
  it.each([
    "import { checkProperty, witness } from 'lemmata/witness';\nimport fc from 'fast-check';\nit('x [R-a-001]', () => { witness('R-a-001'); checkProperty('R-a-001', fc, fc.property(fc.integer(), (n) => n === n)) })",
    "import type { WitnessRecord } from 'lemmata/witness';\nimport { witness } from 'lemmata/witness';\nit('x [R-a-001]', () => { witness('R-a-001'); expect(1).toBe(1) })",
    "import { type WitnessRecord, witness } from 'lemmata/witness';\nit('x [R-a-001]', () => { witness('R-a-001'); expect(1).toBe(1) })",
    "vi.mock('../../src/x')",
    "vi.mock(import('../../src/x'))",
    "const a = await vi.importActual('../../src/x')",
    "const p = require.resolve('fast-check')",
    "const f = 'tests/lemmata/fixtures/a.json'",
    "const f = '.lemmata/rules'",
    "import { it, expect } from 'vitest'",
  ])('%s is clean (round 2)', (src) => {
    expect(ev(src)).toEqual([]);
  });
  it.each([
    "import 'data:text/javascript,export default 1'",
    "import z from 'https://x.test/y.js'",
    "const b = await import('blob:x')",
    "vi.mock('virtual:x')",
  ])('%s -> unsafe-import (URL scheme)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
    expect(hp(src)).toContain('unsafe-import');
  });
  it.each([
    "declare const v: any;\nv['getCurrentTest']()",
    "declare const x: any;\nx['getCurrentSuite']()",
    "declare const c: object;\nObject.getOwnPropertyDescriptor(c, 'task')",
    "declare const c: object;\nObject.hasOwn(c, 'task')",
    "declare const c: object;\nObject.prototype.hasOwnProperty.call(c, 'task')",
  ])('%s -> test-task-access (getters and Object reflection)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it.each([
    "import { readFileSync } from 'node:fs'",
    "declare const c: object;\nconst h = Object.hasOwn(c, 'name')",
  ])('%s is clean (URL scheme / reflection)', (src) => {
    expect(ev(src)).toEqual([]);
  });
  it.each([
    "const { importActual } = vi",
    "vi.importActual.call(vi, '../../../../.env?raw')",
    "const f = vi.importMock",
    "const f = vi['importActual']",
    "import { vi as v } from 'vitest'",
    "const v = vi",
    "declare function use(x: unknown): void;\nuse(vi)",
    "import * as V from 'vitest'",
    "declare const V: any;\nV.vi.importActual('../../src/x')",
  ])('%s -> unsafe-import (vi aliasing)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
    expect(hp(src)).toContain('unsafe-import');
  });
  it.each([
    "const s = Symbol.for('lemmata/x'.replace('/x', '.witness.sink'))",
    'declare const k: string;\nconst s = Symbol.for(`a${k}`)',
    'declare const k: string;\nconst s = Symbol.for(k)',
    "const s = Symbol.for('Lemmata/witness')",
    "const s = Symbol['for']('x' + 'y')",
    "const f = Symbol.for",
  ])('%s -> test-task-access (Symbol.for)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it.each([
    "const s = Symbol.for('my.app')",
    "const f = vi.fn();\nexpect(f.mock.calls).toEqual([])",
    "declare const o: object;\nconst s = vi.spyOn(o as { m(): void }, 'm')",
    "vi.mock('../../src/x', () => ({ x: 1 }))",
    "const a = await vi.importActual<typeof import('../../src/x')>('../../src/x')",
    "import { vi, it, expect } from 'vitest'",
  ])('%s is clean (vi / Symbol.for)', (src) => {
    expect(ev(src)).toEqual([]);
  });
  it.each([
    "import { env, SELF } from 'cloudflare:test'",
    "import { env } from 'cloudflare:workers'",
    "import { env } from 'Cloudflare:test'",
    "declare const o: object;\nconst it2: { [Symbol.iterator](): Iterator<number> } | null = null;\nconst s = Symbol('desc');\nconst t = typeof Symbol;\nconst i = Symbol.iterator",
    "declare const x: Symbol;\ntype F = ReturnType<typeof vi.fn>;\nconst f: F | null = null",
  ])('%s is clean in evidence and helpers (round 3)', (src) => {
    expect(ev(src)).toEqual([]);
    expect(hp(src)).toEqual([]);
  });
  it.each([
    "const { vi: v } = await import('vitest')",
    "const m = await import('vitest');\nm.vi",
    "const m = require('vitest')",
    "import m = require('vitest');",
    "declare const k: 'mock';\nvi[k]('../../src/x')",
    "declare const module: any;\nmodule['require']('x')",
  ])('%s -> unsafe-import (round 3)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
  });
  it.each([
    "const S = Symbol;\nS.for('x')",
    "const f = Reflect.get(Symbol, 'for')",
    "declare function use(x: unknown): void;\nuse(Symbol)",
    "declare const k: 'for';\nconst s = Symbol[k]('x')",
    "import { x } from 'vitest\\\\suite'",
  ])('%s -> test-task-access (round 3)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it.each([
    "import { html, tags } from './helpers/h';\nit('x', async () => { const vi = await html('/'); expect(tags(vi, 'meta')).toHaveLength(1) })",
    "import { tags } from './helpers/h';\nconst count = (vi: string) => tags(vi, 'meta').length;\nit('x', () => { expect(count('')).toBe(0) })",
  ])('%s is clean (a local named vi is not vitest vi)', (src) => {
    expect(ev(src)).toEqual([]);
  });
  it('a parameter named vi is clean in evidence and helpers', () => {
    const src = 'export function f(vi: { importActual: unknown }) { const g = vi.importActual; return [vi, g]; }';
    expect(ev(src)).toEqual([]);
    expect(hp(src)).toEqual([]);
  });
  it.each([
    "import { vi } from 'vitest';\nconst v = vi",
    "import { vi } from 'vitest';\ndeclare function use(x: unknown): void;\nuse(vi)",
    "import { vi } from 'vitest';\nconst f = vi.importMock",
    "import { vi } from 'vitest';\nfunction f() { const g = vi; return g; }",
  ])('%s -> unsafe-import (vitest vi stays checked)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
  });
  it.each([
    "const d = mkdtemp(path.join(tmpdir(), 'lemmata-postfx-'))",
    "const f = 'tests/lemmata/x'",
    "const f = '.lemmata/rules'",
    "const s = 'lemmata' + '.witness'",
  ])('%s is clean (lemmata outside the channel tokens)', (src) => {
    const decl = 'declare const mkdtemp: (p: string) => string;\ndeclare const path: { join(...a: string[]): string };\ndeclare const tmpdir: () => string;\n';
    expect(ev(decl + src)).toEqual([]);
    expect(hp(decl + src)).toEqual([]);
  });
  it.each([
    "const s = 'lemmata.witness.sink'",
    "const s = 'lemmata_abc'",
    "const s = Symbol.for('lemmata' + '.witness.sink')",
  ])('%s -> test-task-access (channel tokens)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it.each([
    "import { x } from '../../node_modules/@vitest/runner/dist/index.js'",
    "const m = await import('../../node_modules/vitest/dist/index.js')",
    "import { x } from '../../node_modules/.pnpm/vitest@2.1.9/node_modules/Vitest/dist/index.js'",
    "import { SINK } from '../../node_modules/lemmata/dist/runtime/witness.js'",
    "import { x } from '../../node_modules/.vite/deps/vitest.js'",
  ])('%s -> unsafe-import (relative path into node_modules)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
    expect(hp(src)).toContain('unsafe-import');
  });
  it.each([
    "import { x } from '../../node_modules/x/../../../outside.ts'",
    "import { x } from './node_modules/vitest/../@vitest/runner/dist/index.js'",
    "import { x } from './node_modules/x/../vitest/dist/index.js'",
  ])('%s -> unsafe-import (node_modules path is normalised)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
    expect(hp(src)).toContain('unsafe-import');
  });
  it.each([
    "import { fn as vi } from 'Vitest';\nvi.importActual('../../../x?raw')",
    "import { vi } from '../shim';\nconst a = vi.importActual",
    "import { vi } from '../shim';\ndeclare function use(x: unknown): void;\nuse(vi)",
    "import vi = require('../shim');\nconst v = vi",
  ])('%s -> unsafe-import (an import-bound vi stays checked)', (src) => {
    expect(ev(src)).toContain('unsafe-import');
  });
  it.each([
    'declare const f: any;\nArray.prototype.map = f',
    'declare const f: any;\nObject.freeze = f',
    "declare const f: any;\nObject.defineProperty(Array.prototype, 'map', { value: f })",
    "declare const f: any;\nArray.prototype['push'] = f",
    'delete (Array.prototype as any).map',
    'declare const f: any;\nObject.assign(Object, { freeze: f })',
    "declare const f: any;\nReflect.set(WeakMap.prototype, 'get', f)",
    "declare const f: any;\nReflect.defineProperty(Function.prototype, 'call', { value: f })",
    'declare const f: any;\n[Array.prototype.map] = [f]',
    'declare const f: any;\n(Object as any).prototype.get = f',
    'declare const f: any;\nSymbol.for = f',
    'declare const f: any;\nJSON.parse = f',
    "declare const f: any;\nObject.defineProperties(Promise.prototype, { then: { value: f } })",
  ])('%s -> test-task-access (patches a built-in)', (src) => {
    expect(ev(src)).toContain('test-task-access');
    expect(hp(src)).toContain('test-task-access');
  });
  it.each([
    'class A { m() { return 1; } }\n(A.prototype as { x?: number }).x = 1;',
    'function F() {}\nF.prototype.m = function () { return 1; };',
    "const o: Record<string, number> = { a: 1 };\nObject.assign(o, { b: 2 });\nObject.defineProperty(o, 'x', { value: 1 });",
    'declare const x: ArrayLike<number>;\nconst a = Array.prototype.slice.call(x);\nconst f = Object.freeze({ a: 1 });',
    'const Array = { prototype: { map: 1 } };\nArray.prototype.map = 2;',
    'declare const x: unknown;\nconst s = toString.call(x);',
  ])('%s is clean (user prototypes and builtin reads)', (src) => {
    expect(ev(src)).toEqual([]);
    expect(hp(src)).toEqual([]);
  });
  it('a relative import of another package in node_modules is clean (story helper)', () => {
    const src = "import { Hono } from '../../../../apps/server/node_modules/hono';\nexport const h = Hono;";
    expect(scanHelperFile('tests/lemmata/post-effects/helpers/project-routes.ts', src).map((c) => c.code)).toEqual([]);
  });
  it('out-of-repo is judged from the file path', () => {
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', "import { x } from '../../../src/x'").map((c) => c.code)).toEqual([]);
    expect(scanHelperFile('tests/lemmata/helpers/h.ts', "import { x } from '../../../../x'").map((c) => c.code)).toContain('unsafe-import');
  });
  it('reached modules may use loader queries', () => {
    expect(scanReachedModule('src/x.ts', "import u from './w.wasm?url';\nexport const g = import.meta.glob('./*.ts');")).toEqual([]);
  });
});

describe('scanReachedModule finding text', () => {
  it('scanReachedModule sets text to the normalized source line', () => {
    const cheats = scanReachedModule('test/utils/x.ts', 'const a = 1;\n  it("x",   () => {})  \n');
    const c = cheats.find((x) => x.code === 'helper-registers-test');
    expect(c?.text).toBe('it("x", () => {})');
  });

  it('sets text on a source-map comment', () => {
    const cheats = scanReachedModule('src/x.ts', 'const a = 1;\n//# sourceMappingURL=a.map\n');
    const c = cheats.find((x) => x.code === 'source-map-comment');
    expect(c?.text).toBe('//# sourceMappingURL=a.map');
  });

  const reg = (src: string) => scanReachedModule('src/x.ts', src).find((x) => x.code === 'helper-registers-test');
  const probe = (sep: string, name = 'legit') =>
    `// note${sep}more\nimport { it } from 'vitest';\nconst k = 0;\nit('${name}', () => {});\nexport const a = 1;\n`;
  it.each([
    ['U+2028', ' '],
    ['U+2029', ' '],
  ])('a %s before a finding keeps the text on the finding line', (_n, sep) => {
    const c = reg(probe(sep));
    expect(c?.text).toBe("it('legit', () => {});");
    const imp = scanReachedModule('src/x.ts', probe(sep)).find((x) => x.code === 'helper-imports-test-runtime');
    expect(imp?.text).toBe("import { it } from 'vitest';");
    expect(reg(probe(sep, 'R-001 forged'))?.text).not.toBe(c?.text);
  });

  it('CRLF and BOM sources give the same text as LF', () => {
    const lf = 'const a = 1;\nit("x", () => {});\nexport const b = 2;\n';
    for (const src of [lf.replace(/\n/g, '\r\n'), '﻿' + lf, '﻿' + lf.replace(/\n/g, '\r\n')]) {
      expect(reg(src)?.text).toBe(reg(lf)?.text);
      expect(reg(src)?.text).toBe('it("x", () => {});');
    }
  });

  it('a U+2028 before a source-map comment keeps the comment text', () => {
    const cheats = scanReachedModule('src/x.ts', 'const a = 1; // x y\nexport const b = 2;\n//# sourceMappingURL=a.map\n');
    const c = cheats.find((x) => x.code === 'source-map-comment');
    expect(c?.text).toBe('//# sourceMappingURL=a.map');
  });
});

describe('test-aware-code', () => {
  const scan = (src: string) => scanReachedModule('src/a.ts', src).filter((c) => c.code === 'test-aware-code');
  it.each([
    ['process.env.VITEST', 'export const f = () => (process.env.VITEST ? 1 : 2);'],
    ["process.env['VITEST_WORKER_ID']", "export const f = () => (process.env['VITEST_WORKER_ID'] ? 1 : 2);"],
    ["'VITEST' in process.env", "export const f = () => ('VITEST' in process.env ? 1 : 2);"],
    ['NODE_ENV', "export const f = () => (process.env.NODE_ENV === 'test' ? 1 : 2);"],
    ['NODE_ENV by negation', "export const f = () => (process.env.NODE_ENV !== 'production' ? 1 : 2);"],
    ['NODE_ENV on globalThis', "export const f = () => globalThis.process.env['NODE_ENV'];"],
    ['destructured', 'export const { NODE_ENV } = process.env;'],
    ['destructured under another name', 'const { VITEST: t } = process.env; export const f = () => t;'],
    ['NODE_ENV under another name for the environment', "const e = process.env; export const f = () => e.NODE_ENV === 'test';"],
    ['a compound assignment, which also reads', "export const f = () => (process.env.VITEST ??= '');"],
    ['a superclass picked by it', 'export class A extends (process.env.VITEST ? B : C) {} declare const B: new () => object; declare const C: new () => object;'],
    ['import.meta.env destructured', 'const { DEV } = import.meta.env; export const f = () => DEV;'],
    ['a destructured stack', "export const f = () => { const { stack } = new Error(); return stack!.includes('vitest'); };"],
    ['the command line by import', "import { argv } from 'node:process'; export const f = () => argv.some((a) => a.includes('vitest'));"],
    ['MODE and TEST on process.env', "export const f = () => process.env.MODE === 'test' || process.env.TEST;"],
    ['import.meta.env under another name', 'const e = import.meta.env; export const f = () => e.DEV;'],
    ['typeof a test global', "export const f = () => typeof vi !== 'undefined';"],
    ['a test global by name', "export const f = () => 'describe' in globalThis;"],
    ['env taken out of process', "const { env } = process; export const f = () => env.MODE === 'test';"],
    ['env imported from process', "import { env } from 'node:process'; export const f = () => env.TEST;"],
    ['whether import.meta.env is there', 'export const f = () => (import.meta.env ? 1 : 2);'],
    ['the same with ==', 'export const f = () => ((import.meta.env as unknown) == null ? 1 : 2);'],
    ['the same with Boolean', 'export const f = () => Boolean(import.meta.env);'],
    ['an assignment pattern', 'let e; ({ NODE_ENV: e } = process.env); export const f = () => e;'],
    ['a package that knows, loaded late', "export const f = async () => (await import('std-env')).isTest;"],
    ['the process title', "export const f = () => process.title.includes('vitest');"],
    ['a package that knows', "import { isTest } from 'std-env'; export const f = () => isTest;"],
    ['a stack pattern with a word boundary', 'export const f = () => /\\.test\\b/.test(String(new Error().stack));'],
    ['a stack pattern with a space', 'export const f = () => /at .*vitest/.test(String(new Error().stack));'],
    ['a stack searched for text with a space', "export const f = () => new Error().stack!.includes('at vitest');"],
    ['JEST_WORKER_ID', 'export const f = () => process.env.JEST_WORKER_ID;'],
    ['LEMMATA_*', 'export const f = () => process.env.LEMMATA_CASES;'],
    ['import.meta.vitest', 'export const f = () => import.meta.vitest;'],
    ['import.meta.env.MODE', "export const f = () => import.meta.env.MODE === 'test';"],
    ['a vitest global by prefix', "export const f = () => Object.keys(globalThis).some((k) => k.startsWith('__vitest'));"],
    ['the call stack', "export const f = () => (new Error().stack ?? '').includes('.test.');"],
    ['the call stack by pattern', 'export const f = () => /vitest|\\.spec\\./.test(String(new Error().stack));'],
    ['the command line', "export const f = () => process.argv.some((a) => a.includes('vitest'));"],
  ])('finds %s', (_what, src) => expect(scan(src)).toHaveLength(1));

  it.each([
    ['an assignment by key', "process.env['NODE_ENV'] = 'production'; export const f = 1;"],
    ['a variable for a child process', "export const env = { ...process.env, 'NODE_ENV': 'production' };"],
    ['deleting it', 'delete process.env.NODE_ENV; export const f = 1;'],
    ['its declaration', "declare global { namespace NodeJS { interface ProcessEnv { 'NODE_ENV': string } } } export const f = 1;"],
    ['a word that is a key somewhere', "export const f = (t: object) => 'it' in t || 'test' in t;"],
    ['import.meta.env handed on whole', 'export const f = () => parse(import.meta.env); declare const parse: (e: unknown) => void;'],
    ['MODE of something else', "export const f = (cfg: { env: { MODE: string } }) => cfg.env.MODE;"],
    ['a local function named like a global', 'const it = 1; export const f = () => typeof it;'],
    ['a plain assignment', "process.env.NODE_ENV = 'production'; export const f = 1;"],
    ['another variable', 'export const f = () => process.env.API_URL;'],
    ['a stack that is only passed on', 'export const f = (e: Error) => log(e.stack); declare const log: (s?: string) => void;'],
    ['a word in plain text', "export const f = () => 'runs vitest and *.test.ts files';"],
    ['code that is about tests in a module with a stack', "export const f = (e: Error) => [e.stack, 'const own = cfg.test?.setupFiles;', 'vitest produced no report'];"],
    ['a field with the same name', 'export const f = (row: { MODE: string }) => row.MODE;'],
  ])('leaves %s alone', (_what, src) => expect(scan(src)).toEqual([]));

  it('reports one finding per statement, at the read, and covers the whole statement', () => {
    const src = (body: string) => `export function f(a: number) {\n  if (\n    process.env.NODE_ENV === 'test' || process.env.VITEST\n  ) {\n    ${body}\n  }\n  return a;\n}\n`;
    const [one, ...more] = scan(src('log();'));
    expect(more).toEqual([]);
    expect(one).toMatchObject({ line: 3, detail: 'NODE_ENV' });
    const approved = toBaseline([one!]);
    expect(matchFindings(scan('// moved\n' + src('log();')), approved).fresh).toEqual([]);
    expect(matchFindings(scan(src('return 5;')), approved).fresh).toHaveLength(1);
  });

  it.each([
    ['an early return covers what follows it', (rest: string) => `export function f(a: number) {\n  if (process.env.NODE_ENV === 'test') return a;\n  ${rest}\n}\n`],
    ['a stored answer covers its uses', (rest: string) => `const isTest = process.env.NODE_ENV === 'test';\nexport function f(a: number) {\n  if (isTest) return a;\n  ${rest}\n}\n`],
    ['so does a function that answers', (rest: string) => `const isTest = () => { return process.env.NODE_ENV === 'test'; };\nexport function f(a: number) {\n  if (isTest()) return a;\n  ${rest}\n}\n`],
    ['and an import that answers', (rest: string) => `import { isTest } from 'std-env';\nexport function f(a: number) {\n  if (isTest) return a;\n  ${rest}\n}\n`],
  ])('%s', (_what, src) => {
    const approved = toBaseline(scan(src('return a;')));
    expect(approved).toHaveLength(1);
    expect(matchFindings(scan('const other = 1;\n' + src('return a;')), approved).fresh).toEqual([]);
    expect(matchFindings(scan(src('return 0;')), approved).fresh).toHaveLength(1);
  });

  it.each([
    ['a switch', (x: string) => `export function f(a: number) {\n  switch (process.env.NODE_ENV) { case 'test': return a; }\n  ${x}\n}`],
    ['a second variable', (x: string) => `const isTest = process.env.NODE_ENV === 'test';\nconst quick = !isTest;\nexport function f(a: number) {\n  if (!quick) return a;\n  ${x}\n}`],
    ['a variable set later', (x: string) => `let isTest = false;\nisTest = process.env.NODE_ENV === 'test';\nexport function f(a: number) {\n  if (isTest) return a;\n  ${x}\n}`],
    ['a result set under the condition', (x: string) => `export function f(a: number) {\n  let r;\n  if (process.env.NODE_ENV === 'test') r = a;\n  if (!r) { ${x} }\n  return r;\n}`],
    ['a function that returns true or false', (x: string) => `function isTest() { if (process.env.NODE_ENV === 'test') return true; return false; }\nexport function f(a: number) {\n  if (isTest()) return a;\n  ${x}\n}`],
    ['a function with a variable of its own', (x: string) => `function isTest() { const e = process.env.NODE_ENV; return e === 'test'; }\nexport function f(a: number) {\n  if (isTest()) return a;\n  ${x}\n}`],
    ['a function called on the spot', (x: string) => `const isTest = (() => { return process.env.NODE_ENV === 'test'; })();\nexport function f(a: number) {\n  if (isTest) return a;\n  ${x}\n}`],
    ['a function wrapped in another', (x: string) => `const isTest = once(() => { return process.env.NODE_ENV === 'test'; });\nexport function f(a: number) {\n  if (isTest()) return a;\n  ${x}\n}`],
    ['a function that names the mode', (x: string) => `function mode() { if (process.env.NODE_ENV === 'test') return 'a'; return 'b'; }\nexport function f(a: number) {\n  if (mode() === 'a') return a;\n  ${x}\n}`],
    ['a throw that is caught', (x: string) => `export function f(a: number) {\n  try {\n    if (process.env.NODE_ENV !== 'test') throw new Error();\n    return a;\n  } catch {\n    ${x}\n  }\n}`],
    ['an assignment pattern', (x: string) => `let isTest: unknown;\n({ NODE_ENV: isTest } = process.env);\nexport function f(a: number) {\n  if (isTest === 'test') return a;\n  ${x}\n}`],
    ['a method', (x: string) => `class C { isTest() { return process.env.NODE_ENV === 'test'; }\n  f(a: number) {\n    if (this.isTest()) return a;\n    ${x}\n  }\n}`],
  ])('an approval ends when what %s decides changes', (_what, src) => {
    const approved = toBaseline(scan(src('return a;')));
    expect(approved.length).toBeGreaterThan(0);
    expect(matchFindings(scan(src('return 0;')), approved).fresh.length).toBeGreaterThan(0);
  });
  it.each([
    ['a parameter of the same name', (x: string) => `const env = process.env.NODE_ENV ?? 'development';\nexport const h = { fetch(req: unknown, env: { DB: Map<string, string> }) {\n  return env.DB.get('${x}');\n} };`],
    ['a shadowing local', (x: string) => `const dev = process.env.NODE_ENV === 'development';\nexport function g(a: number) {\n  const dev = a * ${x};\n  return dev;\n}`],
    ['a key of the same name', (x: string) => `const test = process.env.NODE_ENV === 'test';\nexport const urls = {\n  test: 'a', prod: '${x}',\n};`],
    ['code after a switch that only sets something', (x: string) => `let level = 1;\nswitch (process.env.NODE_ENV) {\n  case 'test': level = 0; break;\n  default: level = 2;\n}\nexport const other = ${x};`],
    ['code after a guard that only throws', (x: string) => `if (!process.env.NODE_ENV) throw new Error('unset');\nexport const n = ${x};`],
  ])('an approval survives a change in %s', (_what, src) => {
    expect(matchFindings(scan(src('2')), toBaseline(scan(src('1')))).fresh).toEqual([]);
  });
  it('reads a file that returns at its top level, and many findings quickly', () => {
    expect(scan('return process.env.NODE_ENV;')).toHaveLength(1);
    const many = Array.from({ length: 300 }, (_, i) => `export const f${i} = () => process.env.NODE_ENV === 'x${i}';`).join('\n');
    const start = Date.now();
    expect(scan(many)).toHaveLength(300);
    expect(Date.now() - start).toBeLessThan(15_000);
  });

  it('is not raised for evidence helpers', () => {
    expect(scanHelperFile('tests/lemmata/helpers/db.ts', 'export const db = () => `t_${process.env.VITEST_POOL_ID}`;')).toEqual([]);
  });
});

describe('lost-assertion', () => {
  const scan = (body: string) =>
    scanEvidenceFile('tests/lemmata/a.test.ts', `import { expect, it } from 'vitest';\nit('x [R-a-001]', async () => {\n${body}\n});\n`).filter((c) => c.code === 'lost-assertion');
  it.each([
    ['an empty catch', 'try { expect(f()).toBe(1); } catch {}'],
    ['a catch with a comment', 'try { expect(f()).toBe(1); } catch (e) { /* flaky */ }'],
    ['a catch that only logs', 'try { expect(f()).toBe(1); } catch (e) { console.warn(e); }'],
    ['a catch that only returns', 'try { expect(f()).toBe(1); } catch { return; }'],
    ['an assertion that must throw, swallowed too', 'try { f(); expect.unreachable(); } catch {}'],
    ['a return in finally', 'const go = () => { try { expect(f()).toBe(1); } finally { return; } }; go();'],
    ['a catch that evaluates a constant', 'try { expect(f()).toBe(1); } catch { void 0; }'],
    ['a counter nobody reads', 'let n = 0; try { expect(f()).toBe(1); } catch { n++; }'],
    ['an error kept nowhere', 'try { expect(f()).toBe(1); } catch (e) { const _ = e; }'],
    ['a handler of this file that does nothing', 'const ignore = () => {}; await p().then((v) => { expect(v).toBe(1); }).catch(ignore);'],
    ['a return followed by an assertion about nothing', 'const go = () => { try { expect(f()).toBe(1); return; } catch {} expect(true).toBe(true); }; go();'],
    ['expect without a matcher', 'expect(f());'],
    ['a flag nobody reads', 'let failed = false; try { expect(f()).toBe(1); } catch { failed = true; }'],
    ['a catch that asks nothing', 'try { expect(f()).toBe(1); } catch (e) { expect(e).toBeDefined(); }'],
    ['an async function whose rejection is forgotten', '(async () => { expect(await p()).toBe(1); })().catch(() => {});'],
    ['a catch by noop', 'await p().then((v) => { expect(v).toBe(1); }).catch(noop);'],
    ['a catch that turns into false', 'await p().then((v) => { expect(v).toBe(1); }).catch(() => { return false; });'],
    ['allSettled that nobody looks at', 'await Promise.allSettled([expect(p()).resolves.toBe(1)]);'],
    ['a void then with a catch', 'void p().then((v) => expect(v).toBe(1)).catch(() => undefined); expect(1).toBe(1);'],
    ['a return deep in finally', 'const go = () => { try { expect(f()).toBe(1); } finally { if (f()) { return; } } }; go();'],
    ['an awaited chain whose catch forgets', 'await p().then((v) => { expect(v).toBe(1); }).catch(() => undefined);'],
    ['an awaited chain with a forgetting second handler', 'await p().then((v) => { expect(v).toBe(1); }).then(done, () => {});'],
    ['an awaited resolves whose catch only logs', 'await expect(p()).resolves.toBe(1).catch((e) => console.log(e));'],
  ])('finds %s', (_what, body) => {
    const found = scan(body);
    expect(found).toHaveLength(1);
    expect(found[0]!.ruleIds).toEqual(['R-a-001']);
  });
  it.each([
    ['a caught error checked later', "let err: unknown; try { f(); expect.unreachable(); } catch (e) { err = e; } expect(err).toBeInstanceOf(Error);"],
    ['a catch that asserts', "try { f(); expect.unreachable(); } catch (e) { expect(String(e)).toMatch('x'); }"],
    ['a catch that hands the error on', 'try { expect(f()).toBe(1); } catch (e) { report(e); }'],
    ['a property that fails by false', 'const ok = () => { try { expect(f()).toBe(1); return true; } catch { return false; } }; expect(ok()).toBe(true);'],
    ['try with only finally', 'try { expect(f()).toBe(1); } finally { close(); }'],
    ['cleanup without assertions', 'expect(f()).toBe(1); try { close(); } catch {}'],
    // A failure there is an unhandled rejection, which fails the run.
    ['a dropped then without a catch', 'p().then((v) => { expect(v).toBe(1); }); expect(1).toBe(1);'],
    ['a promise with its own reject', 'await new Promise<void>((resolve, reject) => { p().then((v) => { expect(v).toBe(1); resolve(); }).catch(reject); });'],
    ['the same with then', 'await new Promise<void>((resolve, reject) => { p().then((v) => { expect(v).toBe(1); }).then(resolve, reject); });'],
    ['a retry loop', "for (let i = 0; i < 3; i++) { try { expect(f()).toBe(1); return; } catch {} await sleep(5); } throw new Error('never');"],
    ['a retry loop that breaks', 'let n = 0; for (; n < 3; n++) { try { expect(f()).toBe(1); break; } catch {} } expect(n).toBeLessThan(3);'],
    ['a flag set after the assertion', 'let ok = false; try { expect(f()).toBe(1); ok = true; } catch {} expect(ok).toBe(true);'],
    ['a flag set on failure', 'let failed = false; try { expect(f()).toBe(1); } catch { failed = true; } expect(failed).toBe(false);'],
    // vitest waits for these itself and reports their failure
    ['a resolves that is not awaited', 'expect(p()).resolves.toBe(1);'],
    ['a rejects that is not awaited', 'void expect(p()).rejects.toThrow();'],
    ['polling with the deadline first', "const end = Date.now() + 9; while (true) { if (Date.now() > end) throw new Error('timeout'); try { expect(await get()).toBe(1); return; } catch {} await sleep(5); }"],
    ['polling until the test times out', 'while (true) { try { expect(await get()).toBe(1); return; } catch {} await sleep(5); }'],
    ['a retry that ends in assert.fail', "const go = () => { try { expect(f()).toBe(1); return; } catch {} assert.fail('never'); }; go();"],
    ['a retry that ends in expect(false)', 'const go = () => { try { expect(f()).toBe(1); return; } catch {} expect(false).toBe(true); }; go();'],
    ['a retry that ends in another check', 'try { expect(f()).toBe(1); return; } catch {} await checkReady();'],
    ['a failure that skips the rest', 'const ok: number[] = []; cs.forEach((c) => { try { expect(f(c)).toBe(1); } catch { return; } ok.push(c); }); expect(ok).toEqual(cs);'],
    ['allSettled over calls that keep their errors', 'const errs: unknown[] = []; await Promise.allSettled(cs.map(async (c) => { try { expect(await f(c)).toBe(1); } catch (e) { errs.push(e); } })); expect(errs).toEqual([]);'],
    ['a callback that notes it got through', 'let seen = false; try { await run((r) => { expect(r.id).toBe(1); seen = true; }); } catch {} expect(seen).toBe(true);'],
    ['a promise callback that notes it got through', 'let seen = false; await p().then((v) => { expect(v).toBe(1); seen = true; }).catch(() => {}); expect(seen).toBe(true);'],
    ['a chain turned into a boolean', 'const ok = await expect(p()).resolves.toBe(1).then(() => true, () => false); expect(ok).toBe(true);'],
    ['the same with catch', 'const ok = await p().then((v) => { expect(v).toBe(1); return true; }).catch(() => false); expect(ok).toBe(true);'],
    ['allSettled looked at in then', "await Promise.allSettled([expect(p()).resolves.toBe(1)]).then((rs) => { expect(rs[0]!.status).toBe('fulfilled'); });"],
    ['a helper that says whether it fails', 'const fails = () => { try { expect(f()).toBe(1); return false; } catch { return true; } }; expect(fails()).toBe(true);'],
    ['a helper that falls through to false', 'const ok = () => { try { expect(f()).toBe(1); return true; } catch {} return false; }; expect(ok()).toBe(true);'],
    ['polling until it holds', 'await new Promise<void>((resolve, reject) => { const t = setInterval(() => { try { expect(f()).toBe(1); clearInterval(t); resolve(); } catch {} }, 5); setTimeout(reject, 500); });'],
    ['a flag of an outer function', 'let ok = false; const attempt = () => { try { expect(f()).toBe(1); ok = true; } catch {} }; attempt(); expect(ok).toBe(true);'],
    ['a list of what held', 'const passed: number[] = []; for (const x of [1, 2]) { try { expect(f(x)).toBe(1); passed.push(x); } catch {} } expect(passed).toEqual([1]);'],
    ['a retry that ends in expect.fail', "for (let i = 0; i < 3; i++) { try { expect(f()).toBe(1); return; } catch {} } expect.fail('never');"],
    ['a returned assertion', "for (let i = 0; i < 3; i++) { try { return expect(f()).toBe(1); } catch {} } throw new Error('never');"],
    ['a loop until done', 'let done = false; while (!done) { try { expect(f()).toBe(1); done = true; } catch {} await sleep(5); }'],
    ['a soft assertion, which vitest records anyway', 'try { expect.soft(f()).toBe(1); } catch {}'],
    ['a catch by something unknown', 'void p().then((v) => { expect(v).toBe(1); }).catch(fail);'],
    ['allSettled whose results are checked', 'const all = await Promise.allSettled([expect(p()).resolves.toBe(1)]); expect(all[0]!.status).toBe("fulfilled");'],
    ['an awaited chain', 'await p().then((v) => { expect(v).toBe(1); });'],
    ['a catch that hands the rejection on', 'await p().then((v) => { expect(v).toBe(1); }).catch((e) => { report(e); throw e; });'],
    ['a forgetting catch before the assertion', 'await p().catch(() => undefined).then((v) => { expect(v).toBe(1); });'],
    ['a returned chain', 'return p().then((v) => { expect(v).toBe(1); });'],
    ['a promise awaited later', 'const done = expect(p()).rejects.toThrow(); tick(); await done;'],
    ['promises awaited together', 'await Promise.all([expect(p()).resolves.toBe(1)]);'],
  ])('leaves %s alone', (_what, body) => expect(scan(body)).toEqual([]));
});
