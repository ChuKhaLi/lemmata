import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ContractSchema, loadContract, saveContract, contractStubs, type Contract, moduleUnderDir, isRepoRelativePosixPath, parseScopeEntry, withLockedScopes } from '../../src/evidence/contract.js';

const entry = (over: Record<string, unknown> = {}) => ({
  module: 'src/covers/pick.ts',
  export: 'pickCovers',
  signature: '(clips: string[]) => string[]',
  rules: ['R-cap-001'],
  origin: 'plan',
  ...over,
});
const contract = (entries: unknown[]) => ({ specId: 'cap', entries });

describe('contract', () => {
  it('round-trips save/load for locked and draft', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sp-contract-'));
    const c = ContractSchema.parse(contract([entry()]));
    expect(await loadContract(root, 'cap', 'locked')).toBeNull();
    const p = await saveContract(root, c, 'locked');
    expect(p).toBe(join(root, '.lemmata', 'contracts', 'cap.contract.yaml'));
    expect(await loadContract(root, 'cap', 'locked')).toEqual(c);
    const d = await saveContract(root, c, 'draft');
    expect(d).toBe(join(root, '.lemmata', 'drafts', 'cap.contract.yaml'));
    expect(await loadContract(root, 'cap', 'draft')).toEqual(c);
  });

  it('rejects duplicate (module, export)', () => {
    expect(ContractSchema.safeParse(contract([entry(), entry()])).success).toBe(false);
    expect(ContractSchema.safeParse(contract([entry(), entry({ export: 'other' })])).success).toBe(true);
  });

  it.each(['../x.ts', 'src/../x.ts', '/abs/x.ts', 'C:/x.ts', `src${String.fromCharCode(92)}x.ts`, 'src/x.js'])('rejects module %s', (m) => {
    expect(ContractSchema.safeParse(contract([entry({ module: m })])).success).toBe(false);
  });

  it.each(['.lemmata/x.ts', '.lemmata/drafts/evidence/demo/helpers/h.ts', '.Lemmata/x.ts'])('rejects module under .lemmata: %s', (m) => {
    expect(ContractSchema.safeParse(contract([entry({ module: m })])).success).toBe(false);
  });

  it('moduleUnderDir matches the dir and its descendants, case-insensitively', () => {
    expect(moduleUnderDir('tests/lemmata/demo/helpers/h.ts', 'tests/lemmata')).toBe(true);
    expect(moduleUnderDir('Tests/Lemmata/x.ts', './tests/lemmata/')).toBe(true);
    expect(moduleUnderDir('tests/lemmatas/x.ts', 'tests/lemmata')).toBe(false);
    expect(moduleUnderDir('src/x.ts', 'tests/lemmata')).toBe(false);
  });

  it.each(['tests./lemmata/x.ts', 'tests /lemmata/x.ts', 'src/x.ts.', 'src/a:b.ts', 'src/PROGRA~1/x.ts'])(
    'rejects Windows-aliasing path %s',
    (p) => {
      expect(isRepoRelativePosixPath(p)).toBe(false);
    },
  );

  it.each(['con.ts', 'CON', 'src/nul.ts', 'aux/x.ts', 'src/Com1.d.ts', 'lpt9.txt'])('rejects device name %s', (p) => {
    expect(isRepoRelativePosixPath(p)).toBe(false);
  });

  it.each(['src/console.ts', 'src/com10.ts', 'src/a.b.ts', 'tests/lemmata/demo/helpers/h.ts', 'src/tilde~x.ts'])('accepts %s', (p) => {
    expect(isRepoRelativePosixPath(p)).toBe(true);
  });

  it('rejects bad export, rule id, origin and specId', () => {
    expect(ContractSchema.safeParse(contract([entry({ export: '1a' })])).success).toBe(false);
    expect(ContractSchema.safeParse(contract([entry({ rules: ['nope'] })])).success).toBe(false);
    expect(ContractSchema.safeParse(contract([entry({ origin: 'x' })])).success).toBe(false);
    expect(ContractSchema.safeParse({ specId: 'Bad Id', entries: [] }).success).toBe(false);
  });
});

describe('contractStubs', () => {
  it('stubs only missing modules', () => {
    const root = resolve('test/fixtures/sample-app');
    const c: Contract = ContractSchema.parse(
      contract([
        entry(),
        entry({ module: 'src/cap.ts', export: 'pickCovers' }),
        entry({ export: 'Thing', signature: 'interface Thing { a: number }' }),
        entry({ export: 'K', signature: 'class K { x: number }' }),
        entry({ export: 'T', signature: 'type T = string' }),
      ]),
    );
    const stubs = contractStubs(root, c);
    expect([...stubs.keys()]).toEqual(['src/covers/pick.ts']);
    const text = stubs.get('src/covers/pick.ts')!;
    expect(text).toContain('export declare const pickCovers: (clips: string[]) => string[];');
    expect(text).toContain('export declare interface Thing { a: number }');
    expect(text).toContain('export declare class K { x: number }');
    expect(text).toContain('export declare type T = string');
  });

  it('writes nothing to disk and treats existing files as present', () => {
    const root = mkdtempSync(join(tmpdir(), 'sp-stub-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;');
    const c = ContractSchema.parse(contract([entry({ module: 'src/a.ts', export: 'a' })]));
    expect(contractStubs(root, c).size).toBe(0);
  });
});

describe('signature validation', () => {
  const ok = (over: Record<string, unknown>) => ContractSchema.safeParse(contract([entry(over)]));
  it('rejects statement injection and name mismatch', () => {
    expect(ok({ signature: 'string; export declare const evil: any' }).success).toBe(false);
    expect(ok({ signature: 'string;\nexport declare const evil: any' }).success).toBe(false);
    expect(ok({ export: 'A', signature: 'interface B {}' }).success).toBe(false);
    expect(ok({ export: 'A', signature: 'class B {}' }).success).toBe(false);
  });
  it('names module#export in the error', () => {
    const r = ok({ signature: 'string; export declare const evil: any' });
    expect(JSON.stringify(r.success ? '' : r.error.issues)).toContain('src/covers/pick.ts#pickCovers');
  });
  it.each([
    '(a: string => void',
    '{ a: number',
    'Array<string',
  ])('rejects a signature with a syntax error: %s', (signature) => {
    const r = ok({ signature });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.success ? '' : r.error.issues)).toContain('invalid signature');
  });
  it.each([
    ['f', 'function f(): void'],
    ['E', 'enum E { A }'],
    ['E', 'const enum E { A }'],
    ['C', 'abstract class C {}'],
  ])('accepts declaration form %s: %s', (name, signature) => {
    expect(ok({ export: name, signature }).success).toBe(true);
  });
  it.each([
    ['X', 'const X: number', 'export declare const X: number;'],
    ['X', 'const X = 900000', 'export declare const X = 900000;'],
    ['X', 'let X: string;', 'export declare let X: string;'],
    ['f', 'const f: (id: string) => string', 'export declare const f: (id: string) => string;'],
    ['ADMIN', 'const ADMIN: { authorization: string }', 'export declare const ADMIN: { authorization: string };'],
    ['X', 'export const X: number', 'export declare const X: number;'],
    ['f', 'export function f(id: string): string', 'export declare function f(id: string): string'],
    ['f', 'declare function f(): void', 'export declare function f(): void'],
    ['f', 'export declare function f(): void', 'export declare function f(): void'],
  ])('accepts variable and export/declare-prefixed form %s: %s', (name, signature, stub) => {
    expect(ok({ export: name, signature }).success).toBe(true);
    const c = ContractSchema.parse(contract([entry({ export: name, signature })]));
    expect(contractStubs('/nonexistent-root', c).get('src/covers/pick.ts')).toContain(stub);
  });
  it('a variable form still rejects a second declaration and a name mismatch', () => {
    expect(ok({ export: 'X', signature: 'const X: number, Y: number' }).success).toBe(false);
    expect(ok({ export: 'X', signature: 'const X: number; export declare const evil: any' }).success).toBe(false);
    expect(ok({ export: 'X', signature: 'const Y: number' }).success).toBe(false);
  });
  it('emits function declarations as export declare', () => {
    const c = ContractSchema.parse(contract([entry({ export: 'f', signature: 'function f(): void' })]));
    expect(contractStubs('/nonexistent-root', c).get('src/covers/pick.ts')).toContain('export declare function f(): void');
  });
  it('loadContract rejects a file whose specId differs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sp-contract-'));
    await saveContract(root, ContractSchema.parse(contract([entry()])), 'locked');
    renameSync(join(root, '.lemmata/contracts/cap.contract.yaml'), join(root, '.lemmata/contracts/other.contract.yaml'));
    await expect(loadContract(root, 'other', 'locked')).rejects.toThrow(/other.*cap|cap.*other/);
  });
  it('rule id message keeps the backslash-d', () => {
    const r = ContractSchema.safeParse(contract([entry({ rules: ['x'] })]));
    expect(JSON.stringify(r.success ? '' : r.error.issues)).toContain('d{3}');
    expect(JSON.stringify(r.success ? '' : r.error.issues)).toContain(String.fromCharCode(92, 92) + 'd{3}');
  });
});

describe('contract scopes', () => {
  const RID = 'R-post-effects-047';
  const withScope = (s: unknown) => ({ specId: 'post-effects', entries: [], scopes: s });
  const BS = String.fromCharCode(92);
  it('accepts scopes keyed by rule id', () => {
    const c = withScope({ [RID]: ['src/render/postfx.ts#applyGrain', 'src/render/postfx.ts#PostFx.renderFrame'] });
    expect(ContractSchema.safeParse(c).success).toBe(true);
  });
  it('rejects an empty scope list', () => {
    expect(ContractSchema.safeParse(withScope({ [RID]: [] })).success).toBe(false);
  });
  it('rejects duplicate entries', () => {
    expect(ContractSchema.safeParse(withScope({ [RID]: ['src/x.ts#f', 'src/x.ts#f'] })).success).toBe(false);
  });
  it('rejects a key that is not a rule id', () => {
    expect(ContractSchema.safeParse(withScope({ 'post-effects': ['src/x.ts#f'] })).success).toBe(false);
  });
  it("leaves whether a key is the spec's own rule to verify (ids need not carry the spec prefix)", () => {
    expect(ContractSchema.safeParse(withScope({ 'R-carried-over-007': ['src/x.ts#f'] })).success).toBe(true);
  });
  it('rejects an entry without #', () => {
    expect(ContractSchema.safeParse(withScope({ [RID]: ['src/x.ts'] })).success).toBe(false);
  });
  it('rejects an absolute or backslash file', () => {
    expect(ContractSchema.safeParse(withScope({ [RID]: ['C:/x.ts#f'] })).success).toBe(false);
    expect(ContractSchema.safeParse(withScope({ [RID]: [`src${BS}x.ts#f`] })).success).toBe(false);
  });
  it('rejects an empty name', () => {
    expect(ContractSchema.safeParse(withScope({ [RID]: ['src/x.ts#'] })).success).toBe(false);
  });
  it('parseScopeEntry splits at the first #', () => {
    expect(parseScopeEntry('a/b.ts#C.m')).toEqual({ file: 'a/b.ts', name: 'C.m' });
    expect(parseScopeEntry('src/a.ts#C.#p')).toEqual({ file: 'src/a.ts', name: 'C.#p' });
    expect(parseScopeEntry('nohash')).toBeNull();
  });
  it('saveContract round-trips scopes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sp-scope-'));
    const c = { specId: 'post-effects', entries: [], scopes: { [RID]: ['src/x.ts#f'] } } as Contract;
    await saveContract(root, c, 'locked');
    expect(await loadContract(root, 'post-effects', 'locked')).toEqual(c);
  });
  it("withLockedScopes copies a locked rule's scope the draft lacks, keeps the draft's own", () => {
    const draft = { specId: 's', entries: [], scopes: { 'R-s-001': ['a.ts#own'] } } as Contract;
    const locked = { specId: 's', entries: [], scopes: { 'R-s-001': ['a.ts#old'], 'R-s-002': ['b.ts#g'] } } as Contract;
    expect(withLockedScopes(draft, locked).scopes).toEqual({ 'R-s-001': ['a.ts#own'], 'R-s-002': ['b.ts#g'] });
    const bare = { specId: 's', entries: [] } as Contract;
    expect(withLockedScopes(draft, bare)).toBe(draft);
    expect(withLockedScopes(draft, null)).toBe(draft);
  });
});
