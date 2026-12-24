import { describe, expect, it } from 'vitest';
import { errorClasses, signatureOf } from '../../src/proof/signature.js';
import { repo } from './helpers.js';

const of = (files: Record<string, string>, name = 'f'): string => signatureOf(repo(files), null, 'src/f.ts', name) ?? '(none)';

describe('signatureOf', () => {
  it('takes a type from where the file imports it, not from anywhere it happens to exist', () => {
    const text = of({
      'src/f.ts': "import { log } from './audit.js';\nimport type { Input as In } from './index';\nexport function f(i: In): number { log(i); return 4711; }",
      'src/audit.ts': 'type Input = { userId: string };\nexport const log = (x: unknown): void => {};',
      'src/index.ts': "export * from './t';", 'src/t.ts': "import type { Money } from './money';\n/** what a customer paid */\nexport interface Input extends Base { paid: Money; /* note */ kind: Kind }\ninterface Base { id: string }\ntype Kind = 'a' | 'b';",
      'src/money.ts': 'export type Money = number;',
    });
    expect(text).toMatch(/f\(i: In\): number$/);
    for (const s of ['interface In extends Base', 'paid: Money', "type Kind = 'a' | 'b'", 'interface Base', 'type Money = number']) expect(text).toContain(s);
    for (const s of ['userId', 'customer', 'note', '4711']) expect(text).not.toContain(s);
  });
  it.each<[string, string, RegExp]>([
    ['a typed constant', 'type Rule = (i: { paid: number }) => boolean;\nexport const f: Rule = (i) => i.paid > 1;', /type Rule = \(i: \{\s*paid: number;?\s*\}\) => boolean;\nf: Rule$/],
    ['satisfies', 'export const f = ((paid: number): boolean => paid > 1) satisfies unknown;', /^f\(paid: number\): boolean$/],
    ['values of a constant', "const STATUSES = ['open', 'done'] as const;\nexport function f(s: (typeof STATUSES)[number]): number { return 1; }", /const STATUSES = \['open', 'done'\] as const;\nf\(s: \(typeof STATUSES\)\[number\]\): number$/],
    ['a type parameter', "type Base = { n: number };\nexport function f<K extends Base>(x: K): K { return x; }", /type Base[^]*f<K extends Base>\(x: K\): K$/],
    ['overloads', 'export function f(a: number): number;\nexport function f(a: string): string;\nexport function f(a: any): any { return a; }', /^f\(a: number\): number\nf\(a: string\): string$/],
    ['a class', 'class Order { readonly total: number = 5; private x = 1; cancel(): void { this.x = 4711; } }\nexport function f(o: Order): number { return 1; }', /^interface Order \{ total: number \}\nf\(o: Order\): number$/],
    ['defaults, which say what the function does', 'export function f({ paid, days = 30 }: { paid: number; days?: number }, most = 500): number { return 1; }', /^f\(\{ paid, days \}: \{[^]*\}, most\?\): number$/],
  ])('%s', (_name, code, wanted) => {
    expect(of({ 'src/f.ts': code })).toMatch(wanted);
  });
  it('a type of a module taken as a whole, and a function from another file', () => {
    expect(of({ 'src/f.ts': "import * as T from './t';\nexport { g as f } from './g';", 'src/t.ts': '', 'src/g.ts': "import * as T from './t2';\nexport const g = (i: T.Input): number => 1;", 'src/t2.ts': 'export type Input = { paid: number };' })).toMatch(/type Input = [^]*paid: number[^]*g\(i: T\.Input\): number$/);
  });
  it('keeps values that may be secret, or belong to another file, to itself', () => {
    const text = of({
      'src/f.ts': "import { REMOTE } from './env';\nconst API_KEYS = ['sk-1'] as const;\nconst CONFIG = { mode: 'x', dbPassword: 'hunter2' } as const;\nconst BUILT = [REMOTE.url] as const;\nexport function f(a: (typeof API_KEYS)[number], b: typeof CONFIG, c: typeof REMOTE, d: typeof BUILT): number { return 1; }",
      'src/env.ts': "export const REMOTE = { url: 'https://user:pw@host' } as const;",
    });
    expect(text).toBe('f(a: (typeof API_KEYS)[number], b: typeof CONFIG, c: typeof REMOTE, d: typeof BUILT): number');
  });
  it('gives nothing for a name that is no function', () => {
    expect(of({ 'src/f.ts': 'export const f = 3;' })).toBe('(none)');
  });
});

describe('errorClasses', () => {
  const root = (n: number, body = '') => repo({
    'src/f.ts': "import { Low } from './e0';\nexport class Own extends Low {}",
    ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/e${i}.ts`, `${i + 1 < n ? `import './e${i + 1}';\n` : ''}export class E${i} extends Error { constructor(readonly reason: string) { super(reason); } }\nexport class Low extends E${i} {}\nexport class Service${i} extends Base { run() { return 4711; } }\nclass Base {}\n${body}`])),
  });
  it('gives the error classes imported files declare, and no other class', async () => {
    const got = await errorClasses(root(2), 'src/f.ts', 'tests/lemmata', null);
    expect(got.map((c) => c.file)).toEqual(['src/e0.ts', 'src/e1.ts']);
    expect(got[0]!.text).toBe('export class E0 extends Error { constructor(readonly reason: string) { super(reason); } }\nexport class Low extends E0 {}');
  });
  it('stays small however much is imported', async () => {
    const got = await errorClasses(root(60, `export class Big extends Error { x = '${'y'.repeat(3000)}'; }`), 'src/f.ts', 'tests/lemmata', null);
    expect(got.reduce((n, c) => n + c.text.length, 0)).toBeLessThanOrEqual(20_000);
    expect(got[0]!.file).toBe('src/e0.ts');
  });
});
