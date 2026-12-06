import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reachableImports, relatedSources } from '../../src/evidence/imports.js';

const root = path.resolve(__dirname, '../fixtures/l3-app');

describe('relatedSources', () => {
  it('finds transitive relative imports, excluding tests and evidence dir', async () => {
    expect(await relatedSources(root, ['tests/lemmata/money/R-money-001.test.ts'], 'tests/lemmata')).toEqual([
      'src/refund.ts',
    ]);
  });
});

describe('relatedSources traversal', () => {
  function project(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-imp-'));
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), c);
    }
    return dir;
  }
  const tsconfig = JSON.stringify({
    compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', baseUrl: '.', paths: { '@app/*': ['src/*'] } },
  });

  it('resolves paths aliases from the configured tsconfig', async () => {
    const dir = project({
      'test/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '@app/*': ['../src/*'] } },
      }),
      'test/a.test.ts': "import { x } from '@app/x';\n",
      'src/x.ts': 'export const x = 1;\n',
    });
    try {
      expect(await relatedSources(dir, ['test/a.test.ts'], 'test/lemmata', 'test/tsconfig.json')).toEqual(['src/x.ts']);
      expect(await relatedSources(dir, ['test/a.test.ts'], 'test/lemmata')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows sources reachable only through an evidence-dir helper', async () => {
    const dir = project({
      'tsconfig.json': tsconfig,
      'tests/lemmata/a.test.ts': "import { h } from './helpers/h';\n",
      'tests/lemmata/helpers/h.ts': "import { r } from '../../../src/refund';\nexport const h = r;\n",
      'src/refund.ts': 'export const r = 1;\n',
    });
    try {
      expect(await relatedSources(dir, ['tests/lemmata/a.test.ts'], 'tests/lemmata')).toEqual(['src/refund.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows tsconfig paths aliases but not node_modules', async () => {
    const dir = project({
      'tsconfig.json': tsconfig,
      'tests/lemmata/a.test.ts': "import { r } from '@app/refund';\nimport 'vitest';\n",
      'src/refund.ts': 'export const r = 1;\n',
      'node_modules/vitest/index.js': '',
    });
    try {
      expect(await relatedSources(dir, ['tests/lemmata/a.test.ts'], 'tests/lemmata')).toEqual(['src/refund.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const NL = String.fromCharCode(10);

describe('reachableImports', () => {
  function project(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-reach-'));
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), c);
    }
    return dir;
  }
  const tsconfig = JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler' } });

  it('reports modules outside the root, .d.ts with a JS sibling, and non-TS sources as unscannable', () => {
    const outer = project({
      'repo/tsconfig.json': tsconfig,
      'repo/tests/lemmata/a.test.ts':
        [
          "import { x } from '../../../outside/x';",
          "import { y } from '../../src/y';",
          "import { z } from '../../src/z.js';",
          "import { ok } from '../../src/ok';",
          "import type { t } from '../../src/types';",
        ].join(NL),
      'outside/x.ts': 'export const x = 1;',
      'repo/src/y.d.ts': 'export declare const y: number;',
      'repo/src/y.js': 'export const y = 1;',
      'repo/src/z.js': 'export const z = 1;',
      'repo/src/ok.ts': 'export const ok = 1;',
      'repo/src/types.d.ts': 'export type t = number;',
    });
    try {
      const root = path.join(outer, 'repo');
      const r = reachableImports(root, ['tests/lemmata/a.test.ts']);
      expect([...r.reached.get('tests/lemmata/a.test.ts')!]).toEqual(['src/ok.ts']);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!].sort()).toEqual(['../outside/x.ts', 'src/y.js', 'src/z.js']);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('scans a node_modules package that links back into the repo; a package linked outside stays external', () => {
    const outer = project({
      'repo/tsconfig.json': tsconfig,
      'repo/tests/lemmata/a.test.ts': ["import { w } from 'workspace-pkg';", "import { e } from 'outside-pkg';"].join(NL),
      'repo/packages/workspace-pkg/package.json': JSON.stringify({ name: 'workspace-pkg', types: './index.ts' }),
      'repo/packages/workspace-pkg/index.ts': "import { deep } from './deep';\nexport const w = deep;",
      'repo/packages/workspace-pkg/deep.ts': 'export const deep = 1;',
      'outside-pkg/package.json': JSON.stringify({ name: 'outside-pkg', types: './index.ts' }),
      'outside-pkg/index.ts': 'export const e = 1;',
    });
    try {
      const root = path.join(outer, 'repo');
      mkdirSync(path.join(root, 'node_modules'));
      symlinkSync(path.join(root, 'packages/workspace-pkg'), path.join(root, 'node_modules/workspace-pkg'), 'junction');
      symlinkSync(path.join(outer, 'outside-pkg'), path.join(root, 'node_modules/outside-pkg'), 'junction');
      const r = reachableImports(root, ['tests/lemmata/a.test.ts']);
      expect([...r.reached.get('tests/lemmata/a.test.ts')!].sort()).toEqual([
        'packages/workspace-pkg/deep.ts',
        'packages/workspace-pkg/index.ts',
      ]);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!]).toEqual([]);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('lemmata/witness, linked from outside the repo, is neither reached nor unscannable', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-reach-'));
    try {
      for (const f of ['package.json', 'tsconfig.json']) {
        cpSync(path.join(root, f), path.join(dir, f));
      }
      mkdirSync(path.join(dir, 'tests/lemmata'), { recursive: true });
      writeFileSync(
        path.join(dir, 'tests/lemmata/a.test.ts'),
        "import { witness } from 'lemmata/witness';\nimport { it } from 'vitest';\n",
      );
      symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
      const r = reachableImports(dir, ['tests/lemmata/a.test.ts']);
      expect([...r.reached.get('tests/lemmata/a.test.ts')!]).toEqual([]);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!]).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lemmata/witness resolving into the repo is neither reached nor unscannable', () => {
    const dir = project({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          baseUrl: '.',
          paths: { 'lemmata/witness': ['dist/runtime/witness.d.ts'] },
        },
      }),
      'dist/runtime/witness.d.ts': 'export declare const witness: unknown;\n',
      'dist/runtime/witness.js': 'export const witness = 1;\n',
      'tests/lemmata/a.test.ts': "import { witness } from 'lemmata/witness';\n",
    });
    try {
      const r = reachableImports(dir, ['tests/lemmata/a.test.ts']);
      expect([...r.reached.get('tests/lemmata/a.test.ts')!]).toEqual([]);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!]).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a suite whose runner does not pin lemmata/witness (angular) follows it like any import', () => {
    const dir = project({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', baseUrl: '.', paths: { 'lemmata/witness': ['src/fake-witness.ts'] } },
      }),
      'src/fake-witness.ts': 'export const witness = (id: string): void => void id;\n',
      'tests/lemmata/a.test.ts': "import { witness } from 'lemmata/witness';\n",
    });
    try {
      const pinned = reachableImports(dir, ['tests/lemmata/a.test.ts']);
      expect([...pinned.reached.get('tests/lemmata/a.test.ts')!]).toEqual([]);
      const unpinned = reachableImports(dir, ['tests/lemmata/a.test.ts'], null, { witnessPinned: false });
      expect([...unpinned.reached.get('tests/lemmata/a.test.ts')!]).toEqual(['src/fake-witness.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['lemmata/witness/x', 'lemmata/witness/*', 'dist/runtime/x'],
    ['Lemmata/Witness', 'Lemmata/Witness', 'dist/runtime/witness'],
  ])('%s is not the pinned specifier, so it is still resolved and scanned', (spec, key, target) => {
    const dir = project({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          baseUrl: '.',
          paths: { [key]: [key.endsWith('*') ? `${target}.d.ts`.replace('x.d.ts', '*.d.ts') : `${target}.d.ts`] },
        },
      }),
      [`${target}.d.ts`]: 'export declare const witness: unknown;\n',
      [`${target}.js`]: 'export const witness = 1;\n',
      'tests/lemmata/a.test.ts': `import { witness } from '${spec}';\n`,
    });
    try {
      const r = reachableImports(dir, ['tests/lemmata/a.test.ts']);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!]).toEqual([`${target}.js`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['ts', 'js'],
    ['ts', 'mjs'],
    ['ts', 'cjs'],
    ['mts', 'mjs'],
    ['tsx', 'js'],
    ['ts', 'jsx'],
  ])('a reached .%s with a same-name .%s sibling is unscannable (the runtime may load the JS)', (tsExt, jsExt) => {
    const dir = project({
      'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', jsx: 'preserve' } }),
      'tests/lemmata/a.test.ts': `import { x } from '../../src/x${tsExt === 'mts' ? '.mjs' : ''}';`,
      [`src/x.${tsExt}`]: 'export const x = 1;',
      [`src/x.${jsExt}`]: 'export const x = 2;',
    });
    try {
      const r = reachableImports(dir, ['tests/lemmata/a.test.ts']);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!]).toEqual([`src/x.${jsExt}`]);
      expect([...r.reached.get('tests/lemmata/a.test.ts')!]).toEqual([`src/x.${tsExt}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a same-stem TS sibling the runtime may load instead (.mts before .ts) is scanned too', () => {
    const dir = project({
      'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler' } }),
      'tests/lemmata/a.test.ts': "import { x } from '../../src/x';",
      'src/x.ts': 'export const x = 1;',
      'src/x.mts': "import { y } from './y';\nexport const x = y;",
      'src/y.ts': 'export const y = 2;',
    });
    try {
      const r = reachableImports(dir, ['tests/lemmata/a.test.ts']);
      expect([...r.reached.get('tests/lemmata/a.test.ts')!].sort()).toEqual(['src/x.mts', 'src/x.ts', 'src/y.ts']);
      expect([...r.unscannable.get('tests/lemmata/a.test.ts')!]).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reachableImports: asset imports', () => {
  const tsconfig = JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', jsx: 'preserve' } });
  const unscannable = (importLine: string, extra: Record<string, string> = {}): string[] => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-asset-'));
    const files: Record<string, string> = {
      'tsconfig.json': tsconfig,
      'tests/lemmata/a.test.ts': "import '../../src/Comp';\n",
      'src/Comp.tsx': importLine + '\nexport const C = 1;\n',
      ...extra,
    };
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), c);
    }
    try {
      return [...(reachableImports(dir, ['tests/lemmata/a.test.ts']).unscannable.get('tests/lemmata/a.test.ts') ?? [])];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it('css and svg imports are not opaque', () => {
    expect(
      unscannable("import './a.css';\nimport logo from './logo.svg';", { 'src/a.css': 'a{}', 'src/logo.svg': '<svg/>' }),
    ).toEqual([]);
  });
  it.each(['./a.scss', './f.woff2', './p.png', './t.txt'])('%s is not opaque', (spec) => {
    expect(unscannable(`import '${spec}';`, { [`src/${spec.slice(2)}`]: 'x' })).toEqual([]);
  });
  it('a .js import is still opaque', () => {
    expect(unscannable("import './x.js';", { 'src/x.js': 'export {}' })).toEqual(['src/x.js']);
  });
  it.each(['./x.unknownext', './m.wasm', './c.vue'])('%s is opaque', (spec) => {
    expect(unscannable(`import '${spec}';`, { [`src/${spec.slice(2)}`]: 'x' })).toEqual([`src/${spec.slice(2)}`]);
  });
});
