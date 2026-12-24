import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { listSuites } from '../src/suites.js';
import { listCovered } from '../src/lock/lock.js';
import { DEFAULT_PERMISSIONS as PERMS } from '../src/adapters/permissions.js';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-cfg-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeCfg(text: string) {
  await mkdir(join(root, '.lemmata'), { recursive: true });
  await writeFile(join(root, '.lemmata', 'config.yaml'), text);
}

describe('loadConfig', () => {
  it('missing config → defaults', async () => {
    expect(await loadConfig(root)).toEqual({
      evidenceDir: 'tests/lemmata',
      protected: [
        '**/__snapshots__/**',
        'vitest.config.*',
        'vite.config.*',
        'vitest.workspace.*',
        'vitest.projects.*',
        'vitest.setup.*',
        '.env.test',
        'test/helpers/**',
        'test/fixtures/**',
      ],
      blockOn: ['money', 'security', 'data-loss'],
      costCeilingUsd: 5,
      model: 'claude-opus-5-5',
      effort: 'high',
      geminiModel: 'gemini-2.5-pro',
      llmBackend: 'auto',
      maxPropertySkipRatio: 0.5,
      mutationThreshold: 0.8,
      prices: {},
      init: { maxBytes: 300000, extraFiles: 10, sourceExtensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py'] },
      invert: { install: null, timeoutMs: 1800000, linkNodeModules: false },
      evidence: { trial: null, wiring: null, guides: [], allowBuiltins: [], permissions: PERMS },
      verify: { vitestConfig: null, tsconfig: null, prepare: null, witness: 'file', buildOutputs: [], mutationTimeoutMinutes: 15, mutationMinMutants: 10, mutationTotalMinutes: null, mutationConcurrency: null, mutationIgnore: [] },
      suites: {},
      proof: { effort: 1 },
    });
  });

  describe('main suite vitest config protection', () => {
    const GLOBS = ['vitest.config.*', 'vite.config.*', 'vitest.workspace.*', 'vitest.projects.*'];
    it('protects the root config globs when verify.vitestConfig is unset', async () => {
      await writeCfg('model: foo' + NL);
      const c = await loadConfig(root);
      for (const g of GLOBS) expect(c.protected).toContain(g);
      expect(new Set(c.protected).size).toBe(c.protected.length);
      await writeFile(join(root, 'vite.config.mts'), '');
      expect(await listCovered(root, c)).toContain('vite.config.mts');
    });
    it('does not add vitest.projects.* when verify.vitestConfig is set', async () => {
      await writeFile(join(root, 'custom.config.ts'), '');
      await writeCfg('protected: []' + NL + 'verify:' + NL + '  vitestConfig: custom.config.ts' + NL);
      const c = await loadConfig(root);
      expect(c.protected).toEqual(['.env.test', 'custom.config.ts']);
    });
    it('does not duplicate globs the user already protects', async () => {
      await writeCfg('protected:' + NL + '  - vitest.projects.*' + NL);
      const c = await loadConfig(root);
      expect(c.protected.filter((p) => p === 'vitest.projects.*')).toHaveLength(1);
    });
  });

  it('evidence trial defaults to null (not set) and wiring to null', async () => {
    expect((await loadConfig(root)).evidence).toEqual({ trial: null, wiring: null, guides: [], allowBuiltins: [], permissions: PERMS });
    await writeCfg('model: foo' + NL);
    expect((await loadConfig(root)).evidence).toEqual({ trial: null, wiring: null, guides: [], allowBuiltins: [], permissions: PERMS });
    await writeCfg('evidence:' + NL + '  trial: true' + NL);
    expect((await loadConfig(root)).evidence).toEqual({ trial: true, wiring: null, guides: [], allowBuiltins: [], permissions: PERMS });
  });

  it("evidence: { trial: false, wiring: ['apps/server/src/container.ts'] } is read", async () => {
    await writeCfg('evidence:' + NL + '  trial: false' + NL + '  wiring:' + NL + '    - apps/server/src/container.ts' + NL);
    expect((await loadConfig(root)).evidence).toEqual({ trial: false, wiring: ['apps/server/src/container.ts'], guides: [], allowBuiltins: [], permissions: PERMS });
    await writeCfg('evidence:' + NL + '  trial: false' + NL);
    expect((await loadConfig(root)).evidence).toEqual({ trial: false, wiring: null, guides: [], allowBuiltins: [], permissions: PERMS });
  });

  it("evidence.guides holds repo-relative guide files; '..' and absolute paths are rejected", async () => {
    await writeCfg('evidence:' + NL + '  guides:' + NL + '    - docs/testing.md' + NL + '    - .' + BS + 'docs' + BS + 'harness.md' + NL);
    expect((await loadConfig(root)).evidence.guides).toEqual(['docs/testing.md', 'docs/harness.md']);
    for (const bad of ['../x.md', '/abs/x.md']) {
      await writeCfg('evidence:' + NL + '  guides: [' + JSON.stringify(bad) + ']' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/evidence\.guides/);
    }
    await writeCfg('evidence:' + NL + '  bogus: 1' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/bogus/);
  });

  it('evidence.allowBuiltins strips node:, dedupes and sorts; an empty name is rejected', async () => {
    await writeCfg('evidence:' + NL + '  allowBuiltins: ["node:v8", "sqlite", "v8", "node:fs/promises"]' + NL);
    expect((await loadConfig(root)).evidence.allowBuiltins).toEqual(['fs/promises', 'sqlite', 'v8']);
    for (const bad of ['""', '"node:"', '"  "']) {
      await writeCfg('evidence:' + NL + '  allowBuiltins: [' + bad + ']' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/allowBuiltins/);
    }
    await writeCfg('evidence:' + NL + '  allowBuiltins: "v8"' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/allowBuiltins/);
  });

  it('evidence.permissions: defaults, partial keys merged, allowWrite normalized; bad paths and unknown keys rejected', async () => {
    expect((await loadConfig(root)).evidence.permissions).toEqual(PERMS);
    await writeCfg('evidence:' + NL + '  permissions:' + NL + '    allowChildProcess: true' + NL + '    allowWrite: ["./out/", ' + "'build" + BS + "cache'" + ', "out"]' + NL);
    expect((await loadConfig(root)).evidence.permissions).toEqual({ ...PERMS, allowWrite: ['build/cache', 'out'], allowChildProcess: true });
    for (const bad of ['"../x"', '"/abs"', '"C:/x"']) {
      await writeCfg('evidence:' + NL + '  permissions:' + NL + '    allowWrite: [' + bad + ']' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/evidence.permissions.allowWrite/);
    }
    await writeCfg('evidence:' + NL + '  permissions:' + NL + '    allowNetwork: true' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/allowNetwork/);
    await writeCfg('evidence:' + NL + '  permissions:' + NL + '    allowNet: true' + NL);
    expect((await loadConfig(root)).evidence.permissions).toEqual({ ...PERMS, allowNet: true });
    await writeCfg('evidence:' + NL + '  permissions:' + NL + '    allowAddons: "yes"' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/allowAddons/);
  });

  it.each(['../outside.ts', 'a/../../b.ts', '/abs/container.ts', 'C:/x/container.ts', 'C:' + BS + 'x.ts'])(
    'a wiring path %j with ".." or absolute is rejected',
    async (input) => {
      await writeCfg('evidence:' + NL + '  wiring: [' + JSON.stringify(input) + ']' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/evidence\.wiring/);
    },
  );

  it('init partial override keeps the other init defaults; unknown init key rejected', async () => {
    await writeCfg('init:' + NL + '  maxBytes: 1000' + NL);
    expect((await loadConfig(root)).init).toEqual({ maxBytes: 1000, extraFiles: 10, sourceExtensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py'] });
    await writeCfg('invert:' + NL + '  install: pnpm i' + NL);
    expect((await loadConfig(root)).invert).toEqual({ install: 'pnpm i', timeoutMs: 1800000, linkNodeModules: false });
    await writeCfg('init:' + NL + '  bogus: 1' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/bogus/);
  });

  it('mutationThreshold and maxPropertySkipRatio must be within 0..1', async () => {
    await writeCfg('mutationThreshold: 1.5' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/mutationThreshold/);
    await writeCfg('maxPropertySkipRatio: -0.1' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/maxPropertySkipRatio/);
    await writeCfg('mutationThreshold: 0.9' + NL);
    expect((await loadConfig(root)).mutationThreshold).toBe(0.9);
  });

  it('llmBackend accepts auto, api, claude-code and rejects others', async () => {
    await writeCfg('llmBackend: claude-code' + NL);
    expect((await loadConfig(root)).llmBackend).toBe('claude-code');
    await writeCfg('llmBackend: openai' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/llmBackend/);
  });

  it('defaults include model claude-opus-5-5 and effort high', async () => {
    const c = await loadConfig(root);
    expect(c.model).toBe('claude-opus-5-5');
    expect(c.effort).toBe('high');
  });

  it('model, effort and geminiModel can be overridden; bad effort rejected', async () => {
    await writeCfg('model: claude-x' + NL + 'effort: max' + NL + 'geminiModel: gemini-y' + NL);
    const c = await loadConfig(root);
    expect([c.model, c.effort, c.geminiModel]).toEqual(['claude-x', 'max', 'gemini-y']);
    await writeCfg('effort: turbo' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/effort/);
  });

  it('prices from config are loaded; unknown price field rejected', async () => {
    await writeCfg('prices:' + NL + '  claude-x:' + NL + '    input: 1' + NL + '    output: 2' + NL);
    expect((await loadConfig(root)).prices).toEqual({ 'claude-x': { input: 1, output: 2 } });
    await writeCfg('prices:' + NL + '  claude-x:' + NL + '    input: 1' + NL + '    output: 2' + NL + '    bogus: 3' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/config.yaml/);
  });

  it('partial config merges over defaults', async () => {
    await writeCfg('blockOn: [money]\n');
    const c = await loadConfig(root);
    expect(c.blockOn).toEqual(['money']);
    expect(c.evidenceDir).toBe('tests/lemmata');
    expect(c.costCeilingUsd).toBe(5);
  });

  it('invalid criticality in blockOn → error naming the file', async () => {
    await writeCfg('blockOn: [bogus]\n');
    await expect(loadConfig(root)).rejects.toThrow(/config\.yaml/);
  });

  it('non-ENOENT read errors propagate', async () => {
    await mkdir(join(root, '.lemmata', 'config.yaml'), { recursive: true });
    await expect(loadConfig(root)).rejects.toThrow(/EISDIR/);
  });

  it('unknown key -> error naming config.yaml and the key', async () => {
    await writeCfg('blockon: [money]' + NL);
    const p = loadConfig(root);
    await expect(p).rejects.toThrow(/config\.yaml/);
    await expect(p).rejects.toThrow(/blockon/);
  });

  it.each([
    ['tests' + BS + 'lemmata', 'tests/lemmata'],
    ['./tests/lemmata/', 'tests/lemmata'],
    ['tests/lemmata//', 'tests/lemmata'],
  ])('evidenceDir %j normalizes to %j', async (input, want) => {
    await writeCfg('evidenceDir: ' + JSON.stringify(input) + NL);
    expect((await loadConfig(root)).evidenceDir).toBe(want);
  });

  it.each(['/abs/lemmata', 'C:/x/lemmata', 'C:' + BS + 'x', '../outside', 'tests/../..', 'tests/./..'])(
    'evidenceDir %j is rejected',
    async (input) => {
      await writeCfg('evidenceDir: ' + JSON.stringify(input) + NL);
      await expect(loadConfig(root)).rejects.toThrow(/evidenceDir/);
    },
  );

  it('evidenceDir that normalizes to empty is rejected', async () => {
    await writeCfg('evidenceDir: "./"' + NL);
    await expect(loadConfig(root)).rejects.toThrow(/evidenceDir/);
  });
  describe('verify', () => {
    const yamlOk =
      'verify:' + NL +
      '  vitestConfig: ./vitest.api.config.mts' + NL +
      "  tsconfig: 'test" + BS + "tsconfig.json'" + NL +
      '  prepare: npm run build' + NL +
      '  witness: meta' + NL;

    it('verify defaults', async () => {
      expect((await loadConfig(root)).verify).toEqual({ vitestConfig: null, tsconfig: null, prepare: null, witness: 'file', buildOutputs: [], mutationTimeoutMinutes: 15, mutationMinMutants: 10, mutationTotalMinutes: null, mutationConcurrency: null, mutationIgnore: [] });
    });

    it('verify.mutationTotalMinutes defaults to null, accepts 60, rejects 0 and 1.5', async () => {
      expect((await loadConfig(root)).verify.mutationTotalMinutes).toBeNull();
      await writeCfg('verify:' + NL + '  mutationTotalMinutes: 60' + NL);
      expect((await loadConfig(root)).verify.mutationTotalMinutes).toBe(60);
      await writeCfg('verify:' + NL + '  mutationTotalMinutes: 0' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/mutationTotalMinutes/);
      await writeCfg('verify:' + NL + '  mutationTotalMinutes: 1.5' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/mutationTotalMinutes/);
    });
    it('verify.mutationTimeoutMinutes defaults to 15, accepts 30, rejects 0 and 1.5', async () => {
      expect((await loadConfig(root)).verify.mutationTimeoutMinutes).toBe(15);
      await writeCfg('verify:' + NL + '  mutationTimeoutMinutes: 30' + NL);
      expect((await loadConfig(root)).verify.mutationTimeoutMinutes).toBe(30);
      for (const bad of ['0', '1.5']) {
        await writeCfg('verify:' + NL + `  mutationTimeoutMinutes: ${bad}` + NL);
        await expect(loadConfig(root)).rejects.toThrow(/mutationTimeoutMinutes/);
      }
    });

    it('verify.mutationIgnore defaults to [], keeps gitignore patterns as given, rejects non-strings and match-everything', async () => {
      expect((await loadConfig(root)).verify.mutationIgnore).toEqual([]);
      await writeCfg('verify:' + NL + '  mutationIgnore:' + NL + '    - /data' + NL + "    - '*.sqlite'" + NL);
      expect((await loadConfig(root)).verify.mutationIgnore).toEqual(['/data', '*.sqlite']);
      for (const bad of ['[1]', '[""]', '"/data"']) {
        await writeCfg('verify:' + NL + `  mutationIgnore: ${bad}` + NL);
        await expect(loadConfig(root)).rejects.toThrow(/mutationIgnore/);
      }
      for (const bad of ['/', '*', '**', '/*', '/**', '**/*', '.', './', '!/.worktrees']) {
        await writeCfg('verify:' + NL + `  mutationIgnore: ['${bad}']` + NL);
        await expect(loadConfig(root)).rejects.toThrow(/verify.mutationIgnore/);
      }
    });

    it('verify.mutationConcurrency defaults to null (Stryker decides), accepts 2, rejects 0 and 1.5', async () => {
      expect((await loadConfig(root)).verify.mutationConcurrency).toBeNull();
      await writeCfg('verify:' + NL + '  mutationConcurrency: 2' + NL);
      expect((await loadConfig(root)).verify.mutationConcurrency).toBe(2);
      for (const bad of ['0', '1.5']) {
        await writeCfg('verify:' + NL + `  mutationConcurrency: ${bad}` + NL);
        await expect(loadConfig(root)).rejects.toThrow(/mutationConcurrency/);
      }
    });

    it('verify.mutationMinMutants defaults to 10, accepts 0, rejects -1 and 2.5', async () => {
      expect((await loadConfig(root)).verify.mutationMinMutants).toBe(10);
      await writeCfg('verify:' + NL + '  mutationMinMutants: 0' + NL);
      expect((await loadConfig(root)).verify.mutationMinMutants).toBe(0);
      for (const bad of ['-1', '2.5']) {
        await writeCfg('verify:' + NL + `  mutationMinMutants: ${bad}` + NL);
        await expect(loadConfig(root)).rejects.toThrow(/mutationMinMutants/);
      }
    });

    it('verify keys parse and normalise', async () => {
      await writeCfg(yamlOk);
      expect((await loadConfig(root)).verify).toEqual({
        vitestConfig: 'vitest.api.config.mts',
        tsconfig: 'test/tsconfig.json',
        prepare: 'npm run build',
        witness: 'meta',
        buildOutputs: [],
        mutationTimeoutMinutes: 15,
        mutationMinMutants: 10,
        mutationTotalMinutes: null,
        mutationConcurrency: null,
        mutationIgnore: [],
      });
    });

    it('verify paths are protected', async () => {
      await writeCfg(yamlOk);
      const c = await loadConfig(root);
      expect(c.protected).toContain('vitest.api.config.mts');
      expect(c.protected).toContain('test/tsconfig.json');
      await writeCfg('verify:' + NL + '  vitestConfig: vitest.config.*' + NL);
      const d = await loadConfig(root);
      expect(d.protected.filter((x) => x === 'vitest.config.*')).toHaveLength(1);
    });

    it('verify rejects absolute and ..', async () => {
      await writeCfg('verify:' + NL + '  vitestConfig: /etc/x' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/verify\.vitestConfig must hold paths relative/);
      await writeCfg('verify:' + NL + '  tsconfig: ../x.json' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/verify\.tsconfig must stay inside the repo/);
    });

    it('verify.buildOutputs parses and normalises', async () => {
      await writeCfg('verify:' + NL + '  buildOutputs:' + NL + '    - ./dist/**' + NL + "    - 'build" + BS + "out" + BS + "**'" + NL);
      expect((await loadConfig(root)).verify.buildOutputs).toEqual(['dist/**', 'build/out/**']);
    });

    it('verify.buildOutputs rejects absolute and ..', async () => {
      await writeCfg('verify:' + NL + '  buildOutputs: ["/dist/**"]' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/verify.buildOutputs must hold paths relative/);
      await writeCfg('verify:' + NL + '  buildOutputs: ["../dist/**"]' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/verify.buildOutputs must stay inside the repo/);
    });

    it('verify.buildOutputs rejects a pattern covering the evidence dir', async () => {
      for (const pat of ['**', 'tests/**', 'tests/lemmata', 'tests/lemmata/**', 'tests/*/helpers/**', '**/*.mjs']) {
        await writeCfg('verify:' + NL + '  buildOutputs: ["' + pat + '"]' + NL);
        await expect(loadConfig(root), pat).rejects.toThrow(/verify.buildOutputs.*evidenceDir/);
      }
      await writeCfg('evidenceDir: e2e/proofs' + NL + 'verify:' + NL + '  buildOutputs: ["dist/**", "e2e/dist/**"]' + NL);
      expect((await loadConfig(root)).verify.buildOutputs).toEqual(['dist/**', 'e2e/dist/**']);
    });

    it('verify rejects unknown keys and bad witness', async () => {
      await writeCfg('verify:' + NL + '  pool: x' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/unknown key/);
      await writeCfg('verify:' + NL + '  witness: worker' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/witness/);
    });
  });
  describe('suites', () => {
    const webCfg = (extra = '') =>
      'suites:' + NL + '  web:' + NL + '    evidenceDir: test/web/lemmata' + NL + '    runner: angular' + NL + extra;
    const writeAngular = (setupFiles: string[] = ['src/test-setup.ts']) =>
      writeFile(
        join(root, 'angular.json'),
        JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json', setupFiles } } } } } }),
      );

    it('without suites: suites is {} and protected is unchanged', async () => {
      await writeCfg('model: foo' + NL);
      const c = await loadConfig(root);
      expect(c.suites).toEqual({});
      expect(c.protected).toEqual((await loadConfig(join(root, 'nothing'))).protected);
    });

    it('an angular suite loads with defaults', async () => {
      await writeAngular();
      await writeCfg(webCfg('    tsconfig: tsconfig.spec.json' + NL));
      const c = await loadConfig(root);
      expect(c.suites.web).toEqual({
        evidenceDir: 'test/web/lemmata',
        runner: 'angular',
        angular: { project: null, target: 'test' },
        tsconfig: 'tsconfig.spec.json',
        description: '',
      });
    });

    it('pushes the suite tsconfig and the target setupFiles into protected, not angular.json', async () => {
      await writeAngular(['src/test-setup.ts', 'src/more-setup.ts']);
      await writeCfg(webCfg('    tsconfig: tsconfig.spec.json' + NL));
      const c = await loadConfig(root);
      expect(c.protected).toContain('tsconfig.spec.json');
      expect(c.protected).toContain('src/test-setup.ts');
      expect(c.protected).toContain('src/more-setup.ts');
      expect(c.protected).not.toContain('angular.json');
    });

    it('the test target tsConfig is always protected and is the suite tsconfig when none is set', async () => {
      await writeAngular();
      await writeCfg(webCfg());
      const c = await loadConfig(root);
      expect(c.protected).toContain('tsconfig.spec.json');
      expect(c.suites.web!.tsconfig).toBe('tsconfig.spec.json');
      expect(listSuites(c)[1]!.tsconfig).toBe('tsconfig.spec.json');
    });

    it('a configured suite tsconfig wins, and the target tsConfig is protected too', async () => {
      await writeAngular();
      await writeCfg(webCfg('    tsconfig: tsconfig.web.json' + NL));
      const c = await loadConfig(root);
      expect(c.suites.web!.tsconfig).toBe('tsconfig.web.json');
      expect(c.protected).toContain('tsconfig.web.json');
      expect(c.protected).toContain('tsconfig.spec.json');
    });

    it('runnerConfig, providersFile and fileReplacements files are protected', async () => {
      const BS = String.fromCharCode(92);
      await writeFile(
        join(root, 'angular.json'),
        JSON.stringify({
          projects: {
            app: {
              architect: {
                build: {
                  builder: '@angular/build:application',
                  options: {},
                  configurations: { development: { fileReplacements: [{ replace: 'src/env.ts', with: 'src' + BS + 'env.test.ts' }] } },
                },
                test: {
                  builder: '@angular/build:unit-test',
                  options: { tsConfig: 'tsconfig.spec.json', runnerConfig: './vitest-base.config.ts', providersFile: 'src/test-providers.ts' },
                },
              },
            },
          },
        }),
      );
      await writeCfg(webCfg());
      const c = await loadConfig(root);
      for (const p of ['vitest-base.config.ts', 'src/test-providers.ts', 'src/env.ts', 'src/env.test.ts']) expect(c.protected).toContain(p);
    });

    it('runnerConfig: true is refused', async () => {
      await writeFile(
        join(root, 'angular.json'),
        JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { runnerConfig: true } } } } } }),
      );
      await writeCfg(webCfg());
      const err = await loadConfig(root).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(err).toMatch(/^Invalid config /);
      expect(err).toContain(
        'suites.web: angular test target sets runnerConfig: true; lemmata cannot tell which file it loads — set a path',
      );
    });

    it.each(['', '   '])('R1: runnerConfig %j (treated as true by @angular/build) is refused with the same message', async (value) => {
      await writeFile(
        join(root, 'angular.json'),
        JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { runnerConfig: value } } } } } }),
      );
      await writeCfg(webCfg());
      await expect(loadConfig(root)).rejects.toThrow(
        'suites.web: angular test target sets runnerConfig: true; lemmata cannot tell which file it loads — set a path',
      );
    });

    it('R3: polyfill files in the repo are protected; package polyfills are not', async () => {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/polyfills.ts'), '');
      await writeFile(
        join(root, 'angular.json'),
        JSON.stringify({
          projects: {
            app: {
              architect: {
                build: { builder: '@angular/build:application', options: { polyfills: ['zone.js', 'src/polyfills.ts'] } },
                test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json' } },
              },
            },
          },
        }),
      );
      await writeCfg(webCfg());
      const c = await loadConfig(root);
      expect(c.protected).toContain('src/polyfills.ts');
      expect(c.protected).not.toContain('zone.js');
    });

    it('R4: with no test tsConfig, <projectRoot>/tsconfig.spec.json is the effective tsconfig: protected and the suite default', async () => {
      await mkdir(join(root, 'projects/app'), { recursive: true });
      await writeFile(join(root, 'projects/app/tsconfig.spec.json'), '{}');
      await writeFile(
        join(root, 'angular.json'),
        JSON.stringify({
          projects: {
            app: {
              root: 'projects/app',
              architect: {
                build: { builder: '@angular/build:application', options: { tsConfig: 'projects/app/tsconfig.app.json' } },
                test: { builder: '@angular/build:unit-test', options: {} },
              },
            },
          },
        }),
      );
      await writeCfg(webCfg());
      const c = await loadConfig(root);
      expect(c.suites.web!.tsconfig).toBe('projects/app/tsconfig.spec.json');
      expect(c.protected).toContain('projects/app/tsconfig.spec.json');
    });

    it('R4: with no test tsConfig and no tsconfig.spec.json, the build tsConfig is protected and the suite default', async () => {
      await writeFile(
        join(root, 'angular.json'),
        JSON.stringify({
          projects: {
            app: {
              architect: {
                build: { builder: '@angular/build:application', options: { tsConfig: 'tsconfig.app.json' } },
                test: { builder: '@angular/build:unit-test', options: {} },
              },
            },
          },
        }),
      );
      await writeCfg(webCfg());
      const c = await loadConfig(root);
      expect(c.suites.web!.tsconfig).toBe('tsconfig.app.json');
      expect(c.protected).toContain('tsconfig.app.json');
    });

    it('"main" is reserved', async () => {
      await writeCfg('suites:' + NL + '  main:' + NL + '    evidenceDir: x/y' + NL + '    runner: angular' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/Invalid config.*"main" is reserved/);
    });

    it.each(['web.x', 'a/b', '..'])('suite name %s is rejected', async (name) => {
      await writeCfg('suites:' + NL + `  "${name}":` + NL + '    evidenceDir: x/y' + NL + '    runner: angular' + NL);
      const err = await loadConfig(root).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(err).toMatch(/^Invalid config/);
      expect(err).toContain(`suite name "${name}" must match ^[a-z0-9][a-z0-9-]*$`);
    });

    it('unknown runner is a zod error', async () => {
      await writeCfg('suites:' + NL + '  web:' + NL + '    evidenceDir: x/y' + NL + '    runner: karma' + NL);
      await expect(loadConfig(root)).rejects.toThrow(/Invalid config.*runner/);
    });

    it.each([
      ['tests/lemmata', 'equal'],
      ['tests/lemmata/web', 'inside'],
      ['tests', 'containing'],
    ])('a suite dir %s (%s evidenceDir) is rejected naming both dirs', async (dir) => {
      await writeAngular();
      await writeCfg('suites:' + NL + '  web:' + NL + '    evidenceDir: ' + dir + NL + '    runner: angular' + NL);
      await expect(loadConfig(root)).rejects.toThrow(new RegExp(dir + '.*tests/lemmata|tests/lemmata.*' + dir));
    });

    it('two suites with overlapping dirs are rejected naming both', async () => {
      await writeAngular();
      await writeCfg(
        'suites:' + NL + '  a:' + NL + '    evidenceDir: w/one' + NL + '    runner: angular' + NL + '  b:' + NL + '    evidenceDir: w/one/two' + NL + '    runner: angular' + NL,
      );
      await expect(loadConfig(root)).rejects.toThrow(/w\/one.*w\/one\/two|w\/one\/two.*w\/one/);
    });

    it('a broken angular workspace fails at load naming the project/target', async () => {
      await writeFile(join(root, 'angular.json'), JSON.stringify({ projects: { app: { architect: {} } } }));
      await writeCfg(webCfg('    angular:' + NL + '      target: unit' + NL));
      await expect(loadConfig(root)).rejects.toThrow(/Invalid config.*"unit"/);
    });

    describe('runner: vitest', () => {
      const vtCfg = (extra = '', dir = 'shop/worker/tests/lemmata', rootDir = 'shop/worker') =>
        'suites:' + NL + '  worker:' + NL + `    evidenceDir: ${dir}` + NL + '    runner: vitest' + NL + `    root: ${rootDir}` + NL + extra;
      const pkg = async (dir = 'shop/worker') => {
        await mkdir(join(root, dir), { recursive: true });
        await writeFile(join(root, dir, 'package.json'), '{}');
      };

      it('accepts a vitest suite', async () => {
        await pkg();
        await writeCfg(vtCfg());
        expect((await loadConfig(root)).suites.worker).toEqual({
          evidenceDir: 'shop/worker/tests/lemmata',
          runner: 'vitest',
          root: 'shop/worker',
          vitestConfig: null,
          tsconfig: 'shop/worker/tsconfig.json',
          prepare: null,
          description: '',
        });
      });
      it('refuses root .', async () => {
        await writeFile(join(root, 'package.json'), '{}');
        await writeCfg(vtCfg('', 'tests/x', '.'));
        await expect(loadConfig(root)).rejects.toThrow(/suites\.worker\.root/);
      });
      it('refuses a root without package.json', async () => {
        await writeCfg(vtCfg());
        await expect(loadConfig(root)).rejects.toThrow(/package\.json/);
      });
      it('refuses evidenceDir outside root', async () => {
        await pkg();
        await writeCfg(vtCfg('', 'other/lemmata'));
        await expect(loadConfig(root)).rejects.toThrow(/evidenceDir.*inside/);
      });
      it('refuses vitestConfig and tsconfig outside root', async () => {
        await pkg();
        await writeCfg(vtCfg('    vitestConfig: vitest.config.ts' + NL));
        await expect(loadConfig(root)).rejects.toThrow(/vitestConfig/);
        await writeCfg(vtCfg('    tsconfig: tsconfig.json' + NL));
        await expect(loadConfig(root)).rejects.toThrow(/tsconfig/);
      });
      it('refuses witness: file', async () => {
        await pkg();
        await writeCfg(vtCfg('    witness: file' + NL));
        await expect(loadConfig(root)).rejects.toThrow(/meta/);
      });
      it('refuses angular fields on a vitest suite and root on an angular suite', async () => {
        await pkg();
        await writeCfg(vtCfg('    angular:' + NL + '      target: test' + NL));
        await expect(loadConfig(root)).rejects.toThrow(/unknown key\(s\) angular/);
        await writeCfg('suites:' + NL + '  web:' + NL + '    evidenceDir: x/y' + NL + '    runner: angular' + NL + '    root: shop/worker' + NL);
        await expect(loadConfig(root)).rejects.toThrow(/root/);
      });
      it("protects the suite's config files", async () => {
        await pkg();
        await writeFile(join(root, 'shop/worker/vitest.config.ts'), '');
        await writeFile(join(root, 'shop/worker/wrangler.jsonc'), '{}');
        await writeCfg(vtCfg());
        const c = await loadConfig(root);
        for (const f of ['shop/worker/vitest.config.ts', 'shop/worker/tsconfig.json', 'shop/worker/package.json', 'shop/worker/wrangler.jsonc']) {
          expect(c.protected).toContain(f);
        }
      });
      it('protects config globs so a later config file is locked', async () => {
        await pkg();
        await writeCfg(vtCfg());
        const c = await loadConfig(root);
        for (const g of ['vitest.config.*', 'vite.config.*', 'vitest.workspace.*', 'vitest.projects.*', 'wrangler.*']) {
          expect(c.protected).toContain(`shop/worker/${g}`);
        }
        expect(new Set(c.protected).size).toBe(c.protected.length);
        await writeFile(join(root, 'shop/worker/vite.config.mts'), '');
        expect(await listCovered(root, c)).toContain('shop/worker/vite.config.mts');
      });
      it('an explicit vitestConfig is the protected config file', async () => {
        await pkg();
        await writeFile(join(root, 'shop/worker/vitest.config.ts'), '');
        await writeFile(join(root, 'shop/worker/custom.config.ts'), '');
        await writeCfg(vtCfg('    vitestConfig: shop/worker/custom.config.ts' + NL));
        const c = await loadConfig(root);
        expect(c.protected).toContain('shop/worker/custom.config.ts');
        expect(c.protected).not.toContain('shop/worker/vitest.config.ts');
      });
      it('vitest suite does not read an angular test target', async () => {
        await pkg();
        await writeCfg(vtCfg());
        await expect(loadConfig(root)).resolves.toBeDefined();
      });
    });
  });
});

describe('proof', () => {
  const effortOf = async (text: string): Promise<number> => {
    const dir = await mkdtemp(join(tmpdir(), 'lemmata-config-proof-'));
    try {
      await mkdir(join(dir, '.lemmata'));
      await writeFile(join(dir, '.lemmata', 'config.yaml'), text);
      return (await loadConfig(dir)).proof.effort;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  it('effort: 1 unless said, a whole number from 1 to 20', async () => {
    expect(await effortOf('{}\n')).toBe(1);
    expect(await effortOf('proof:\n  effort: 20\n')).toBe(20);
    for (const bad of ['0', '21', '1.5', 'high']) await expect(effortOf(`proof:\n  effort: ${bad}\n`)).rejects.toThrow(/proof\.effort/);
  });
});
