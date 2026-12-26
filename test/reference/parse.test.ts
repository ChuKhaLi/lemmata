import { describe, expect, it } from 'vitest';
import { parseReference } from '../../src/reference/parse.js';

const NL = '\n';
/** A valid file whose function body is `body`. */
const wrap = (body: string, top = ''): string =>
  [`type Input = { a: number; b: number; s: string; list: number[] };`, `type Outcome = { outcome: 'accept' } | { outcome: 'reject' } | { outcome: 'value'; value: unknown };`, top, `export function reference(input: Input): Outcome {`, body, `}`].join(NL);
const OK = `return { outcome: 'accept' };`;
const problems = (source: string): string[] => {
  const r = parseReference(source);
  return 'problems' in r ? r.problems : [];
};

describe('parseReference', () => {
  it('takes every allowed form', () => {
    const src = wrap(
      [
        `  let total = 0;`,
        `  for (const x of input.list) { total += x; total = total - 1; }`,
        `  for (const c of input.s) if (c === 'z') return { outcome: 'reject' };`,
        `  const big = Math.max(input.a, input.b, LIMIT) > Math.abs(-3) && !(input.a <= 0) || input.s.startsWith('x');`,
        `  const half = Math.floor(input.a / 2) + Math.ceil(input.b / 2) + Math.trunc((input.a / 3)) + input.a % 2;`,
        `  const first = input.list.length > 0 ? input.list[0] : null;`,
        `  if (big) { return { outcome: 'value', value: { half, total: helper(total), 'k-1': [first ?? 0] } }; }`,
        `  else if (input.s.includes('q') || input.s.endsWith(\`r\`) || input.list.includes(3)) return { outcome: 'accept' as const };`,
        `  return { outcome: 'reject' };`,
      ].join(NL),
      `interface Unused { x: string }${NL}const LIMIT = 1_000;${NL}function helper(n: number): number { return -n * 2; }`,
    );
    expect(problems(src)).toEqual([]);
  });

  it.each([
    ['an import', `import fs from 'node:fs';`, '', /only types, constants and functions/],
    ['a top-level let', `let n = 1;`, '', /only plain `const`/],
    ['a second export', `export function other(): number { return 1; }`, '', /`reference` must be exported, and nothing else/],
    ['a class', `class A {}`, '', /only types, constants and functions/],
    ['an async function', `async function f(): Promise<number> { return 1; }`, '', /only plain functions/],
    ['a while loop', '', `while (true) {}`, /only const, let/],
    ['a for loop', '', `for (let i = 0; i < 3; i++) {}`, /only const, let/],
    ['a bare call', '', `input.list.push(1);`, /only const, let/],
    ['a field assignment', '', `input.a = 1;`, /only const, let/],
    ['a fraction', '', `const x = 0.5;`, /only integers/],
    ['a bare division', '', `const x = input.a / 2;`, /must be rounded/],
    ['Math.floor without a division', '', `const x = Math.floor(input.a);`, /takes exactly one division/],
    ['Math.random', '', `const x = Math.random();`, /only Math\.min/],
    ['a regular expression', '', `const x = /a/.test(input.s);`, /can be called/],
    ['new', '', `const x = new Date();`, /this syntax is not allowed/],
    ['an arrow function', '', `const f = (x: number) => x;`, /this syntax is not allowed/],
    ['destructuring', '', `const { a } = input;`, /no destructuring/],
    ['loose equality', '', `const x = input.a == 1;`, /use === or !==/],
    ['optional chaining', '', `const x = input?.a;`, /`\?\.` is not allowed/],
    ['a global', '', `const x = globalThis;`, /this name is not allowed/],
    ['a cast', '', `const x = input.a as unknown;`, /type assertions/],
    ['spread in a call', '', `const x = Math.max(...input.list);`, /spread/],
    ['a spread that is not first', '', `const x = { a: 1, ...input };`, /spread/],
    ['a hole', '', `const x = [1, , 2];`, /hole/],
    ['typeof', '', `const x = typeof input.a;`, /this syntax is not allowed/],
    ['a template with values', '', 'const x = `${input.a}`;', /this syntax is not allowed/],
  ])('refuses %s and names its line', (_what, top, body, why) => {
    const found = problems(wrap(`${body}${NL}${OK}`, top));
    expect(found[0]).toMatch(why);
    expect(found[0]).toMatch(top === '' ? /^line 5: / : /^line 3: /);
  });

  it('reports every refused statement, not only the first', () => {
    expect(problems(wrap(`const x = 0.5;${NL}while (true) {}${NL}${OK}`))).toHaveLength(2);
  });

  it('refuses recursion, direct or not', () => {
    const top = `function f(n: number): number { return g(n); }${NL}function g(n: number): number { return f(n); }`;
    expect(problems(wrap(OK, top))).toEqual(['recursion is not allowed: f → g → f']);
  });

  it('needs the exported function', () => {
    expect(problems(`const x = 1;`)).toEqual(['the file must export one function named `reference`']);
  });

  it('refuses type errors, missing returns and ways to silence them', () => {
    expect(problems(wrap(`const x: string = input.a;${NL}${OK}`))[0]).toMatch(/^line 5: Type 'number' is not assignable/);
    expect(problems(wrap(`if (input.a > 0) ${OK}`))[0]).toMatch(/not all code paths|lacks ending return/i);
    expect(problems(wrap(`// @ts-ignore${NL}const x: string = input.a;${NL}${OK}`))[0]).toMatch(/@ts-ignore is not allowed/);
    expect(problems(wrap(`const x = process.env;${NL}${OK}`))[0]).toMatch(/Cannot find name 'process'/);
  });

  it.each(['/// <reference path="//host/share/x.d.ts" />', '/// <reference types="node" />', '/// <reference lib="dom" />', '/// <reference no-default-lib="true"/>', '/// <amd-dependency path="x" />'])(
    'refuses the directive %s, which would open other files',
    (line) => expect(problems(line + NL + wrap(OK))[0]).toMatch(/directives are not allowed/),
  );

  it('an import inside a type finds nothing', () => {
    expect(problems(wrap(OK, `type P = import('../../package.json').x;`))[0]).toMatch(/Cannot find module/);
  });

  it('reports a file that would overflow the compiler itself', () => {
    expect(problems(`export type A = ${'('.repeat(9_900)}1${')'.repeat(9_900)};`)).not.toEqual([]);
  });

  it('reports a syntax error, a file that is too long and one nested too deeply', () => {
    expect(problems(`export function reference(`)[0]).toMatch(/^line 1: /);
    expect(problems(wrap(OK, `// ${'x'.repeat(20_001)}`))[0]).toMatch(/longer than/);
    expect(problems(wrap(`const x = ${'!'.repeat(400)}true;${NL}${OK}`))[0]).toMatch(/nested too deeply/);
  });
});
