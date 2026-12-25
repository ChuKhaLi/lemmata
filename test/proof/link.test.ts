import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { linkedFunction, linkedRules, linkRel, loadLink, readLinkText } from '../../src/proof/link.js';
import { castsIn, sharedNames } from '../../src/proof/casts.js';
import { linkProblems } from '../../src/proof/linkRules.js';
import { problemText } from '../../src/proof/read.js';
import { codeOf, LINK, LINK_REL, readFrom, repo } from './helpers.js';

it('linkedFunction: the function called, even where its code cannot be followed; none for a link that is not fine', async () => {
  const dir = repo({
    'src/f.ts': 'export function f(xs: number[]): number { return xs.filter((x) => x > 0).length; }\nexport const g = (n: number): number => n;\n',
    'src/named.ts': 'function impl(n: number): number { return n; }\nexport { impl as refund };\n', 'src/index.ts': "export { refund } from './named.js';\n",
    'src/def.ts': 'export default function capRefund(n: number): number { return n; }\n', 'src/f.test.ts': 'export const t = (n: number): number => n;\n',
  });
  const config = await loadConfig(dir);
  const at = async (body: string, top = "import { f, g } from '../../src/f.js';"): Promise<unknown> => {
    mkdirSync(path.join(dir, '.lemmata/conformance'), { recursive: true });
    writeFileSync(path.join(dir, LINK_REL), `${top}\nexport function link(input: any): any { ${body} }\n`);
    return linkedFunction(dir, 'R-x-001', config);
  };
  expect(await linkedFunction(dir, 'R-x-001', config)).toBeNull();
  expect(await at("return { outcome: 'value', value: f(input.xs) };")).toEqual({ file: 'src/f.ts', name: 'f', definedIn: 'src/f.ts' });
  expect(await at("return { outcome: 'value', value: g(input.n) };")).toEqual({ file: 'src/f.ts', name: 'g', definedIn: 'src/f.ts' });
  // The name a test can import, not the one the function has inside its file.
  const call = (as: string): string => `return { outcome: 'value', value: ${as}(input.n) };`;
  expect(await at(call('refund'), "import { refund } from '../../src/named.js';")).toEqual({ file: 'src/named.ts', name: 'refund', definedIn: 'src/named.ts' });
  expect(await at(call('r'), "import { refund as r } from '../../src/index.js';")).toEqual({ file: 'src/index.ts', name: 'refund', definedIn: 'src/named.ts' });
  expect(await at(call('cap'), "import cap from '../../src/def.js';")).toEqual({ file: 'src/def.ts', name: 'default', definedIn: 'src/def.ts' });
  for (const f of ['(refund)', 'refund!', '(refund as any)']) expect(await at(call(f), "import { refund } from '../../src/named.js';"), f).toMatchObject({ file: 'src/named.ts', name: 'refund' });
  expect(await at(call('t'), "import { t } from '../../src/f.test.js';")).toBeNull();
  expect(await at("return { outcome: 'value', value: g(input.n + 1) };")).toBeNull();
  expect(await at("return { outcome: 'value', value: [1].map(g) };")).toBeNull();
  expect(await at('this is no link (')).toBeNull();
});

it('sharedNames: functions whose name something else at the top of the file has too', () => {
  const dir = repo({ 'src/f.ts': [
    'export function plain(n: number): number { const inner = (): number => n; return inner(); }',
    'export function member(n: number): number { return n; }',
    'export const map = { member: (n: number): number => n + 1, only: 1 };',
    'export function method(n: number): number { return n; }',
    'export const o = { method(n: number): number { return n + 1; } };',
    'export const field = (n: number): number => n;',
    'export default class { field = (n: number): number => n + 1; }',
    'export function over(n: number): number; export function over(n: string): number; export function over(n: any): number { return 1; }',
    'export function around(): number { const plain = (): number => 2; return plain(); }',
    'export const alone = (n: number): number => n;',
    'export function slash(n: number): number { return n; }',
    "export const odd = { 'slash/x': (n: number): number => n + 1 };",
  ].join('\n') });
  const all = ['slash', 'plain', 'member', 'method', 'field', 'over', 'around', 'alone'].map((n) => `src/f.ts#${n}`);
  expect(sharedNames(dir, all)).toEqual(['src/f.ts#slash', 'src/f.ts#member', 'src/f.ts#method', 'src/f.ts#field']);
  expect(sharedNames(dir, ['src/gone.ts#f'])).toEqual([]);
});

it('castsIn: code a type assertion hides from Stryker, in the functions given only', () => {
  const dir = repo({ 'src/f.ts': [
    'export function f(a: number, o: any): boolean {',
    '  if ((a < 1) as boolean) return false;',
    '  const plain = a as number; const field = o.x as number; const called = g(a) as number;',
    '  const text = (<string>("x" + a)); const flag = (!o.y) satisfies boolean;',
    '  const maybe = o?.z as number; const starts = o.s.startsWith("a") as boolean;',
    '  return plain + field + called > 1;',
    '}',
    'export const g = (n: number): number => (n > 1 ? 1 : 0) as number;',
    'export function other(n: number): number { return (n + 1) as number; }',
    'export default (n: number): number => (n + 2) as number;',
  ].join('\n') });
  expect(castsIn(dir, ['src/f.ts#f'])).toEqual(['src/f.ts:2', 'src/f.ts:5']);
  expect(castsIn(dir, ['src/f.ts#f', 'src/f.ts#g'])).toEqual(['src/f.ts:2', 'src/f.ts:5', 'src/f.ts:8']);
  expect(castsIn(dir, ['src/f.ts#default'])).toEqual(['src/f.ts:10']);
  expect(castsIn(dir, ['src/gone.ts#f'])).toEqual([]);
});

const REFUND = `export class AppError extends Error { constructor(readonly code: string) { super(code); } }
export class NegativeAmount extends Error {}
export function refund(paid: number, asked: number): number { if (asked < 0) throw new NegativeAmount('neg'); return Math.min(paid, asked); }
export function check(o: { paid: number; m?: number }): void { if (o.paid < 0) throw new AppError('NEG'); }
export const rate = (paid: number): { amount: number } | null => (paid < 0 ? null : { amount: paid });
`;
const root = repo({ 'src/refund.ts': REFUND });
const link = (body: string, top = ''): string => `import { refund, check, rate, AppError, NegativeAmount } from '../../src/refund.js';\n${top}\nexport function link(input: any): any { ${body} }`;
const problems = (source: string): string => linkProblems(codeOf(readFrom(root, source))).map(problemText).join('\n');
const caught = (handler: string): string => link(`try { return { outcome: 'value', value: refund(input.paid, input.asked) }; } catch (e: any) { ${handler} }`);

describe('linkProblems', () => {
  it.each<[string, string]>([
    ["the design's link", LINK],
    ['null to undefined', link('check({ paid: input.paid, m: input.m === null ? undefined : input.m }); return { outcome: "accept" };')],
    ['locals before and after', link("const p = input.paid; const r = refund(p, input.asked); if (r > 10) return { outcome: 'reject:big' }; return { outcome: 'value', value: r };")],
    ['a destructured input', "import { refund } from '../../src/refund.js';\nexport function link({ paid, asked }: any): any { return { outcome: 'value', value: refund(paid, asked) }; }"],
    ['a field of the result', link('return { outcome: "value", value: rate(input.paid)?.amount ?? -1 };')],
    ['the result decides', link('return rate(input.paid) === null ? { outcome: "reject:none" } : { outcome: "accept" };')],
    ['a result kept in a let', link("let r; try { r = refund(input.paid, input.asked); } catch (e) { if (e instanceof NegativeAmount) return { outcome: 'reject:negative' }; throw e; } return { outcome: 'value', value: r };")],
    ['code and message', caught("if (e instanceof AppError && e.code === 'NEG') return { outcome: 'reject:negative' }; if (e instanceof NegativeAmount || e instanceof RangeError) return { outcome: 'reject:negative' }; throw e;")],
    ['Error with its message', caught("if (e instanceof Error && e.message === 'neg') { return { outcome: 'reject:negative' }; } else { throw e; }")],
    ['Error with a message kept in a constant', caught("if (e instanceof Error && e.message === NEG) return { outcome: 'reject:negative' }; throw e;").replace('\n\n', "\nconst NEG = 'neg';\n")],
    ['a cap', `export const maxItems = 3;\n${LINK}`],
  ])('accepts %s', (_name, source) => {
    expect(problems(source)).toBe('');
  });

  it.each<[string, string, RegExp]>([
    ['the input deciding after the call', link("const r = refund(input.paid, input.asked); if (input.asked < 0) return { outcome: 'reject:negative' }; return { outcome: 'value', value: r };"), /after the call.*input/],
    ['the input as the answer', link("refund(input.paid, input.asked); return { outcome: 'value', value: input.paid };"), /after the call.*input/],
    ['the input through a local', link("const p = input.paid; refund(p, input.asked); return { outcome: 'value', value: p };"), /after the call.*input/],
    ['the input through a let', link("let q = 0; q = input.paid; refund(q, 1); return { outcome: 'value', value: q };"), /before the call|after the call/],
    ['the input beside the result', link("return { outcome: 'value', value: refund(input.paid, 1) + input.asked };"), /after the call.*input/],
    ['the input in a handler', caught("if (e instanceof NegativeAmount && input.asked < 0) return { outcome: 'reject:negative' }; throw e;"), /after the call.*input/],
    ['a condition on the input in an argument', link("const a = input.asked < 0 ? 0 : input.asked; return { outcome: 'value', value: refund(input.paid, a) };"), /before the call/],
    ['arithmetic in an argument', link("return { outcome: 'value', value: refund(input.paid - 1, input.asked) };"), /before the call/],
    ['a branch around the call', link("if (input.asked < 0) return { outcome: 'reject:negative' }; return { outcome: 'value', value: refund(input.paid, input.asked) };"), /before the call/],
    ['a call on one side only', link("return input.paid === null ? { outcome: 'accept' } : { outcome: 'value', value: refund(input.paid, 1) };"), /condition/],
    ['a call that ?. can skip', link('const r = NONE?.[refund(input.paid, 1)]; return { outcome: r === undefined ? "accept" : "reject:x" };', 'const NONE = null as number[] | null;'), /condition/],
    ['a call after &&', link("return { outcome: 'value', value: input.p && refund(input.paid, 1) };"), /condition/],
    ['a call in a loop', link('for (const x of input.xs) check(x); return { outcome: "accept" };'), /condition|loop/],
    ['two calls', link("return { outcome: 'value', value: refund(refund(1, 2), input.asked) };"), /one call/],
    ['no call', link("return { outcome: 'value', value: 1 };"), /one call/],
    ['a call of its own function', link("return { outcome: 'value', value: own(input.paid) };", 'function own(x: number) { return x; }'), /own source|imported/],
    ['a catch without instanceof', caught("return { outcome: 'reject:negative' };"), /instanceof/],
    ['a catch that does not rethrow', caught("if (e instanceof NegativeAmount) return { outcome: 'reject:negative' }; return { outcome: 'accept' };"), /instanceof/],
    ['a catch that ends silently', link("try { refund(input.paid, 1); } catch (e) { if (e instanceof NegativeAmount) return { outcome: 'reject:negative' }; } return { outcome: 'accept' };"), /throw e/],
    ['a negated instanceof', caught("if (!(e instanceof NegativeAmount)) return { outcome: 'accept' }; throw e;"), /instanceof/],
    ['instanceof or anything', caught("if (e instanceof NegativeAmount || e.message === 'x') return { outcome: 'accept' }; throw e;"), /instanceof/],
    ['a crash read as an answer', caught("if (e instanceof TypeError) return { outcome: 'reject:negative' }; throw e;"), /TypeError/],
    ['Error alone, which takes crashes too', caught("if (e instanceof Error) return { outcome: 'reject:negative' }; throw e;"), /instanceof Error.*crash.*message/],
    ['Error with a message it must not have', caught("if (e instanceof Error && e.message !== 'x') return { outcome: 'reject:negative' }; throw e;"), /instanceof Error/],
    ['a catch without a name', link("try { refund(input.paid, 1); } catch { throw new Error('x'); } return { outcome: 'accept' };"), /instanceof|throw e/],
  ])('refuses %s', (_name, source, why) => {
    expect(problems(source)).toMatch(why);
  });
});

describe('maxItems', () => {
  it.each(['0', '-1', '1.5', '2 + 1', '"3"'])('refuses %s', (value) => {
    const r = readFrom(root, `export const maxItems = ${value};\n${LINK}`);
    expect('problems' in r && r.problems.map(problemText).join()).toMatch(/maxItems must be a whole number/);
  });
});

describe('loadLink', () => {
  const setup = async (text: string, where: 'locked' | 'draft' = 'locked') => {
    const dir = repo({ 'src/refund.ts': REFUND, '.lemmata/config.yaml': '{}\n' });
    mkdirSync(path.dirname(path.join(dir, linkRel('R-x-001', where))), { recursive: true });
    writeFileSync(path.join(dir, linkRel('R-x-001', where)), text);
    return { dir, config: await loadConfig(dir) };
  };

  it('loads a locked or drafted link, as if both stood in the same place', async () => {
    expect(linkRel('R-x-001', 'locked')).toBe(LINK_REL);
    for (const where of ['locked', 'draft'] as const) {
      const { dir, config } = await setup(LINK, where);
      const r = await loadLink(dir, 'R-x-001', where, config);
      expect(r && 'code' in r && r.code.entry).toBe(`${LINK_REL}#link`);
      expect(await linkedRules(dir, where)).toEqual(['R-x-001']);
    }
  });

  it('gives null when there is none, and the text without a BOM', async () => {
    const { dir, config } = await setup(`\uFEFF${LINK}`);
    expect(await loadLink(dir, 'R-x-002', 'locked', config)).toBeNull();
    expect(await linkedRules(dir, 'draft')).toEqual([]);
    expect(await readLinkText(dir, 'R-x-001', 'locked')).toBe(LINK);
  });

  it('names the file in every problem: reading, rules and types', async () => {
    const at = async (text: string): Promise<string> => {
      const { dir, config } = await setup(text);
      const r = await loadLink(dir, 'R-x-001', 'locked', config);
      return r && 'problems' in r ? r.problems.join('\n') : '';
    };
    expect(await at(LINK.replace('input.paid,', '/x/,'))).toMatch(/R-x-001\.link\.ts:8 .*regular expression/);
    expect(await at(LINK.replace('input.paid,', 'input.paid + 1,'))).toMatch(/R-x-001\.link\.ts:8 .*before the call/);
    expect(await at(LINK.replace('input.paid,', "'1',"))).toMatch(/R-x-001\.link\.ts:8 .*not assignable/);
    expect(await at(`// @ts-nocheck\n${LINK}`)).toMatch(/@ts-nocheck/);
  });

  it.each([
    ['the reference', "import { reference } from './R-x-001.reference.js';", 'reference', { '.lemmata/conformance/R-x-001.reference.ts': 'export function reference(input: any): any { return input; }' }],
    ['a helper beside the link', "import { h } from './h.js';", 'h', { '.lemmata/conformance/h.ts': 'export const h = (x: any): any => x;' }],
    ['evidence', "import { h } from '../../tests/lemmata/a.js';", 'h', { 'tests/lemmata/a.ts': 'export const h = (x: any): any => x;' }],
    ['test code', "import { h } from '../../src/a.test.js';", 'h', { 'src/a.test.ts': 'export const h = (x: any): any => x;' }],
    ['shipped code that asks the reference', "import { h } from '../../src/h.js';", 'h', { 'src/h.ts': "import { reference } from '../.lemmata/conformance/R-x-001.reference.js';\nexport const h = (x: any): any => reference(x);", '.lemmata/conformance/R-x-001.reference.ts': 'export function reference(input: any): any { return input; }' }],
  ])('refuses a link to %s', async (_name, top, name, files) => {
    const { dir, config } = await setup(`${top}\nexport function link(input: any): any { return ${name}(input); }\n`);
    for (const [f, text] of Object.entries(files as Record<string, string>)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), text);
    }
    const r = await loadLink(dir, 'R-x-001', 'locked', config, { types: false });
    expect(r && 'problems' in r ? r.link.join() : '').toMatch(/not code that ships/);
  });

  it('takes product code from a folder called fixtures', async () => {
    const { dir, config } = await setup("import { next } from '../../src/fixtures/next.js';\nexport function link(input: any): any { return { outcome: 'value', value: next(input.n) }; }\n");
    mkdirSync(path.join(dir, 'src/fixtures'), { recursive: true });
    writeFileSync(path.join(dir, 'src/fixtures/next.ts'), 'export const next = (n: number): number => n + 1;');
    expect(await loadLink(dir, 'R-x-001', 'locked', config, { types: false })).toHaveProperty('code');
  });

  it('leaves the type check out when told to', async () => {
    const { dir, config } = await setup(LINK.replace('input.paid,', "'1',"));
    expect(await loadLink(dir, 'R-x-001', 'locked', config, { types: false })).toHaveProperty('code');
  });
});
