import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTscOutput, typecheck } from '../../src/adapters/typecheck.js';
import { AdapterError } from '../../src/adapters/types.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const fixture = path.resolve(__dirname, '../fixtures/sample-app');

function fixtureCopy(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-tc-'));
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests']) {
    cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}

describe('typecheck', () => {
  it('no files -> [] without needing typescript or a tsconfig', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'lemmata-tc-empty-'));
    try {
      expect(await typecheck(empty, [])).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('clean evidence -> []', async () => {
    const dir = fixtureCopy();
    try {
      expect(await typecheck(dir, ['tests/lemmata/cap.test.ts'])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('uses the configured tsconfig', async () => {
    const dir = fixtureCopy();
    try {
      mkdirSync(path.join(dir, 'test'), { recursive: true });
      cpSync(path.join(dir, 'tsconfig.json'), path.join(dir, 'test/tsconfig.json'));
      rmSync(path.join(dir, 'tsconfig.json'));
      writeFileSync(path.join(dir, 'test/bad.test.ts'), "export {};\nconst n: number = 'x';\n");
      const errs = await typecheck(dir, ['test/bad.test.ts'], { tsconfig: 'test/tsconfig.json' });
      expect(errs).toHaveLength(1);
      expect(errs[0]!.file).toBe('test/bad.test.ts');
      await expect(typecheck(dir, ['test/bad.test.ts'])).rejects.toThrow(/no tsconfig.json/);
      await expect(typecheck(dir, ['test/bad.test.ts'], { tsconfig: 'test/missing.json' })).rejects.toThrow(/no test\/missing.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("a repo tsconfig with rootDir: src still typechecks evidence outside src (library layout)", async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({ extends: path.join(fixture, 'tsconfig.json').split(path.sep).join('/'), compilerOptions: { rootDir: 'src', outDir: 'dist' }, include: ['src'] }),
      );
      expect(await typecheck(dir, ['tests/lemmata/cap.test.ts'])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('evidence importing its own package by name through an exports map typechecks with outDir set (no TS2209)', async () => {
    // lemmata's own layout, on lemmata's own TypeScript (5.x reports TS2209 here when an outDir is inherited).
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-tc-self-'));
    try {
      mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      symlinkSync(path.resolve(__dirname, '../../node_modules/typescript'), path.join(dir, 'node_modules/typescript'), 'junction');
      writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', skipLibCheck: true, types: [], rootDir: 'src', outDir: 'dist' },
          include: ['src'],
        }),
      );
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'self-pkg', version: '0.0.0', private: true, type: 'module', exports: { './w': './dist/w.js' } }),
      );
      mkdirSync(path.join(dir, 'src'), { recursive: true });
      mkdirSync(path.join(dir, 'tests/lemmata'), { recursive: true });
      writeFileSync(path.join(dir, 'src/w.ts'), 'export const w = (n: number): number => n;\n');
      mkdirSync(path.join(dir, 'dist'), { recursive: true });
      writeFileSync(path.join(dir, 'dist/w.d.ts'), 'export declare const w: (n: number) => number;\n');
      writeFileSync(path.join(dir, 'dist/w.js'), 'export const w = (n) => n;\n');
      writeFileSync(path.join(dir, 'tests/lemmata/self.test.ts'), "import { w } from 'self-pkg/w';\nexport const v: number = w(1);\n");
      expect(await typecheck(dir, ['tests/lemmata/self.test.ts'])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('evidence reaching a .ts source outside the repo root (monorepo sibling) still typechecks', async () => {
    const dir = fixtureCopy();
    const shared = `${dir}-shared`;
    try {
      mkdirSync(shared, { recursive: true });
      writeFileSync(path.join(shared, 'index.ts'), 'export const shared = 1;\n');
      const rel = `../../${path.basename(shared)}/index.js`;
      writeFileSync(path.join(dir, 'tests/sibling.test.ts'), `import { shared } from '${rel}';\nexport const n: number = shared;\n`);
      expect(await typecheck(dir, ['tests/sibling.test.ts'])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(shared, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the configured tsconfig's ambient .d.ts files (worker-configuration.d.ts)", async () => {
    const dir = fixtureCopy();
    try {
      mkdirSync(path.join(dir, 'test'), { recursive: true });
      writeFileSync(
        path.join(dir, 'test/tsconfig.json'),
        JSON.stringify({ extends: '../tsconfig.json', include: ['./**/*.ts', '../worker-configuration.d.ts', '../tests/**/*.ts'] }),
      );
      writeFileSync(path.join(dir, 'worker-configuration.d.ts'), 'interface ProvidedEnv { DB: string }\ndeclare const env: ProvidedEnv;\n');
      writeFileSync(path.join(dir, 'test/env.d.ts'), 'declare const SELF_URL: string;\n');
      writeFileSync(path.join(dir, 'tests/lemmata/amb.test.ts'), 'export const x: string = env.DB + SELF_URL;\n');
      expect(await typecheck(dir, ['tests/lemmata/amb.test.ts'], { tsconfig: 'test/tsconfig.json' })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the root tsconfig's ambient .d.ts files", async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(path.join(dir, 'src/env.d.ts'), 'declare const BUILD_ID: string;\n');
      writeFileSync(path.join(dir, 'tests/lemmata/amb.test.ts'), 'export const x: string = BUILD_ID;\n');
      expect(await typecheck(dir, ['tests/lemmata/amb.test.ts'])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('reports a type error with repo-relative file and line', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(path.join(dir, 'tests/lemmata/bad.test.ts'), "export {};\nconst n: number = 'x';\n");
      const errs = await typecheck(dir, ['tests/lemmata/bad.test.ts']);
      expect(errs).toHaveLength(1);
      expect(errs[0]!.file).toBe('tests/lemmata/bad.test.ts');
      expect(errs[0]!.line).toBe(2);
      expect(errs[0]!.message).toMatch(/not assignable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('missing typescript -> AdapterError', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-tc-nots-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
      const p = typecheck(dir, ['a.test.ts']);
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/pnpm add -D typescript/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('missing tsconfig.json -> AdapterError', async () => {
    const dir = fixtureCopy();
    try {
      rmSync(path.join(dir, 'tsconfig.json'));
      const p = typecheck(dir, ['tests/lemmata/cap.test.ts']);
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/no tsconfig\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('overlayRoot resolves relative imports to files that only exist in the overlay', async () => {
    const dir = fixtureCopy();
    const overlay = mkdtempSync(path.join(tmpdir(), 'lemmata-tc-overlay-'));
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/ov.test.ts'),
        "import { f } from '../../src/missing';\nexport const x: number = f();\n",
      );
      const without = await typecheck(dir, ['tests/lemmata/ov.test.ts']);
      expect(without.length).toBeGreaterThan(0);
      mkdirSync(path.join(overlay, 'src'), { recursive: true });
      writeFileSync(path.join(overlay, 'src/missing.ts'), 'export declare const f: () => number;\n');
      expect(await typecheck(dir, ['tests/lemmata/ov.test.ts'], { overlayRoot: overlay })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(overlay, { recursive: true, force: true });
    }
  }, 120_000);

  it('@types/node from the target repo is visible (process.env typechecks)', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(path.join(dir, 'tests/lemmata/env.test.ts'), 'export const e: string | undefined = process.env.HOME;\n');
      expect(await typecheck(dir, ['tests/lemmata/env.test.ts'])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('tsc crash (non-zero exit, no parsable errors) -> AdapterError', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-tc-fake-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
      mkdirSync(path.join(dir, 'node_modules/typescript/bin'), { recursive: true });
      writeFileSync(path.join(dir, 'node_modules/typescript/package.json'), '{"name":"typescript","version":"0.0.0"}');
      writeFileSync(path.join(dir, 'node_modules/typescript/bin/tsc'), "console.error('Error: kaboom stack'); process.exit(3);\n");
      await expect(typecheck(dir, ['a.test.ts'])).rejects.toThrow(/kaboom/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseTscOutput', () => {
  it('parses file errors', () => {
    expect(parseTscOutput('/r', "a.ts(3,5): error TS2322: bad\n", 2)).toEqual([{ file: 'a.ts', line: 3, message: 'bad' }]);
  });
  it('a global error alongside a file error -> AdapterError', () => {
    const out = "a.ts(3,5): error TS2322: bad\nerror TS2688: Cannot find type definition file for 'node'.\n";
    expect(() => parseTscOutput('/r', out, 2)).toThrow(AdapterError);
    expect(() => parseTscOutput('/r', out, 2)).toThrow(/TS2688/);
  });
  it('non-zero exit with nothing parsed -> AdapterError', () => {
    expect(() => parseTscOutput('/r', '', 1)).toThrow(AdapterError);
  });
});
