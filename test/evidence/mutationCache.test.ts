import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { mutationCacheFile, openMutationCache, ruleCacheKey } from '../../src/evidence/mutationCache.js';

const config = {
  evidenceDir: 'tests/lemmata',
  protected: ['setup/**'],
  verify: { vitestConfig: null, tsconfig: null, mutationTimeoutMinutes: 15 },
} as unknown as Config;

function repo(): { root: string; put: (f: string, t: string) => void } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mcache-'));
  const put = (f: string, t: string) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), t);
  };
  put('package.json', '{"name":"x"}');
  put('src/deep.ts', 'export const d = 1;\n');
  put('src/a.ts', "import { d } from './deep';\nexport const a = d;\n");
  put('tests/lemmata/R-1.test.ts', "import { a } from '../../src/a';\nexport const x = a;\n");
  put('setup/s.ts', 'export {};\n');
  return { root, put };
}

describe('ruleCacheKey', () => {
  it('is stable when nothing changed', () => {
    const { root } = repo();
    const t = ['tests/lemmata/R-1.test.ts'];
    expect(ruleCacheKey(root, t, config)).toBe(ruleCacheKey(root, t, config));
  });
  it('changes when a file the target imports changes (deep util), not only the target', () => {
    const { root, put } = repo();
    const t = ['tests/lemmata/R-1.test.ts'];
    const before = ruleCacheKey(root, t, config);
    put('src/deep.ts', 'export const d = 2;\n');
    expect(ruleCacheKey(root, t, config)).not.toBe(before);
  });
  it('changes with the test file, a protected file, the lockfile and the timeout', () => {
    const { root, put } = repo();
    const t = ['tests/lemmata/R-1.test.ts'];
    const k0 = ruleCacheKey(root, t, config);
    put('setup/s.ts', 'export const y = 1;\n');
    const k1 = ruleCacheKey(root, t, config);
    expect(k1).not.toBe(k0);
    put('pnpm-lock.yaml', 'a');
    const k2 = ruleCacheKey(root, t, config);
    expect(k2).not.toBe(k1);
    expect(ruleCacheKey(root, t, { ...config, verify: { ...config.verify, mutationTimeoutMinutes: 3 } })).not.toBe(k2);
    // The worker count decides how many Timeouts there are to re-check, so it is part of what a score means.
    expect(ruleCacheKey(root, t, { ...config, verify: { ...config.verify, mutationConcurrency: 2 } })).not.toBe(k2);
    // What Stryker leaves out of its sandbox changes how long a run takes, not what a score means.
    expect(ruleCacheKey(root, t, { ...config, verify: { ...config.verify, mutationIgnore: ['/data'] } })).toBe(k2);
    put('tests/lemmata/R-1.test.ts', "import { a } from '../../src/a';\nexport const x = a + 1;\n");
    expect(ruleCacheKey(root, t, config)).not.toBe(k2);
  });
});

describe('ruleCacheKey reach', () => {
  const t = ['tests/lemmata/R-1.test.ts'];
  it('changes when an imported in-repo .json changes', () => {
    const { root, put } = repo();
    put('src/data.json', '{"a":1}');
    put('src/a.ts', "import d from './data.json';\nexport const a = d;\n");
    const k = ruleCacheKey(root, t, config);
    put('src/data.json', '{"a":2}');
    expect(ruleCacheKey(root, t, config)).not.toBe(k);
  });
  it('changes when an imported in-repo .js sibling (unscannable) changes', () => {
    const { root, put } = repo();
    put('src/lib.d.ts', 'export declare const l: number;\n');
    put('src/lib.js', 'export const l = 1;\n');
    put('src/a.ts', "import { l } from './lib';\nexport const a = l;\n");
    const k = ruleCacheKey(root, t, config);
    put('src/lib.js', 'export const l = 2;\n');
    expect(ruleCacheKey(root, t, config)).not.toBe(k);
  });
  it('changes when tsconfig (and what it extends) changes', () => {
    const { root, put } = repo();
    put('base.json', '{"compilerOptions":{"strict":true}}');
    put('tsconfig.json', '{"extends":"./base.json"}');
    const k = ruleCacheKey(root, t, config);
    put('base.json', '{"compilerOptions":{"strict":false}}');
    const k2 = ruleCacheKey(root, t, config);
    expect(k2).not.toBe(k);
    put('tsconfig.json', '{"extends":"./base.json","compilerOptions":{"target":"es2020"}}');
    expect(ruleCacheKey(root, t, config)).not.toBe(k2);
  });
  it('changes with the lemmata config, evidenceDir and the target set', () => {
    const { root, put } = repo();
    const k = ruleCacheKey(root, t, config, ['src/a.ts']);
    expect(ruleCacheKey(root, t, config, ['src/a.ts', 'src/b.ts'])).not.toBe(k);
    expect(ruleCacheKey(root, t, { ...config, evidenceDir: 'other' }, ['src/a.ts'])).not.toBe(k);
    put('.lemmata/config.yaml', 'x: 1');
    expect(ruleCacheKey(root, t, config, ['src/a.ts'])).not.toBe(k);
  });
  it('changes when a module imported by the vitest config changes', () => {
    const { root, put } = repo();
    put('vitest.config.ts', "import { shared } from './cfg/shared';\nexport default { test: { name: shared } };\n");
    put('cfg/shared.ts', "export const shared = 'a';\n");
    const k = ruleCacheKey(root, t, config);
    put('cfg/shared.ts', "export const shared = 'b';\n");
    expect(ruleCacheKey(root, t, config)).not.toBe(k);
  });
  it('changes with the node version', () => {
    const { root } = repo();
    const k = ruleCacheKey(root, t, config);
    const orig = process.version;
    Object.defineProperty(process, 'version', { value: 'v0.0.0-test', configurable: true });
    try {
      expect(ruleCacheKey(root, t, config)).not.toBe(k);
    } finally {
      Object.defineProperty(process, 'version', { value: orig, configurable: true });
    }
  });
  it('returns null for a rule reaching a module outside the repo', () => {
    const { root, put } = repo();
    writeFileSync(path.join(path.dirname(root), 'ext-outside.ts'), 'export const e = 1;\n');
    put('src/a.ts', "import { e } from '../../ext-outside';\nexport const a = e;\n");
    expect(ruleCacheKey(root, t, config)).toBeNull();
  });
});

describe('mutationCacheFile', () => {
  it('mutation cache lives under <base>/lemmata/mutation', () => {
    const f = mutationCacheFile('/r', { XDG_CACHE_HOME: '/base' }, 'linux');
    expect(path.posix.dirname(f.replace(/\\/g, '/'))).toBe('/base/lemmata/mutation');
  });
  it('LOCALAPPDATA on win32', () => {
    const f = mutationCacheFile('C:/Repo', { LOCALAPPDATA: 'C:/Users/u/AppData/Local' }, 'win32');
    expect(f.replace(/\\/g, '/')).toMatch(/^C:\/Users\/u\/AppData\/Local\/lemmata\/mutation\/[0-9a-f]{64}\.json$/);
  });
  it('XDG_CACHE_HOME else ~/.cache elsewhere', () => {
    const x = mutationCacheFile('/r', { XDG_CACHE_HOME: '/xdg' }, 'linux');
    expect(x.replace(/\\/g, '/')).toMatch(/^\/xdg\/lemmata\/mutation\/[0-9a-f]{64}\.json$/);
    const h = mutationCacheFile('/r', {}, 'linux');
    expect(h.replace(/\\/g, '/')).toMatch(/\/\.cache\/lemmata\/mutation\/[0-9a-f]{64}\.json$/);
  });
});

describe('openMutationCache', () => {
  it('round-trips through save and misses on another key', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-f-'));
    const file = path.join(dir, 'sub', 'c.json');
    const c = openMutationCache(dir, file);
    c.set('R-1', 'k', { covered: 4, killed: 3, survivors: [], counts: {} });
    await c.save();
    const again = openMutationCache(dir, file);
    expect(again.get('R-1', 'k')).toEqual({ covered: 4, killed: 3, survivors: [], counts: {} });
    expect(again.get('R-1', 'other')).toBeNull();
    expect(again.get('R-2', 'k')).toBeNull();
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(4);
  });
  it('round-trips a survivor list with the score', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-s-'));
    const file = path.join(dir, 'c.json');
    const rec = {
      file: 'src/a.ts',
      line: 3,
      column: 5,
      endLine: 3,
      endColumn: 9,
      mutator: 'ConditionalExpression',
      replacement: 'false',
      original: 'x > 1',
      function: 'f',
      why: 'survived' as const,
    };
    const c = openMutationCache(dir, file);
    const counts = { 'src/a.ts#f': { covered: 4, killed: 3 } };
    c.set('R-1', 'k', { covered: 4, killed: 3, survivors: [rec], counts });
    await c.save();
    expect(openMutationCache(dir, file).get('R-1', 'k')).toEqual({ covered: 4, killed: 3, survivors: [rec], counts });
  });
  it('set/get round-trips counts', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-n-'));
    const file = path.join(dir, 'c.json');
    const counts = { 'src/a.ts#f': { covered: 2, killed: 1 }, 'src/a.ts#(module)': { covered: 1, killed: 1 } };
    const c = openMutationCache(dir, file);
    c.set('R-1', 'k', { covered: 3, killed: 2, survivors: [], counts });
    await c.save();
    expect(openMutationCache(dir, file).get('R-1', 'k')?.counts).toEqual(counts);
  });
  it('a scored entry without counts is a miss', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-nc-'));
    const file = path.join(dir, 'c.json');
    writeFileSync(file, JSON.stringify({ version: 4, entries: { 'R-1': { key: 'k', covered: 4, killed: 3, survivors: [] } } }));
    expect(openMutationCache(dir, file).get('R-1', 'k')).toBeNull();
  });
  it('version 3 file keeps timeout entries and drops scored ones', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-v3-'));
    const file = path.join(dir, 'c.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 3,
        entries: {
          'R-1': { key: 'k', covered: 10, killed: 9, survivors: [] },
          'R-2': { key: 'k', covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 },
        },
      }),
    );
    const c = openMutationCache(dir, file);
    expect(c.get('R-1', 'k')).toBeNull();
    expect(c.get('R-2', 'k')).toEqual({ covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 });
    c.set('R-3', 'k', { covered: 0, killed: 0, unavailable: 'timeout', strikes: 1 });
    await c.save();
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(4);
  });
  it('entries of a version 2 file (scores that credited every Timeout, before the re-check) are never served', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-v2-'));
    const file = path.join(dir, 'c.json');
    writeFileSync(file, JSON.stringify({ version: 2, entries: { 'R-1': { key: 'k', covered: 10, killed: 10 } } }));
    expect(openMutationCache(dir, file).get('R-1', 'k')).toBeNull();
  });
  it("entries of a version 1 file (scores from the union run, which credited other rules' tests) are never served", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-v1-'));
    const file = path.join(dir, 'c.json');
    writeFileSync(file, JSON.stringify({ version: 1, entries: { 'R-1': { key: 'k', covered: 10, killed: 10 } } }));
    expect(openMutationCache(dir, file).get('R-1', 'k')).toBeNull();
  });
  it('round-trips a timeout; any other unavailable value in the file is ignored', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-t-'));
    const file = path.join(dir, 'c.json');
    const c = openMutationCache(dir, file);
    c.set('R-1', 'k', { covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 });
    await c.save();
    expect(openMutationCache(dir, file).get('R-1', 'k')).toEqual({ covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 });
    c.set('R-2', 'k', { covered: 0, killed: 0, unavailable: 'too-many-timeouts', strikes: 1 });
    await c.save();
    expect(openMutationCache(dir, file).get('R-2', 'k')).toEqual({ covered: 0, killed: 0, unavailable: 'too-many-timeouts', strikes: 1 });
    writeFileSync(file, JSON.stringify({ version: 4, entries: { 'R-1': { key: 'k', covered: 0, killed: 0, unavailable: 'budget' } } }));
    expect(openMutationCache(dir, file).get('R-1', 'k')).toBeNull();
  });
  it('a corrupt cache file reads as empty', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mcache-c-'));
    const file = path.join(dir, 'c.json');
    writeFileSync(file, '{not json');
    expect(openMutationCache(dir, file).get('R-1', 'k')).toBeNull();
  });
});
