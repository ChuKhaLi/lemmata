import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { readTestTarget, testTargetFiles, watchedFiles } from '../../src/adapters/angularWorkspace.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-ng-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const unitTest = (extra: object = {}) => ({
  builder: '@angular/build:unit-test',
  options: { tsConfig: 'tsconfig.spec.json', setupFiles: ['src/test-setup.ts'], ...extra },
});
const write = (ws: object) => writeFile(join(root, 'angular.json'), JSON.stringify(ws));
const NULL_BUILD = { fileReplacements: null, define: null, polyfills: null, tsConfig: null, conditions: null, externalDependencies: null, loader: null, preserveSymlinks: null };

describe('readTestTarget', () => {
  it('finds the only project without a project name', async () => {
    await write({ projects: { app: { architect: { test: unitTest() } } } });
    expect(readTestTarget(root, null, 'test')).toEqual({
      project: 'app',
      setupFiles: ['src/test-setup.ts'],
      tsConfig: 'tsconfig.spec.json',
      builder: '@angular/build:unit-test',
      options: { tsConfig: 'tsconfig.spec.json', setupFiles: ['src/test-setup.ts'] },
      build: NULL_BUILD,
    });
  });

  it('normalizes paths to repo-relative posix', async () => {
    const BS = String.fromCharCode(92);
    await write({ projects: { app: { architect: { test: unitTest({ setupFiles: ['./src' + BS + 'test-setup.ts'], tsConfig: './tsconfig.spec.json' }) } } } });
    const t = readTestTarget(root, 'app', 'test');
    expect(t.setupFiles).toEqual(['src/test-setup.ts']);
    expect(t.tsConfig).toBe('tsconfig.spec.json');
  });

  it('two projects without defaultProject and no name: error lists both', async () => {
    await write({ projects: { alpha: { architect: { test: unitTest() } }, beta: { architect: { test: unitTest() } } } });
    expect(() => readTestTarget(root, null, 'test')).toThrow(/alpha.*beta/);
  });

  it('uses defaultProject when set', async () => {
    await write({ defaultProject: 'beta', projects: { alpha: { architect: { test: unitTest() } }, beta: { architect: { test: unitTest() } } } });
    expect(readTestTarget(root, null, 'test').project).toBe('beta');
  });

  it('missing target: error names it', async () => {
    await write({ projects: { app: { architect: {} } } });
    expect(() => readTestTarget(root, null, 'test')).toThrow(/"test"/);
  });

  it('wrong builder: error names the builder', async () => {
    await write({ projects: { app: { architect: { test: { builder: '@angular-devkit/build-angular:karma', options: {} } } } } });
    expect(() => readTestTarget(root, null, 'test')).toThrow(/@angular-devkit\/build-angular:karma/);
  });

  it('unknown project name: error names it', async () => {
    await write({ projects: { app: { architect: { test: unitTest() } } } });
    expect(() => readTestTarget(root, 'nope', 'test')).toThrow(/nope/);
  });

  describe('build target settings (as @angular/build unit-test/options.js resolves them)', () => {
    const build = {
      builder: '@angular/build:application',
      options: { tsConfig: 'tsconfig.app.json', polyfills: ['zone.js'], define: { A: '1' } },
      configurations: {
        production: { fileReplacements: [{ replace: 'src/env.ts', with: 'src/env.prod.ts' }] },
        development: { define: { A: '2' } },
        staging: { polyfills: ['src/staging-polyfill.ts'] },
      },
      defaultConfiguration: 'production',
    };

    it('no buildTarget: the build target with the development configuration, not its defaultConfiguration', async () => {
      await write({ projects: { app: { architect: { build, test: unitTest() } } } });
      expect(readTestTarget(root, null, 'test').build).toEqual({
        ...NULL_BUILD,
        define: { A: '2' },
        polyfills: ['zone.js'],
        tsConfig: 'tsconfig.app.json',
      });
    });

    it('buildTarget without a configuration uses that target\'s defaultConfiguration', async () => {
      await write({ projects: { app: { architect: { build, test: unitTest({ buildTarget: 'app:build' }) } } } });
      expect(readTestTarget(root, null, 'test').build.fileReplacements).toEqual([{ replace: 'src/env.ts', with: 'src/env.prod.ts' }]);
    });

    it('buildTarget a,b applies a then b; empty project/target parts mean the current project and build', async () => {
      await write({ projects: { app: { architect: { build, test: unitTest({ buildTarget: '::development,staging' }) } } } });
      expect(readTestTarget(root, null, 'test').build).toEqual({
        ...NULL_BUILD,
        define: { A: '2' },
        polyfills: ['src/staging-polyfill.ts'],
        tsConfig: 'tsconfig.app.json',
      });
    });

    it('buildTarget naming another project and target', async () => {
      const other = { builder: '@angular/build:application', options: { define: { B: '1' } } };
      await write({ projects: { app: { architect: { test: unitTest({ buildTarget: 'lib:compile:' }) } }, lib: { architect: { compile: other } } } });
      expect(readTestTarget(root, 'app', 'test').build.define).toEqual({ B: '1' });
    });

    it('a missing build target leaves every setting null', async () => {
      await write({ projects: { app: { architect: { test: unitTest() } } } });
      expect(readTestTarget(root, null, 'test').build).toEqual(NULL_BUILD);
    });

    it('options are the full test options with the test target\'s defaultConfiguration applied', async () => {
      const test = { ...unitTest({ providersFile: 'src/providers.ts' }), configurations: { ci: { setupFiles: ['src/ci-setup.ts'] } }, defaultConfiguration: 'ci' };
      await write({ projects: { app: { architect: { test } } } });
      const t = readTestTarget(root, null, 'test');
      expect(t.options).toEqual({ tsConfig: 'tsconfig.spec.json', setupFiles: ['src/ci-setup.ts'], providersFile: 'src/providers.ts' });
      expect(t.setupFiles).toEqual(['src/ci-setup.ts']);
    });

    it('testTargetFiles: runnerConfig path, providersFile and every fileReplacements replace/with, posix', async () => {
      const BS = String.fromCharCode(92);
      await write({
        projects: {
          app: {
            architect: {
              build,
              test: unitTest({ buildTarget: 'app:build:production', runnerConfig: './vitest-base.config.ts', providersFile: 'src' + BS + 'providers.ts' }),
            },
          },
        },
      });
      expect(testTargetFiles(readTestTarget(root, null, 'test'))).toEqual(['vitest-base.config.ts', 'src/providers.ts', 'src/env.ts', 'src/env.prod.ts']);
    });

    it('testTargetFiles ignores runnerConfig true/false', async () => {
      await write({ projects: { app: { architect: { test: unitTest({ runnerConfig: true }) } } } });
      expect(testTargetFiles(readTestTarget(root, null, 'test'))).toEqual([]);
    });
  });

  describe('follow-up round', () => {
    const appBuild = (options: object = {}, configurations: object = {}, defaultConfiguration = 'production') => ({
      builder: '@angular/build:application',
      options: { tsConfig: 'tsconfig.app.json', ...options },
      configurations: { production: {}, development: {}, ...configurations },
      defaultConfiguration,
    });

    it('R5: records conditions, externalDependencies, loader and preserveSymlinks; not assets or budgets', async () => {
      const build = appBuild({ conditions: ['dev'], externalDependencies: ['x'], loader: { '.txt': 'text' }, preserveSymlinks: true, assets: ['public'] });
      await write({ projects: { app: { architect: { build, test: unitTest() } } } });
      expect(readTestTarget(root, null, 'test').build).toEqual({
        ...NULL_BUILD,
        tsConfig: 'tsconfig.app.json',
        conditions: ['dev'],
        externalDependencies: ['x'],
        loader: { '.txt': 'text' },
        preserveSymlinks: true,
      });
    });

    it('R7: an empty configuration part falls back to the target defaultConfiguration', async () => {
      const build = appBuild({}, { production: { define: { P: '1' } } });
      await write({ projects: { app: { architect: { build, test: unitTest({ buildTarget: 'app:build:' }) } } } });
      expect(readTestTarget(root, null, 'test').build.define).toEqual({ P: '1' });
    });

    it('R4: no test tsConfig -> <projectRoot>/tsconfig.spec.json when it exists', async () => {
      await mkdir(join(root, 'projects/app'), { recursive: true });
      await writeFile(join(root, 'projects/app/tsconfig.spec.json'), '{}');
      const test = { builder: '@angular/build:unit-test', options: {} };
      await write({ projects: { app: { root: 'projects/app', architect: { build: appBuild(), test } } } });
      expect(readTestTarget(root, null, 'test').tsConfig).toBe('projects/app/tsconfig.spec.json');
    });

    it('R4: no test tsConfig and no tsconfig.spec.json -> the build target tsConfig', async () => {
      const test = { builder: '@angular/build:unit-test', options: {} };
      await write({ projects: { app: { root: '', architect: { build: appBuild(), test } } } });
      expect(readTestTarget(root, null, 'test').tsConfig).toBe('tsconfig.app.json');
    });

    it('R4: a test tsConfig wins over tsconfig.spec.json', async () => {
      await writeFile(join(root, 'tsconfig.spec.json'), '{}');
      await write({ projects: { app: { architect: { build: appBuild(), test: unitTest({ tsConfig: 'tsconfig.unit.json' }) } } } });
      expect(readTestTarget(root, null, 'test').tsConfig).toBe('tsconfig.unit.json');
    });

    it('R3: watchedFiles has setup files, the effective tsconfig, target files and polyfill repo files only', async () => {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/polyfills.ts'), '');
      const build = appBuild({}, { development: { polyfills: ['zone.js', './src/polyfills.ts', 'src/missing.ts', '../outside.ts'] } });
      await write({ projects: { app: { architect: { build, test: unitTest({ providersFile: 'src/providers.ts' }) } } } });
      expect(watchedFiles(root, readTestTarget(root, null, 'test'))).toEqual(['src/test-setup.ts', 'tsconfig.spec.json', 'src/providers.ts', 'src/polyfills.ts']);
    });

    it('R3: a string polyfills entry that is a repo file is watched', async () => {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/polyfills.ts'), '');
      await write({ projects: { app: { architect: { build: appBuild({ polyfills: 'src/polyfills.ts' }), test: unitTest() } } } });
      expect(watchedFiles(root, readTestTarget(root, null, 'test'))).toContain('src/polyfills.ts');
    });
  });
});
