import { describe, expect, it, vi } from 'vitest';
import { Modules } from '../../src/proof/modules.js';
import { codeOf, f, LINK, linkOf, PASS, problemsOf, readFrom, repo } from './helpers.js';

const REFUND = `export class NegativeAmount extends Error {}
export function refund(paid: number, asked: number): number {
  if (asked < 0) throw new NegativeAmount('negative');
  return Math.min(paid, asked);
}
`;
const fn = (body: string, top = ''): string => `${top}\nexport function f(input: any): any { ${body} }`;

describe('readLink: code it can read', () => {
  it.each<[string, string, Record<string, string>?]>([
    ['a helper in another file', `import { g } from './g';\n${fn('return g(input.a);')}`, { 'src/g.ts': 'export const g = (x: number) => x + 1;' }],
    ['an imported constant under another name', `import { MAX as LIMIT } from './g.js';\n${fn('return input.a < LIMIT;')}`, { 'src/g.ts': 'export const MAX = 1_000;' }],
    ['a default export', `import g from './g';\n${fn('return g(input.a);')}`, { 'src/g.ts': 'export default function g(x: number) { return x; }' }],
    ['export *', `import { g } from './all';\n${fn('return g(1);')}`, { 'src/all.ts': "export * from './g';", 'src/g.ts': 'export function g(x: number) { return x; }' }],
    ['a renamed re-export', `import { h } from './all';\n${fn('return h(1);')}`, { 'src/all.ts': "export { g as h } from './g';", 'src/g.ts': 'export function g(x: number) { return x; }' }],
    ['an import exported again', `import { h } from './all';\n${fn('return h(1);')}`, { 'src/all.ts': "import { g } from './g';\nexport { g as h };", 'src/g.ts': 'export function g(x: number) { return x; }' }],
    ['a folder import', `import { g } from './lib';\n${fn('return g(1);')}`, { 'src/lib/index.ts': 'export function g(x: number) { return x; }' }],
    ['a type-only package import', `import type { Z } from 'zod';\n${fn('return input.a;')}`],
    ['an arrow function', `export const f = (input: any) => input.a === 1;`],
    ['throw', fn("if (input.a < 0) throw new RangeError('low'); return 1;")],
    ['an error class with fields', fn("throw new E('X', input.a);", "class E extends Error { override name = 'E'; constructor(readonly code: string, n: number) { super(`bad ${n}`); this.n = n; } n: number; }")],
    ['?.', fn('return input.a?.b.c ?? null;')],
    ['!, as, satisfies', fn('return (input.a! as number) + (1 satisfies number);')],
    ['destructuring with rename and default', 'export function f({ a: x = 1, b: { c } }: any): any { const { d } = c; return x + d; }'],
    ['a default parameter', 'export function f(input: any, more = 2): any { return more; }'],
    ['break and continue', fn('let n = 0; for (const x of input.xs) { if (x < 0) continue; if (x > 9) break; n += x; } return n;')],
    ['switch', fn("switch (input.a) { case 'x': case 'y': return 1; default: return 2; }")],
    ['== null', fn('return input.a == null || input.b != null;')],
    ['Number.isInteger and isSafeInteger', fn('return Number.isInteger(input.a) && Number.isSafeInteger(input.a);')],
    ['Date.UTC on constants', fn('return input.now >= END;', 'const END = Date.UTC(2026, 0, 1);')],
    ['a call for its error only', fn('check(input.a); return 1;', "function check(a: number) { if (a < 0) throw new Error('x'); }")],
    ['overloads', fn('return g(1);', 'function g(x: number): number;\nfunction g(x: any): any { return x; }')],
    ['a local that hides a top-level name', fn('const LIMIT = input.a; return LIMIT;', 'let LIMIT = 3;')],
    ['CRLF and a BOM', `\uFEFF${fn('return input.a;\r\n')}\r\n`],
  ])('%s', (_name, source, more) => {
    expect(problemsOf(f(source, more))).toEqual([]);
  });

  it("reads the design's link, and names every file it read", () => {
    const code = codeOf(linkOf({ 'src/index.ts': "export { refund, NegativeAmount } from './refund.js';", 'src/refund.ts': REFUND }, LINK.replace('src/refund.js', 'src/index.js')));
    expect(code.files).toEqual(['.lemmata/conformance/R-x-001.link.ts', 'src/index.ts', 'src/refund.ts']);
    expect([...code.functions.keys()].sort()).toEqual(['.lemmata/conformance/R-x-001.link.ts#link', 'src/refund.ts#refund']);
    expect([...code.classes.keys()]).toEqual(['src/refund.ts#NegativeAmount']);
  });

  it('follows tsconfig paths', () => {
    const tsconfig = JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '@/*': ['./src/*'] } } });
    expect(codeOf(linkOf({ 'tsconfig.json': tsconfig, 'src/refund.ts': REFUND }, LINK.replace('../../src/refund.js', '@/refund'))).files).toContain('src/refund.ts');
  });

  it('takes maxItems from the link', () => {
    expect(codeOf(linkOf({ 'src/refund.ts': REFUND }, `export const maxItems = 3;\n${LINK}`)).maxItems).toBe(3);
    expect(codeOf(linkOf({ 'src/refund.ts': REFUND })).maxItems).toBeNull();
  });

  it('does not read a function nobody calls', () => {
    expect(problemsOf(f(fn('return 1;', 'export const other = (xs: number[]) => xs.filter((x) => x > 1);')))).toEqual([]);
  });
});

describe('readLink: code it refuses', () => {
  it.each<[string, string, RegExp, Record<string, string>?]>([
    ['a callback', fn('return input.xs.filter((x: number) => x > 1).length;'), /^src\/f\.ts:2 uses \.filter\(\.\.\.\); move the decision into a function without callbacks$/],
    ['a package', `import { z } from 'zod';\n${fn('return z(input);')}`, /src\/f\.ts:3 .*zod.*package/],
    ['process', fn('return process.env.X;'), /process/],
    ['a top-level let', fn('return limit;', 'let limit = 3;'), /limit.*let/],
    ['new Date', fn('return new Date();'), /new Date/],
    ['a regular expression', fn('return /a/.test(input.s);'), /regular expression/],
    ['async', 'export async function f(input: any): Promise<any> { return input; }', /async/],
    ['a changed object', fn('const r = input; r.x = 1; return r;'), /changes an object/],
    ['a changed list', fn('input.items.push(1); return 1;'), /push/],
    ['plain division', fn('return input.a / input.b;'), /rounded/],
    ['a fraction', fn('return input.a > 0.5;'), /fraction/],
    ['recursion', fn('return input.a < 1 ? 0 : f({ a: input.a - 1 });'), /recursion/],
    ['var', fn('var x = 1; return x;'), /const or let/],
    ['a constructor that does more', fn("throw new E();", 'declare function log(): void;\nclass E extends Error { constructor() { super(); log(); } }'), /constructor/],
    ['a class that extends nothing', fn('throw new E();', 'class E { }'), /extends/],
    ['a parameter named Math', 'export function f(Math: any): any { return Math.max(1, 2); }', /Math.*cannot be declared/],
    ['a parameter named undefined', 'export const f = (undefined: any) => undefined;', /undefined.*cannot be declared/],
    ['try outside the link', fn('try { return 1; } catch (e) { return 2; }'), /only in the link/],
    ['a loop over a text', fn("let n = 0; for (const c of 'abc') n += 1; return n;"), /loop over a text/],
    ['a counting loop', fn('for (let i = 0; i < 3; i++) {} return 1;'), /for \(const x of/],
    ['spread', fn('return { ...input };'), /spread/],
    ['this', fn('return this.x;'), /this/],
    ['a name used before its declaration', fn('if (input.a) { const y = x; const x = 1; return y; } return 0;', 'const x = 5;'), /before it has a value/],
    ['a function used as a value', fn('const g = h; return g(1);', 'function h(x: number) { return x; }'), /value/],
    ['calling a parameter', 'export function f(input: any, g: any): any { return g(1); }', /call/],
    ['== between values', fn('return input.a == 1;'), /===/],
    ['an unknown name', fn('return nowhere(1);'), /nowhere/],
    ['import *', `import * as g from './g';\n${fn('return g.g(1);')}`, /import \*/, { 'src/g.ts': 'export const g = (x: number) => x;' }],
    ['a file that is not TypeScript', `import { g } from './g.js';\n${fn('return g(1);')}`, /TypeScript/, { 'src/g.js': 'export const g = (x) => x;' }],
    ['a missing export', `import { h } from './g';\n${fn('return h(1);')}`, /no export h/, { 'src/g.ts': 'export const g = 1;' }],
    ['a namespace that hides a global', fn('return Math.max(1, 2);', 'namespace Math { export const max = (a: number, b: number) => a; }'), /Math/],
    ['a hoisted var that hides a global', fn('return Math.max(1, 2);', 'if (true) { var Math: any = { max: () => 9 }; }'), /Math/],
    ['import x = require', fn('return Math.max(1, 2);', "import Math = require('./g');"), /Math/, { 'src/g.ts': 'export const max = 1;' }],
    ['a file beside the source the runner may load instead', `import { g } from './g';\n${fn('return g(1);')}`, /src\/g\.js.*beside/, { 'src/g.ts': 'export const g = (x: number) => x;', 'src/g.js': 'export const g = (x) => x + 1;' }],
    ['a syntax error', 'export function f(input: any { return 1; }', /src\/f\.ts:1/],
  ])('%s', (_name, source, why, more) => {
    const problems = problemsOf(f(source, more));
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).toMatch(why);
  });

  it('a generated file', () => {
    const root = repo({ 'src/f.ts': `import { g } from './gen/g';\n${fn('return g;')}`, 'src/gen/g.ts': 'export const g = 1;' });
    expect(problemsOf(readFrom(root, PASS, ['src/gen/**'])).join('\n')).toMatch(/generated/);
  });

  it('collects every refusal, in reading order', () => {
    expect(problemsOf(f(fn('const a = /x/;\nconst b = [...input.xs];\nreturn 1;')))).toEqual([expect.stringMatching(/^src\/f\.ts:2 .*regular/), expect.stringMatching(/^src\/f\.ts:3 .*spread/)]);
  });
});

describe('readLink: constants another place changes', () => {
  const SOURCE = `import { LIMITS } from './limits';\n${fn('return LIMITS[0];')}`;
  const LIMITS = 'export const LIMITS = [1, 2, 3];';
  it.each([
    ['push', "import { LIMITS } from './limits';\n\nLIMITS.push(4);", 3],
    ['an element', "import { LIMITS as L } from './limits';\nexport function g() { L[0] = 1; }", 2],
    ['delete', "import { LIMITS } from './limits';\ndelete LIMITS[0];", 2],
    ['sort', "import { LIMITS } from './limits';\nexport const s = LIMITS.sort();", 2],
    ['Object.assign', "import { LIMITS } from './limits';\nObject.assign(LIMITS, [9]);", 2],
    ['through import *', "import * as C from './limits';\nC.LIMITS.push(4);", 2],
    ['a computed method', "import { LIMITS } from './limits';\nLIMITS['push'](4);", 2],
    ['a method picked at run time', "import { LIMITS } from './limits';\nexport const g = (k: 'push') => LIMITS[k](4);", 2],
    ['a method in parentheses', "import { LIMITS } from './limits';\n(LIMITS.push)(4);", 2],
    ['a method borrowed with call', "import { LIMITS } from './limits';\nArray.prototype.push.call(LIMITS, 4);", 2],
    ['through an old-style cast', "import { LIMITS } from './limits';\n(<number[]>LIMITS).push(4);", 2],
    ['through import * by a text key', "import * as C from './limits';\nC['LIMITS'].push(4);", 2],
    ['through import * by a computed key', "import * as C from './limits';\nexport const g = (k: 'LIMITS') => C[k].push(4);", 2],
    ['Reflect.set', "import { LIMITS } from './limits';\nReflect.set(LIMITS, 0, 9);", 2],
    ['Reflect.deleteProperty', "import { LIMITS } from './limits';\nReflect.deleteProperty(LIMITS, 0);", 2],
    ['Reflect.apply', "import { LIMITS } from './limits';\nReflect.apply(Array.prototype.push, LIMITS, [4]);", 2],
    ['Object.defineProperty', "import { LIMITS } from './limits';\nObject.defineProperty(LIMITS, 0, { value: 9 });", 2],
    ['an item found in it', "import { LIMITS } from './limits';\n(LIMITS as any).find((t: any) => t.id === 1)!.max = 9;", 2],
    ['an item of a copy', "import { LIMITS } from './limits';\n(LIMITS as any).filter((t: any) => t.id)[0].max = 9;", 2],
    ['an item of a spread copy', "import { LIMITS } from './limits';\n([...LIMITS] as any)[0].max = 9;", 2],
    ['an item through Object.values', "import { LIMITS } from './limits';\n(Object.values(LIMITS) as any)[0].max = 9;", 2],
    ['a barrel of modules loaded at run time', "export const g = async () => {\n  const { limits } = await import('./space'); limits.LIMITS.push(9); };", 2],
    ['the head of a loop', "import { LIMITS } from './limits';\nfor (LIMITS[0] of [7, 9]) {}", 2],
    ['one side of a condition', "import { LIMITS } from './limits';\nexport const g = (c: boolean) => { (c ? LIMITS : [1])[0] = 9; };", 2],
    ['a default in a pattern', "import { LIMITS } from './limits';\n[LIMITS[0] = 3] = [9];", 2],
    ['through export * as', "import { limits } from './space';\nlimits.LIMITS[0] = 9;", 2],
    ['through import * exported again', "import { again } from './space';\nagain.LIMITS.push(9);", 2],
    ['a module loaded at run time', "export const g = async () => {\n  const { LIMITS } = await import('./limits'); LIMITS.push(9); };", 2],
    ['require', "declare const require: any;\nconst { LIMITS } = require('./limits');", 2],
    ['through a renamed re-export', "import { Q } from './again';\nQ.push(4);", 2],
  ])('%s', (_name, text, line) => {
    const problems = problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/again.ts': "export { LIMITS as Q } from './limits';", 'src/space.ts': "export * as limits from './limits';\nimport * as again from './limits';\nexport { again };", 'src/other.ts': text }));
    expect(problems).toEqual([expect.stringMatching(new RegExp(`^src/other\\.ts:${line} changes .*LIMITS`))]);
  });

  it.each([
    ['a script', '<template><p /></template>\n<script setup lang="ts">\nimport { LIMITS } from "./limits";\nLIMITS.push(9);\n</script>\n', 4],
    ['v-model', '<script setup lang="ts">\nimport { LIMITS } from "./limits";\n</script>\n<template><input v-model.number="LIMITS[0]" /></template>\n', 4],
    ['a script tag with much in it', `<script setup lang="ts" data-x="${'x'.repeat(3000)}">\nimport { LIMITS } from "./limits";\n\nLIMITS.push(9);\n</script>\n`, 4],
    ['a script that never ends', '<p />\n<script>\nimport { LIMITS } from "./limits";\nLIMITS.push(9);\n', 4],
    ['after a component called ScriptSomething', '<script setup lang="ts">\nimport { LIMITS } from "./limits";\n</script>\n<template><ScriptLoader /><script-note>a</script-note><input v-model="LIMITS[0]" /></template>\n', 4],
    ['after a script in a comment', '<!-- <script> -->\n<script setup lang="ts">\nimport { LIMITS } from "./limits";\nLIMITS.push(9);\n</script>\n', 4],
    ['after letters that grow in lower case', `<p>${'\u0130'.repeat(300)}</p>\n<script setup lang="ts">\nimport { LIMITS } from "./limits";\nLIMITS.push(9);\n</script>\n`, 4],
    ['markup after a script that never ends', '<script>\nimport { LIMITS } from "./limits";\n\n<input v-model="LIMITS[0]" />\n', 4],
    ['.sync', '<script setup lang="ts">\nimport { LIMITS } from "./limits";\n</script>\n<template><Box :value.sync="LIMITS[0]" /></template>\n', 4],
    ['nested parentheses in markup', '<script setup lang="ts">\nimport { LIMITS } from "./limits";\n</script>\n<template><b @click="LIMITS.find((l) => f(l)).max = 9" /></template>\n', 4],
    ['the template', '<script setup lang="ts">\nimport { LIMITS } from "./limits";\n</script>\n<template><b @click="LIMITS[0] = 9" /></template>\n', 4],
  ])('changed in a component file: %s', (_name, text, line) => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/App.vue': text }))).toEqual([expect.stringMatching(new RegExp(`^src/App\\.vue:${line} changes .*LIMITS`))]);
  });
  it.each([
    ['after a brace that never closes', '<p>a { b</p> <input bind:value={LIMITS[0]} />'],
    ['after a brace in a text', '<b on:click={() => { log("}"); LIMITS[0] = 9; }}>x</b>'],
    ['after an open brace in a text', '<b title={say("{")}>x</b><input bind:value={LIMITS[0]} />'],
    ['after one brace too many', '<p>a } b</p> <input bind:value={LIMITS[0]} />'],
    ['bind:', '<input type="number" bind:value={LIMITS[0]} />'],
    ['a handler', '<button on:click={() => { LIMITS[0] = 9; }}>x</button>'],
  ])('changed in Svelte markup: %s', (_name, markup) => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/App.svelte': `<script lang="ts">\n  import { LIMITS } from './limits';\n</script>\n${markup}\n` }))).toEqual([expect.stringMatching(/^src\/App\.svelte:4 changes/)]);
  });
  it.each([
    '<Table LIMITS={LIMITS} />', '<Table LIMITSOpen={true} />', '<!-- LIMITS -->', '<p class="LIMITS--open">it\'s = "</p>', '<style>.LIMITS--wide { color: red }</style>', '{#each LIMITS as l}<i>{l}</i>{/each}', '<p>{LIMITS[0] === 3 ? "a" : "b"}</p>',
  ])('markup that changes nothing: %s', (markup) => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/App.svelte': `<script lang="ts">\n  import { LIMITS } from './limits';\n</script>\n${markup}\n` }))).toEqual([]);
  });
  it('a component that only shows it is fine, and so is sorting a copy', () => {
    expect(problemsOf(f(SOURCE, {
      'src/limits.ts': LIMITS,
      'src/App.vue': '<script setup lang="ts">\nimport { LIMITS } from "./limits";\n</script>\n<template><b v-for="l in LIMITS" :max="LIMITS[0]" :key="l" @click="x = LIMITS[1]" /></template>\n',
      'src/copy.ts': "import { LIMITS } from './limits';\nexport const a = LIMITS.slice().sort();\nexport const b = LIMITS.map((x) => x + 1);\nb.push(1);\nexport const n = LIMITS.filter((x) => x > 1).reverse();\nexport const o = LIMITS.slice().sort().reverse();\nexport const p = LIMITS.map((x) => x).sort().splice(0, 1);\nexport const q = [...LIMITS].sort();\nexport const r = Array.from(LIMITS).fill(0);",
      'src/lazy.ts': "export const g = () => import('./copy');",
    }))).toEqual([]);
  });
  it.each([
    ['a function', 'function g(n: number) { return n; }\ng = (n) => (n === 5 ? 0 : n);', 'return g(input.a);'],
    ['a function in a loop head', 'function g(n: number) { return n; }\nfor (g of [(n: number) => 0]) {}', 'return g(input.a);'],
    ['an error class', "class E extends Error {}\nE = class extends Error {};", 'throw new E();'],
    ['what an error class passes on', "class E extends Error {}\n(E.prototype as any).code = 7;", 'throw new E();'],
  ])('%s given a new value', (_name, top, body) => {
    expect(problemsOf(f(fn(body, top))).join()).toMatch(/src\/f\.ts:2 changes (g|E) /);
  });
  it('a field set on a function changes nothing it does', () => {
    expect(problemsOf(f(fn('return g(input.a);', "function g(n: number) { return n; }\n(g as any).displayName = 'g';")))).toEqual([]);
  });

  it.each([
    ['a computed key of a module', "import * as C from './limits';\nexport const g = (k: keyof typeof C) => (C[k] as any).push(4);"],
    ['a computed key of a module from a barrel', "import { all } from './space2';\nexport const g = (k: keyof typeof all) => (all[k] as any).push(4);"],
    ['a computed key beside a default import', "import d, /* all */ * as C from './limits';\nexport const g = (k: keyof typeof C) => (C[k] as any).push(d);"],
    ['a comment inside export * as', "import { deep } from './deep';\nexport const g = (k: keyof typeof deep) => (deep[k] as any).push(4);"],
    ['a comment with a star before the module', "import * as C from /* a * b */ './limits';\nexport const g = (k: keyof typeof C) => (C[k] as any).push(4);"],
    ['a renamed export behind a barrel', "import * as A from './a-barrel';\nexport const g = (k: keyof typeof A) => (A[k] as any).push(4);"],
    ['a name written with an escape', "import { LIM\\u0049TS } from './limits';\nLIM\\u0049TS.push(4);"],
  ])('changed by a file that never says its name: %s', (_name, text) => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/space2.ts': "export * as all from './limits';", 'src/deep.ts': "export * as deep from /* the 'limits' */ // here\n './limits';", 'src/a-barrel.ts': "export * from './z-renamed';", 'src/z-renamed.ts': "export { LIMITS as Q } from './limits';", 'src/other.ts': text }))).toEqual([expect.stringMatching(/^src\/other\.ts:2 changes .*LIMITS/)]);
  });
  it('an entry file that only loads the code at run time changes nothing', () => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/main.ts': "export const start = async () => (await import('./limits')).toString();\nimport * as path from './paths';\npath.a.push(1);", 'src/paths.ts': 'export const a = [1];' }))).toEqual([]);
  });

  it('does not read files whose whole-module imports lead elsewhere', () => {
    const files: Record<string, string> = { 'src/limits.ts': LIMITS, 'src/ui.ts': 'export const Box = 1;' };
    for (let i = 0; i < 400; i++) files[`src/pages/p${i}.tsx`] = `import * as React from 'react';\nimport { Box } from '../ui';\nexport const p${i} = [React, Box];`;
    const root = repo({ ...files, 'src/f.ts': SOURCE });
    const opened = vi.spyOn(Modules.prototype, 'file');
    try {
      expect(problemsOf(readFrom(root, PASS))).toEqual([]);
      expect([...new Set(opened.mock.calls.map(([f]) => f))].filter((f) => f.startsWith('src/pages/'))).toEqual([]);
    } finally {
      opened.mockRestore();
    }
  });

  it('changed in its own file', () => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': `${LIMITS}\nexport const add = (n: number) => { LIMITS.push(n); };` })).join()).toMatch(/src\/limits\.ts:2 changes/);
  });

  it('changed through a default export, whose importers never say the name', () => {
    const files = { 'src/limits.ts': 'const LIMITS = [1, 2, 3];\nexport { LIMITS };\nexport default LIMITS;', 'src/other.ts': "import caps from './limits';\ncaps.push(4);" };
    expect(problemsOf(f(SOURCE, files))).toEqual([expect.stringMatching(/^src\/other\.ts:2 changes/)]);
  });

  it('changed by a file the search would skip as test code, when the proof itself reads that file', () => {
    const files = { 'src/limits.ts': LIMITS, 'src/fixtures/g.ts': "import { LIMITS } from '../limits';\nexport const g = (x: number) => x;\nLIMITS.push(4);" };
    expect(problemsOf(f(`import { g } from './fixtures/g';\nimport { LIMITS } from './limits';\n${fn('return g(1) + LIMITS[0];')}`, files)).join()).toMatch(/src\/fixtures\/g\.ts:3 changes/);
  });

  it('changed by a helper in a test folder, which shipped code may load', () => {
    expect(problemsOf(f(SOURCE, { 'src/limits.ts': LIMITS, 'src/test-support/seed.ts': "import { LIMITS } from '../limits';\nLIMITS.push(4);", 'src/main.ts': "import './test-support/seed';" })).join()).toMatch(/src\/test-support\/seed\.ts:2 changes/);
  });

  it('is not misled by a local of the same name, a reader or a test', () => {
    expect(problemsOf(f(SOURCE, {
      'src/limits.ts': LIMITS,
      'src/fourth.ts': "import { LIMITS } from './limits';\nexport const a = Object.assign([], LIMITS);\nexport const k = Object.keys(LIMITS);\nexport const o = Object.freeze(LIMITS);",
      'src/other.ts': "import { LIMITS } from './limits';\nexport function g(LIMITS: number[]) { LIMITS.push(1); }\nexport const n = LIMITS.length;",
      'src/third.ts': 'const LIMITS = [1];\nLIMITS.push(2);',
      'src/limits.test.ts': "import { LIMITS } from './limits';\nLIMITS.push(4);",
    }))).toEqual([]);
  });
});
