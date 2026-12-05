import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exportedDeclarations } from '../../src/evidence/declarations.js';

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
