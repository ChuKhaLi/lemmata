import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exportedDeclarations, importedModules } from '../../src/evidence/declarations.js';

const repo = (files: Record<string, string>, tsconfig?: string) => {
  const root = mkdtempSync(join(tmpdir(), 'sp-decl-'));
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), t);
  }
  if (tsconfig !== undefined) writeFileSync(join(root, 'tsconfig.json'), tsconfig);
  return root;
};

describe('exportedDeclarations', () => {
  it('emits body-free .d.ts for existing files and omits missing ones', () => {
    const root = resolve('test/fixtures/sample-app');
    const { declarations: out, failures } = exportedDeclarations(root, ['src/cap.ts', 'src/nope.ts']);
    expect(failures).toEqual([]);
    expect([...out.keys()]).toEqual(['src/cap.ts']);
    const text = out.get('src/cap.ts')!;
    expect(text).toContain('export declare function pickCovers(clips: string[]): string[];');
    expect(text).not.toContain('slice');
  });

  it('a .d.ts input (e.g. a test env typing) is sent as is, with the same string redaction and comment rules', () => {
    const root = repo({
      'test/env.d.ts': [
        '// harness note about the code',
        'declare namespace Cloudflare {',
        '  /** Test bindings. */',
        '  interface Env {',
        '    DB: D1Database;',
        '    /** every migration */',
        '    TEST_MIGRATIONS: unknown[];',
        '  }',
        '}',
        'declare const API_KEY = "sk-secret";',
        '/** what f does */',
        'declare function f(): void;',
        '',
      ].join('\n'),
      'test/bad.d.ts': 'declare const = ;',
    });
    const { declarations, failures } = exportedDeclarations(root, ['test/env.d.ts', 'test/bad.d.ts']);
    const text = declarations.get('test/env.d.ts')!;
    expect(text).toContain('TEST_MIGRATIONS: unknown[];');
    expect(text).toContain('/** every migration */');
    expect(text).toContain('/** Test bindings. */');
    expect(text).not.toContain('sk-secret');
    expect(text).toContain('declare const API_KEY: string;');
    expect(text).not.toContain('what f does');
    expect(text).not.toContain('harness note');
    expect(failures.map((f) => f.file)).toEqual(['test/bad.d.ts']);
  });

  it('works without a tsconfig and writes nothing to disk', () => {
    const root = repo({ 'src/a.ts': 'export const secret = 42;\nexport function f(x: number) { return x + 1; }\n' });
    const out = exportedDeclarations(root, ['src/a.ts']).declarations;
    expect(out.get('src/a.ts')).toContain('export declare function f(x: number): number;');
    expect(readdirSync(join(root, 'src'))).toEqual(['a.ts']);
  });

  it('reports syntax errors and non-ts sources as failures, keeping valid files', () => {
    const root = repo({
      'src/bad.ts': 'export const = ;',
      'src/x.js': 'export const x = 1;',
      'src/ok.ts': 'export const ok = 1;',
    });
    const { declarations, failures } = exportedDeclarations(root, ['src/bad.ts', 'src/x.js', 'src/ok.ts']);
    expect([...declarations.keys()]).toEqual(['src/ok.ts']);
    expect(failures.map((f) => f.file).sort()).toEqual(['src/bad.ts', 'src/x.js']);
    for (const f of failures) expect(f.reason.length).toBeGreaterThan(0);
  });

  it('rejects paths outside the repository without reading them', () => {
    const root = repo({ 'src/ok.ts': 'export const ok = 1;' });
    const abs = resolve(root, '..', 'outside.ts');
    const bs = 'src' + String.fromCharCode(92) + 'ok.ts';
    const { declarations, failures } = exportedDeclarations(root, ['../outside.ts', abs, bs]);
    expect(declarations.size).toBe(0);
    expect(failures).toHaveLength(3);
    for (const f of failures) expect(f.reason).toBe('outside the repository');
  });

  it('throws naming the tsconfig when it is invalid', () => {
    const root = repo({ 'src/ok.ts': 'export const ok = 1;' }, '{ "compilerOptions": { "strict": ');
    expect(() => exportedDeclarations(root, ['src/ok.ts'])).toThrow(/tsconfig\.json/);
  });

  it('keeps doc comments of types and their members, strips those of functions, methods and @example', () => {
    const root = repo({
      // Member comments sit on their own lines: TypeScript emits a comment written after a member on the same line as
      // that member's trailing comment, whatever the filter does.
      'src/t.ts': [
        '/** File header of a type module. */',
        '/** Rule id -> caller file -> runs. */',
        'export interface Run {',
        '  /** keyed by caller file */',
        '  properties: Map<string, number>;',
        '  /** does work */',
        '  run(): void;',
        '}',
        '/** A shape. */',
        'export type Shape = {',
        '  /** circle radius */',
        '  r: number;',
        '};',
        '/** Colors. */',
        'export enum Color {',
        '  /** red one */',
        '  Red = 1,',
        '}',
        '/** Example type.',
        ' * @example const s: Ex = 1 */',
        'export type Ex = number;',
      ].join('\n'),
      'src/f.ts': [
        '/** Header of a function module. */',
        '/** Returns in input order. */',
        'export function f(x: number): number { return x; }',
        'export class K {',
        '  /** behavior */',
        '  m(): number { return 1; }',
        '}',
      ].join('\n'),
    });
    const { declarations } = exportedDeclarations(root, ['src/t.ts', 'src/f.ts']);
    const t = declarations.get('src/t.ts')!;
    const f = declarations.get('src/f.ts')!;
    for (const kept of ['Rule id -> caller file -> runs.', 'keyed by caller file', 'A shape.', 'circle radius', 'Colors.', 'red one', 'File header of a type module.'])
      expect(t).toContain(kept);
    expect(t).not.toContain('does work');
    expect(t).not.toContain('@example');
    expect(t).not.toContain('Example type.');
    for (const gone of ['Header of a function module.', 'Returns in input order.', 'behavior']) expect(f).not.toContain(gone);
  });

  it('keeps the doc comment of an index signature (a "keyed by" convention)', () => {
    const root = repo({
      'src/r.ts': ['export interface Runs {', '  /** keyed by caller file */', '  [file: string]: number;', '}'].join('\n'),
    });
    expect(exportedDeclarations(root, ['src/r.ts']).declarations.get('src/r.ts')).toContain('keyed by caller file');
  });

  it('strips comments, keeps public literal constants, drops bodies', () => {
    const root = repo({
      'src/a.ts':
        '/**\n * @example\n * secretCall(123)\n */\nexport function f(): number { return 99887; }\nexport const limit = 36;\n',
    });
    const text = exportedDeclarations(root, ['src/a.ts']).declarations.get('src/a.ts')!;
    expect(text).not.toContain('secretCall');
    expect(text).not.toContain('99887');
    expect(text).toContain('limit = 36');
    expect(text).toContain('export declare function f(): number;');
  });

  it('never sends string constant values: they are declared as string', () => {
    const root = repo({
      'src/k.ts': 'export const API_KEY = "sk-live-do-not-send";\nexport const T = `tpl-do-not-send`;\nexport const LIMIT = 36;\n',
    });
    const text = exportedDeclarations(root, ['src/k.ts']).declarations.get('src/k.ts')!;
    expect(text).not.toContain('do-not-send');
    expect(text).toContain('export declare const API_KEY: string;');
    expect(text).toContain('export declare const T: string;');
    expect(text).toContain('export declare const LIMIT = 36;');
  });

  it('never sends string values held by as-const constants, literal annotations or class fields; types keep their literals', () => {
    const root = repo({
      'src/k.ts': [
        'export const S = "s-do-not-send" as const;',
        'export const CFG = { apiKey: "cfg-do-not-send", port: 8080 } as const;',
        'export const ARR = ["arr-do-not-send"] as const;',
        'export const LIT: "lit-do-not-send" = "lit-do-not-send";',
        'export class K { static readonly KEY = "static-do-not-send"; readonly inst = "inst-do-not-send"; }',
        'export type Shape = { kind: "circle" } | { kind: "square" };',
        'export interface Msg { type: "ping" }',
      ].join('\n'),
    });
    const text = exportedDeclarations(root, ['src/k.ts']).declarations.get('src/k.ts')!;
    expect(text).not.toContain('do-not-send');
    expect(text).toContain('readonly apiKey: string;');
    expect(text).toContain('readonly port: 8080;');
    expect(text).toContain('kind: "circle"');
    expect(text).toContain('type: "ping"');
  });

  it('keepStrings: the named files keep their string values; every other file, imported ones included, stays redacted', () => {
    const root = repo({
      'src/kit.ts': [
        "import { API_KEY } from './secrets.js';",
        "export const FACE_PROP_KIT = ['hat', 'glasses'] as const;",
        'export const LABEL = "kit-label";',
        'export const key = API_KEY;',
        'export const CFG = { key: API_KEY, mode: "cfg-mode" } as const;',
        'export class K { static readonly KEY = API_KEY; static readonly NAME = "k-name"; }',
        'export const CAST = "cast" as unknown as typeof API_KEY;',
      ].join('\n'),
      'src/secrets.ts': 'export const API_KEY = "sk-live-do-not-send";\n',
      'test/env.d.ts': 'declare const TOKEN = "dts-do-not-send";\n',
    });
    const { declarations } = exportedDeclarations(root, ['src/kit.ts', 'src/secrets.ts', 'test/env.d.ts'], undefined, {
      keepStrings: new Set(['src/kit.ts']),
    });
    const kit = declarations.get('src/kit.ts')!;
    expect(kit).toContain('readonly ["hat", "glasses"]');
    expect(kit).toContain('export declare const LABEL = "kit-label";');
    expect(kit).toContain('static readonly NAME = "k-name";');
    // A value taken from another file is that file's: an imported secret never comes back through a target.
    expect(kit).not.toContain('do-not-send');
    expect(kit).toContain('export declare const key: string;');
    expect(kit).toContain('static readonly KEY: string;');
    expect(kit).toContain('readonly mode: string;');
    expect(declarations.get('src/secrets.ts')).toContain('export declare const API_KEY: string;');
    expect(declarations.get('src/secrets.ts')).not.toContain('do-not-send');
    expect(declarations.get('test/env.d.ts')).not.toContain('do-not-send');
  });

  it('keepStrings: a declaration the emitter makes up (export default) never keeps an imported value', () => {
    const root = repo({
      'src/kit.ts': ["import { API_KEY } from './secrets.js';", 'export default [API_KEY] as const;'].join('\n'),
      'src/secrets.ts': 'export const API_KEY = "sk-live-do-not-send";\n',
    });
    const { declarations } = exportedDeclarations(root, ['src/kit.ts'], undefined, { keepStrings: new Set(['src/kit.ts']) });
    expect(declarations.get('src/kit.ts')).not.toContain('do-not-send');
  });

  it('keepStrings: a constant or property whose name looks like a secret stays redacted', () => {
    const root = repo({
      'src/kit.ts': [
        'export const API_KEY = "sk-own-do-not-send";',
        'export const dbPassword = "pw-do-not-send";',
        "export const CFG = { authToken: 'tok-do-not-send', mode: 'cfg-mode' } as const;",
        'export class C { static readonly clientSecret = "cs-do-not-send"; static readonly NAME = "c-name"; }',
        "export const KIT = ['hat'] as const;",
      ].join('\n'),
    });
    const text = exportedDeclarations(root, ['src/kit.ts'], undefined, { keepStrings: new Set(['src/kit.ts']) }).declarations.get('src/kit.ts')!;
    expect(text).not.toContain('do-not-send');
    expect(text).toContain('export declare const API_KEY: string;');
    expect(text).toContain('readonly mode: string;');
    expect(text).toContain('static readonly NAME = "c-name";');
    expect(text).toContain('readonly ["hat"]');
  });

  it('keepStrings on a .d.ts input keeps its string values', () => {
    const root = repo({ 'src/env.d.ts': 'declare const MODE = "kept-mode";\n' });
    const text = exportedDeclarations(root, ['src/env.d.ts'], undefined, { keepStrings: new Set(['src/env.d.ts']) }).declarations.get('src/env.d.ts')!;
    expect(text).toContain('"kept-mode"');
  });

  it('uses the given tsconfig', () => {
    // the repo root's tsconfig does not parse: only the package's own one is read
    const root = repo(
      {
        'shop/worker/src/a.ts': 'export function f(x: number) { return x + 1; }\n',
        'shop/worker/tsconfig.json': '{ "compilerOptions": { "strict": true } }',
      },
      '{ "compilerOptions": { "strict": ',
    );
    const { declarations, failures } = exportedDeclarations(root, ['shop/worker/src/a.ts'], 'shop/worker/tsconfig.json');
    expect(failures).toEqual([]);
    expect(declarations.get('shop/worker/src/a.ts')).toContain('export declare function f(x: number): number;');
    writeFileSync(join(root, 'shop/worker/tsconfig.json'), '{ "compilerOptions": { "strict": ');
    expect(() => exportedDeclarations(root, ['shop/worker/src/a.ts'], 'shop/worker/tsconfig.json')).toThrow(/shop[\\/]worker[\\/]tsconfig\.json/);
  });
});

describe('importedModules', () => {
  it('adds a sibling module that a file imports a type from, under its .ts path', () => {
    const root = repo({
      'src/run.ts': "import type { Config } from './config.js';\nexport function run(c: Config) { return c.n; }\n",
      'src/config.ts': 'export interface Config { n: number }\n',
    });
    expect(importedModules(root, ['src/run.ts'])).toEqual(['src/config.ts']);
  });

  it('follows export-from re-exports and tsconfig paths aliases', () => {
    const root = repo(
      {
        'src/index.ts': "export { a } from './a';\nexport type { Cfg } from '@app/cfg';\n",
        'src/a.ts': 'export const a = 1;\n',
        'src/cfg.ts': 'export type Cfg = { x: 1 };\n',
      },
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } }),
    );
    expect(importedModules(root, ['src/index.ts'])).toEqual(['src/a.ts', 'src/cfg.ts']);
  });

  it('goes one hop only and never returns an input file (cycles included)', () => {
    const root = repo({
      'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/b.ts': "import { c } from './c';\nimport { a } from './a';\nexport const b = c + a;\n",
      'src/c.ts': 'export const c = 1;\n',
    });
    expect(importedModules(root, ['src/a.ts'])).toEqual(['src/b.ts']);
    expect(importedModules(root, ['src/a.ts', 'src/b.ts'])).toEqual(['src/c.ts']);
  });

  it('skips a module whose real path leaves the repo through a junction (relative import and paths alias)', () => {
    const outside = mkdtempSync(join(tmpdir(), 'sp-outside-'));
    writeFileSync(join(outside, 'x.ts'), 'export interface Outside { leaked: true }\n');
    const root = repo(
      {
        'src/a.ts': "import type { Outside } from './ext/x.js';\nimport type { Outside as O2 } from '@ext/x';\nexport const a = 1;\n",
      },
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@ext/*': ['src/ext/*'] } } }),
    );
    symlinkSync(outside, join(root, 'src/ext'), 'junction');
    expect(importedModules(root, ['src/a.ts'])).toEqual([]);
  });

  it('skips node_modules, .d.ts, test files, skipDirs and missing inputs', () => {
    const root = repo({
      'src/a.ts': [
        "import 'dep';",
        "import type { G } from './g';",
        "import { h } from './a.test';",
        "import { e } from '../tests/lemmata/helpers/e';",
        'export const a = 1;',
      ].join('\n'),
      'node_modules/dep/index.ts': 'export const dep = 1;\n',
      'node_modules/dep/package.json': '{"name":"dep","main":"index.ts"}',
      'src/g.d.ts': 'export type G = 1;\n',
      'src/a.test.ts': 'export const h = 1;\n',
      'tests/lemmata/helpers/e.ts': 'export const e = 1;\n',
    });
    expect(importedModules(root, ['src/a.ts', 'src/missing.ts'], null, ['tests/lemmata'])).toEqual([]);
  });
});
