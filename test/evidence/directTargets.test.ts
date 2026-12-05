import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { directTargets, isReExportOnly } from '../../src/evidence/imports.js';

let root: string;
let outer: string;

function put(rel: string, body: string): void {
  const f = path.join(root, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, body);
}

beforeAll(() => {
  outer = mkdtempSync(path.join(os.tmpdir(), 'direct-targets-'));
  root = path.join(outer, 'repo');
  put('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2022' } }));
  put(
    'tests/lemmata/R-x.test.ts',
    "import { h } from './helpers/h.ts';\nimport { b } from '../../src/index.ts';\nh(); b;\n",
  );
  put('tests/lemmata/helpers/h.ts', "import { a } from '../../../src/a.ts';\nexport const h = () => a;\n");
  put('src/index.ts', "export * from './b.js';\nexport { c } from './c.js';\n");
  put('src/a.ts', "import { d } from './deep.ts';\nexport const a = d;\n");
  put('src/deep.ts', 'export const d = 1;\n');
  put('src/b.ts', 'export const b = 1;\n');
  put('src/c.ts', 'export const c = 1;\n');
  put('node_modules/pkg/index.ts', 'export const p = 1;\n');
  put('node_modules/pkg/package.json', JSON.stringify({ name: 'pkg', main: 'index.ts' }));
  put('src/types.d.ts', 'export type T = number;\n');
  writeFileSync(path.join(outer, 'outside.ts'), 'export const o = 1;\n');
  // Test code outside the evidence dir: an emulator helper (test/emulator/index.ts), a fixture, a mock and a
  // shared spec file. None is code under test; the emulator's own src import must not leak in through it either.
  put('test/emulator/index.ts', "import { d } from '../../src/deep.ts';\nexport const emu = () => d;\n");
  put('src/fixtures/data.ts', 'export const data = [1];\n');
  put('src/__mocks__/net.ts', 'export const net = {};\n');
  put('src/shared.spec.ts', 'export const shared = 1;\n');
  put(
    'tests/lemmata/R-z.test.ts',
    "import { emu } from '../../test/emulator/index.ts';\nimport { data } from '../../src/fixtures/data.ts';\n" +
      "import { net } from '../../src/__mocks__/net.ts';\nimport { shared } from '../../src/shared.spec.ts';\n" +
      "import { b } from '../../src/b.ts';\nemu(); data; net; shared; b;\n",
  );
  put(
    'tests/lemmata/R-y.test.ts',
    "import 'pkg';\nimport '../../../outside.ts';\nimport type { T } from '../../src/types.d.ts';\nconst t: T = 1; t;\n",
  );
  // A package barrel (packages/core/src/index.ts; a real one had 48 modules behind `export *`).
  put(
    'src/lib/index.ts',
    "export * from './sub/index.ts';\nexport * from './two.ts';\nexport { three } from './three.ts';\n" +
      "export * as ns from './four.ts';\nimport { five } from './five.ts';\nexport { five };\nexport type { Six } from './six.ts';\n",
  );
  put('src/lib/sub/index.ts', "export * from './one.ts';\n");
  put('src/lib/sub/one.ts', 'export function one() { return 1; }\n');
  put('src/lib/two.ts', 'const t = 2;\nexport { t as two };\n');
  put('src/lib/three.ts', 'export const three = 3;\n');
  put('src/lib/four.ts', 'export const four = 4;\n');
  put('src/lib/five.ts', 'export class five {}\n');
  put('src/lib/six.ts', 'export type Six = 6;\nexport const six = 6;\n');
  put('tests/lemmata/helpers/hb.ts', "import { three } from '../../../src/lib/index.ts';\nexport const hb = three;\n");
  put(
    'tests/lemmata/R-named.test.ts',
    "import { one, five } from '../../src/lib/index.ts';\nimport { hb } from './helpers/hb.ts';\none(); five; hb;\n",
  );
  put(
    'tests/lemmata/R-types.test.ts',
    "import type { Six } from '../../src/lib/six.ts';\nimport { type T3 } from '../../src/lib/three.ts';\n" +
      "export type { F } from '../../src/lib/five.ts';\nimport type { Six as S } from '../../src/lib/index.ts';\nlet s: Six | S | T3;\n",
  );
  put('tests/lemmata/R-star.test.ts', "import * as lib from '../../src/lib/index.ts';\nlib;\n");
  put('tests/lemmata/R-dyn.test.ts', "const lib = await import('../../src/lib/index.ts');\nlib;\n");
  put('tests/lemmata/R-req.test.ts', "const lib = require('../../src/lib/index.ts');\nlib;\n");
  put('tests/lemmata/R-side.test.ts', "import '../../src/lib/index.ts';\n");
  put('tests/lemmata/R-ns.test.ts', "import { ns } from '../../src/lib/index.ts';\nns;\n");
  put('tests/lemmata/R-two.test.ts', "import { two } from '../../src/lib/index.ts';\ntwo;\n");
  // Review fixtures. CommonJS-style barrels: import = require, then export it / export import.
  put('src/a/index.ts', "import impl = require('./impl');\nexport { impl };\n");
  put('src/a/impl.ts', 'export function run() { return 1; }\n');
  put('src/b/index.ts', "export import impl = require('./impl');\n");
  put('src/b/impl.ts', 'export function run() { return 1; }\n');
  put('tests/lemmata/R-eqa.test.ts', "import { impl } from '../../src/a/index.ts';\nimpl.run();\n");
  put('tests/lemmata/R-eqb.test.ts', "import { impl } from '../../src/b/index.ts';\nimpl.run();\n");
  // A plugin registers itself when the barrel loads it; the evidence imports only the dispatcher.
  put('src/c/index.ts', "export * from './run.ts';\nexport * from './plugin.ts';\nexport { pure } from './pure.ts';\n");
  put('src/c/registry.ts', 'export const reg = new Map<string, (n: number) => number>();\n');
  put('src/c/run.ts', "import { reg } from './registry.ts';\nexport const run = (k: string, n: number) => reg.get(k)!(n);\n");
  put('src/c/plugin.ts', "import { reg } from './registry.ts';\nreg.set('double', (n) => n * 2);\nexport const pluginName = 'double';\n");
  put(
    'src/c/pure.ts',
    "export const pure = 1;\nexport const fn = (n: number) => n + 1;\nexport function g() { return [1, { a: 'x' }]; }\n" +
      'export class K { m() { return 1; } }\nexport enum E { A, B }\nexport type P = 1;\n',
  );
  // Load-time code that only computes data (its mutants are static, which Stryker ignores) vs code that hands one of
  // the module's functions to someone else (callable later, so its mutants count).
  put(
    'src/f/index.ts',
    "export * from './run.ts';\nexport * from './data.ts';\nexport * from './decl.ts';\nexport * from './call.ts';\n" +
      "export * from './wrap.ts';\nexport * from './self.ts';\nexport * from './deco.ts';\nexport * from './alias.ts';\n",
  );
  put('src/f/run.ts', 'export const run = () => 1;\n');
  put(
    'src/f/data.ts',
    "import { z } from './z.ts';\nconst MB = 19 * 1024 * 1024;\nconst S = new Set(['a', 'b']);\n" +
      "export const schema = z.object({ a: z.string(), n: MB, s: S });\nexport const helper = (n: number) => n * MB;\n" +
      "(globalThis as Record<string, unknown>).loaded = true;\nexport class Box { static size = MB; get() { return S; } }\n",
  );
  put('src/f/z.ts', 'export const z = { object: (o: object) => o, string: () => "s" };\n');
  put('src/f/decl.ts', "import { reg } from '../c/registry.ts';\nfunction handler(n: number) { return n; }\nreg.set('h', handler);\nexport const declName = 1;\n");
  put('src/f/call.ts', "import { reg } from '../c/registry.ts';\nconst table = { h: (n: number) => n };\nObject.assign(reg, table);\nexport const callName = 1;\n");
  put('src/f/wrap.ts', "import { wrap } from './w.ts';\nexport const wrapped = wrap(() => 1);\n");
  put('src/f/w.ts', 'export const wrap = <T>(f: T) => f;\n');
  put('src/f/self.ts', "import { reg } from '../c/registry.ts';\nexport class Self { static r = reg.set('s', () => 0); }\n");
  put('src/f/deco.ts', "import { d } from './w2.ts';\n@d\nexport class Deco {}\n");
  put('src/f/w2.ts', 'export const d = (c: unknown) => c;\n');
  put('src/f/alias.ts', "function inner() { return 1; }\nconst alias = inner;\nexport const aliasName = 1;\n(globalThis as Record<string, unknown>).f = alias;\n");
  // Instantiation expressions (fn<number>) are emitted as plain fn: still a function handed out.
  put('src/g/index.ts', "export * from '../f/run.ts';\nexport * from './inst.ts';\nexport * from './inst2.ts';\n");
  put(
    'src/g/inst.ts',
    "import { reg } from '../c/registry.ts';\nfunction double<T extends number>(n: T): number { return n * 2; }\n" +
      "reg.set('k', double<number>);\nexport const instName = 'k';\n",
  );
  put(
    'src/g/inst2.ts',
    "import { reg } from '../c/registry.ts';\nfunction triple<T extends number>(n: T): number { return n * 3; }\n" +
      "const h = triple<number>;\nreg.set('t', h);\nexport const inst2Name = 't';\n",
  );
  put('tests/lemmata/R-inst.test.ts', "import { run } from '../../src/g/index.ts';\nrun();\n");
  // Barrels that re-export each other.
  put('src/h/a.ts', "export * from './b.ts';\nexport * from './one.ts';\n");
  put('src/h/b.ts', "export * from './a.ts';\nexport * from './two.ts';\n");
  put('src/h/one.ts', 'export const one = 1;\n');
  put('src/h/two.ts', 'export const two = 2;\n');
  put('tests/lemmata/R-cycle.test.ts', "import { two } from '../../src/h/a.ts';\ntwo;\n");
  // A barrel's inline-type-only re-export loads the module under verbatimModuleSyntax.
  put('src/i/index.ts', "export { type T } from './reg.ts';\nexport * from '../f/run.ts';\n");
  put('src/i/reg.ts', "import { reg } from '../c/registry.ts';\nreg.set('i', () => 1);\nexport type T = 1;\n");
  put('tests/lemmata/R-vre.test.ts', "import { run } from '../../src/i/index.ts';\nrun();\n");
  put('tests/lemmata/R-leak.test.ts', "import { run } from '../../src/f/index.ts';\nrun();\n");
  put('tests/lemmata/R-plugin.test.ts', "import { run } from '../../src/c/index.ts';\nrun('double', 2);\n");
  // import {} still evaluates the barrel, and with it its side-effect import.
  put('src/d/index.ts', "import './setup.ts';\nexport * from './x.ts';\n");
  put('src/d/setup.ts', '(globalThis as Record<string, unknown>).cfg = 1;\n');
  put('src/d/x.ts', 'export const x = 1;\n');
  put('tests/lemmata/R-empty.test.ts', "import {} from '../../src/d/index.ts';\n");
  // Under verbatimModuleSyntax an inline-type-only import is kept as `import {} from`, so the module runs.
  put('src/e.ts', '(globalThis as Record<string, unknown>).e = 1;\nexport type T = 1;\n');
  put('tests/lemmata/R-inline.test.ts', "import { type T } from '../../src/e.ts';\nlet t: T;\n");
  put(
    'tsconfig.verbatim.json',
    JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2022', verbatimModuleSyntax: true } }),
  );
  put('packages/core/test-support/index.ts', "import { d } from '../../../src/deep.ts';\nexport const support = () => d;\n");
  put('tests/lemmata/R-support.test.ts', "import { support } from '../../packages/core/test-support/index.ts';\nsupport();\n");
});

const ALL_LIB = ['src/lib/five.ts', 'src/lib/four.ts', 'src/lib/sub/one.ts', 'src/lib/three.ts', 'src/lib/two.ts'];
const targetsOf = (test: string): string[] => [...directTargets(root, [test], 'tests/lemmata').get(test)!].sort();

afterAll(() => {
  rmSync(outer, { recursive: true, force: true });
});

describe('directTargets', () => {
  it('walks through evidence helpers and barrels, stops at the first real source', () => {
    const m = directTargets(root, ['tests/lemmata/R-x.test.ts'], 'tests/lemmata');
    // src/index.ts also re-exports c, but the test does not import it.
    expect([...m.get('tests/lemmata/R-x.test.ts')!].sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('through a barrel, only the modules that provide an imported name are targets', () => {
    // one comes through a nested barrel, five through import-then-export, three through a helper; two, four, six unused.
    expect(targetsOf('tests/lemmata/R-named.test.ts')).toEqual(['src/lib/five.ts', 'src/lib/sub/one.ts', 'src/lib/three.ts']);
  });

  it('a name exported under an alias is found behind export *', () => {
    expect(targetsOf('tests/lemmata/R-two.test.ts')).toEqual(['src/lib/two.ts']);
  });

  it('a namespace re-export (export * as ns) brings in that module', () => {
    expect(targetsOf('tests/lemmata/R-ns.test.ts')).toEqual(['src/lib/four.ts']);
  });

  it('type-only imports and re-exports load no code, so they add no target', () => {
    expect(targetsOf('tests/lemmata/R-types.test.ts')).toEqual([]);
  });

  it('when the names used cannot be read (namespace, dynamic, require, side-effect import), every re-exported module is a target', () => {
    for (const t of ['R-star', 'R-dyn', 'R-req', 'R-side']) {
      expect(targetsOf(`tests/lemmata/${t}.test.ts`), t).toEqual(ALL_LIB);
    }
  });

  it('import = require in a barrel is followed (exported after, or export import)', () => {
    expect(targetsOf('tests/lemmata/R-eqa.test.ts')).toEqual(['src/a/impl.ts']);
    expect(targetsOf('tests/lemmata/R-eqb.test.ts')).toEqual(['src/b/impl.ts']);
  });

  it('a module the barrel loads stays a target when its top level runs code, even if no imported name is its', () => {
    // plugin.ts registers the handler run() calls; pure.ts only declares, so it is still left out.
    expect(targetsOf('tests/lemmata/R-plugin.test.ts')).toEqual(['src/c/plugin.ts', 'src/c/run.ts']);
  });

  it('a module loaded for other names stays a target whenever loading it runs code', () => {
    // Decided by the user (2026-11-29): only a module whose top level just declares is left out. data.ts calls at load
    // (new Set, z.object) and stays, though it hands no function out; the rest pass one of their own functions on.
    expect(targetsOf('tests/lemmata/R-leak.test.ts')).toEqual([
      'src/f/alias.ts',
      'src/f/call.ts',
      'src/f/data.ts',
      'src/f/decl.ts',
      'src/f/deco.ts',
      'src/f/run.ts',
      'src/f/self.ts',
      'src/f/wrap.ts',
    ]);
  });

  it('a function handed out as an instantiation expression (fn<number>) still leaks', () => {
    expect(targetsOf('tests/lemmata/R-inst.test.ts')).toEqual(['src/f/run.ts', 'src/g/inst.ts', 'src/g/inst2.ts']);
  });

  it('barrels that re-export each other end, following only the name asked', () => {
    expect(targetsOf('tests/lemmata/R-cycle.test.ts')).toEqual(['src/h/two.ts']);
  });

  it("a barrel's inline-type-only re-export loads the module only under verbatimModuleSyntax", () => {
    expect(targetsOf('tests/lemmata/R-vre.test.ts')).toEqual(['src/f/run.ts']);
    const m = directTargets(root, ['tests/lemmata/R-vre.test.ts'], 'tests/lemmata', 'tsconfig.verbatim.json');
    expect([...m.get('tests/lemmata/R-vre.test.ts')!].sort()).toEqual(['src/f/run.ts', 'src/i/reg.ts']);
  });

  it('import {} from a barrel evaluates it: its side-effect imports are targets', () => {
    expect(targetsOf('tests/lemmata/R-empty.test.ts')).toEqual(['src/d/setup.ts']);
  });

  it('an inline-type-only import loads the module only under verbatimModuleSyntax', () => {
    expect(targetsOf('tests/lemmata/R-inline.test.ts')).toEqual([]);
    const m = directTargets(root, ['tests/lemmata/R-inline.test.ts'], 'tests/lemmata', 'tsconfig.verbatim.json');
    expect([...m.get('tests/lemmata/R-inline.test.ts')!]).toEqual(['src/e.ts']);
  });

  it('a test-support dir is test code: walked through, never a target', () => {
    expect(targetsOf('tests/lemmata/R-support.test.ts')).toEqual(['src/deep.ts']);
  });

  it('isReExportOnly: imports/exports/type-only declarations only', () => {
    expect(isReExportOnly("export * from './b.js';\nexport { c } from './c.js';")).toBe(true);
    expect(isReExportOnly("import { x } from './x.js';\nexport { x };\nexport type T = number;\ninterface I {}")).toBe(true);
    expect(isReExportOnly('')).toBe(true);
    expect(isReExportOnly('export const n = 1;')).toBe(false);
    expect(isReExportOnly('export function f() {}')).toBe(false);
  });

  it('test code outside the evidence dir is never a target, but the sources it imports are', () => {
    // Walking through keeps real code reachable: evidence that called the logic through a file in a test or
    // fixtures dir would otherwise hide that logic from mutation (the emulator here imports src/deep.ts).
    const m = directTargets(root, ['tests/lemmata/R-z.test.ts'], 'tests/lemmata');
    expect([...m.get('tests/lemmata/R-z.test.ts')!].sort()).toEqual(['src/b.ts', 'src/deep.ts']);
  });

  it('never returns node_modules, .d.ts or files outside the root', () => {
    const m = directTargets(root, ['tests/lemmata/R-y.test.ts'], 'tests/lemmata');
    expect([...m.get('tests/lemmata/R-y.test.ts')!]).toEqual([]);
  });
});
