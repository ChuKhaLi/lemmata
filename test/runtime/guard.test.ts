import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkId, checkImport, lemmataGuard, type GuardSettings } from '../../src/runtime/guard.js';

const s: GuardSettings = {
  allowDirs: ['F:/repo', 'F:/main/node_modules', 'F:/lemmata/dist'],
  evidenceDirs: ['F:/repo/test/api/lemmata'],
  buildFiles: ['F:/repo/dist/app/server.mjs'],
  logFile: null,
  runKey: null,
  witness: 'F:/judge/dist/runtime/witness.js',
  platform: 'win32',
};

describe('checkId', () => {
  it('passes allowed file ids in every spelling', () => {
    expect(checkId('F:/repo/src/a.ts', s)).toBeNull();
    expect(checkId('f:\\repo\\src\\a.ts', s)).toBeNull();
    expect(checkId('/@fs/F:/repo/src/a.ts', s)).toBeNull();
    expect(checkId('/F:/repo/src/a.ts', s)).toBeNull();
    expect(checkId(pathToFileURL('F:/repo/src/a.ts').href, s)).toBeNull();
    expect(checkId('F:/main/node_modules/hono/dist/index.js', s)).toBeNull();
    expect(checkId('F:/lemmata/dist/runtime/witness.js', s)).toBeNull();
  });

  it('passes virtual, builtin and bare ids', () => {
    for (const id of ['\0virtual:x', 'virtual:x', 'node:fs', 'fs', 'cloudflare:test', 'drizzle-orm', '@scope/pkg/sub']) {
      expect(checkId(id, s), id).toBeNull();
    }
  });

  it('refuses any query, before location', () => {
    expect(checkId('F:/repo/src/a.ts?raw', s)).toBe('query');
    expect(checkId('F:/other/.env?raw', s)).toBe('query');
  });

  it('refuses paths outside the allowed dirs', () => {
    expect(checkId('F:/other/x.js', s)).toBe('outside');
    expect(checkId('F:/repo/../other/x.js', s)).toBe('outside');
    expect(checkId('F:/lemmata/src/x.ts', s)).toBe('outside');
  });

  it('refuses non-module extensions', () => {
    expect(checkId('F:/repo/notes.txt', s)).toBe('extension');
    expect(checkId('F:/repo/.env', s)).toBe('extension');
  });

  it('refuses secret-looking names that have a module extension', () => {
    expect(checkId('F:/repo/.env.js', s)).toBe('secret-name');
    expect(checkId('F:/repo/apps/x/.env.local.ts', s)).toBe('secret-name');
    expect(checkId('F:/repo/.env.example.ts', s)).toBeNull();
  });

  it('refuses other schemes', () => {
    expect(checkId('data:text/javascript,1', s)).toBe('scheme');
    expect(checkId('https://x.test/a.js', s)).toBe('scheme');
  });

  it('is case-sensitive on POSIX', () => {
    const p: GuardSettings = { ...s, allowDirs: ['/repo'], platform: 'linux' };
    expect(checkId('/repo/a.ts', p)).toBeNull();
    expect(checkId('/Repo/a.ts', p)).toBe('outside');
  });
});

describe('checkId bypass regressions', () => {
  it('refuses a # fragment like a query', () => {
    for (const id of [
      'F:/repo/.env#.js',
      'F:/repo/notes.txt#.js',
      'F:/other/secret.txt#/../../../repo/a.js',
      'F:/repo/dist/app/server.mjs#.js',
    ]) {
      expect(checkId(id, s), id).toBe('query');
    }
  });

  it('checks secret names case-insensitively', () => {
    expect(checkId('F:/repo/.ENV.local.ts', s)).toBe('secret-name');
    expect(checkId('F:/repo/.Env.js', s)).toBe('secret-name');
    expect(checkId('F:/repo/.ENV.EXAMPLE.ts', s)).toBeNull();
    expect(checkId('/repo/.ENV.local.ts', { ...s, allowDirs: ['/repo'], platform: 'linux' })).toBe('secret-name');
  });

  it('treats path-shaped ids as paths, not bare packages', () => {
    expect(checkId('F:..\\other\\x.txt', s)).toBe('outside');
    expect(checkId('src/../../other/x.txt', s)).toBe('outside');
    expect(checkId('./a.ts', s)).toBe('outside');
    expect(checkId('drizzle-orm', s)).toBeNull();
    expect(checkId('@scope/pkg/sub', s)).toBeNull();
  });

  it('never resolves a non-absolute path against the cwd', () => {
    expect(checkId('file:///F:/other/%2F/x.js', s)).toBe('scheme');
    expect(checkId('F:rel/x.js', s)).toBe('outside');
    expect(checkId('../x.js', s)).toBe('outside');
  });

  it('refuses 8.3 short names on Windows only', () => {
    expect(checkId('F:/repo/ENVLOC~1.TS', s)).toBe('outside');
    expect(checkId('F:/repo/PROGRA~1/a.ts', s)).toBe('outside');
    expect(checkId('/repo/a~1.ts', { ...s, allowDirs: ['/repo'], platform: 'linux' })).toBeNull();
  });
});

describe('checkId round-2 regressions', () => {
  it('refuses bare-shaped relative paths', () => {
    for (const id of ['apps/x/.env.local.ts', 'src/notes.txt', 'test/fixtures/key.pem', 'test/.env', 'src/.hidden/a.js']) {
      expect(checkId(id, s), id).toBe('outside');
    }
    expect(checkId('src/.env#.js', s)).toBe('query');
  });

  it('keeps package ids', () => {
    expect(checkId('hono/dist/index.js', s)).toBeNull();
    expect(checkId('drizzle-orm', s)).toBeNull();
    expect(checkId('@scope/pkg/sub', s)).toBeNull();
  });

  it('refuses percent-encoded # and ? in file URLs', () => {
    expect(checkId('file:///F:/repo/.env%23.js', s)).toBe('query');
    expect(checkId('file:///F:/repo/.env%3F.js', s)).toBe('query');
  });

  it('load refuses bare and relative ids but resolveId lets an external bare id through', async () => {
    const plugin = lemmataGuard(s);
    await expect(async () => plugin.load.handler('drizzle-orm')).rejects.toThrow(/\(outside\)/);
    await expect(async () => plugin.load.handler('src/notes.txt')).rejects.toThrow(/\(outside\)/);
    expect(await plugin.load.handler('node:fs')).toBeNull();
    expect(await plugin.load.handler('\0virtual:x')).toBeNull();
    const ext = { id: 'drizzle-orm', external: true };
    const ctx = { resolve: async () => ext };
    expect(await plugin.resolveId.handler.call(ctx, 'drizzle-orm', 'F:/repo/src/a.ts', {})).toBe(ext);
  });
});

describe('checkImport', () => {
  it('refuses a fragment on a build output', () => {
    expect(
      checkImport('F:/repo/dist/app/server.mjs#.js', 'F:/repo/test/api/lemmata/s1/r-1.test.ts', s),
    ).toBe('query');
  });

  it('classifies an importer with a query or fragment, and folds build-output case on posix', () => {
    const p: GuardSettings = {
      allowDirs: ['/repo'],
      evidenceDirs: ['/repo/test/lemmata'],
      buildFiles: ['/repo/dist/a.mjs'],
      logFile: null,
      runKey: null,
      witness: '/judge/dist/runtime/witness.js',
      platform: 'linux',
    };
    expect(checkImport('/repo/DIST/a.mjs', '/repo/test/lemmata/r.test.ts', p)).toBe('build-output');
    expect(checkImport('/repo/dist/a.mjs', '/repo/test/lemmata/r.test.ts?x#y', p)).toBe('build-output');
    expect(checkImport('/repo/dist/a.mjs', '/repo/src/w.ts', p)).toBeNull();
  });

  const build = 'F:/repo/dist/app/server.mjs';
  it('refuses build outputs from evidence and trial files only', () => {
    expect(checkImport(build, 'F:/repo/test/api/lemmata/s1/r-1.test.ts', s)).toBe('build-output');
    expect(checkImport(build, 'F:/repo/test/api/lemmata-trial-0a1b2c/s1/r-1.test.ts', s)).toBe('build-output');
    expect(checkImport(build, 'F:/repo/src/worker.ts', s)).toBeNull();
  });
  it('applies the id checks', () => {
    expect(checkImport('F:/repo/src/a.ts?raw', 'F:/repo/src/b.ts', s)).toBe('query');
  });
});

describe('lemmataGuard plugin', () => {
  const importer = 'F:/repo/test/api/lemmata/s1/r-1.test.ts';
  const tmpLog = () => join(mkdtempSync(join(tmpdir(), 'guard-')), 'guard.log');
  const ctx = (result: { id: string; external?: boolean } | null) => {
    const calls: unknown[] = [];
    return {
      calls,
      resolve: async (src: string, imp: string | undefined, opts: Record<string, unknown>) => {
        calls.push({ src, imp, opts });
        return result;
      },
    };
  };

  it('refuses and logs a bad resolved id', async () => {
    const logFile = tmpLog();
    const plugin = lemmataGuard({ ...s, logFile });
    const c = ctx({ id: 'F:/other/x.js' });
    await expect(async () => plugin.resolveId.handler.call(c, './x', importer, {})).rejects.toThrow(
      /^lemmata guard refused an import \(outside\)$/,
    );
    expect(readFileSync(logFile, 'utf8').trimEnd().split('\n')).toEqual([
      `{"importer":"${importer}","id":"F:/other/x.js","why":"outside"}`,
    ]);
    expect(c.calls).toEqual([{ src: './x', imp: importer, opts: { skipSelf: true } }]);
  });

  it('returns the resolution when allowed, and null when nothing resolves', async () => {
    const plugin = lemmataGuard(s);
    const ok = { id: 'F:/repo/src/a.ts' };
    expect(await plugin.resolveId.handler.call(ctx(ok), './a', importer, {})).toBe(ok);
    expect(await plugin.resolveId.handler.call(ctx(null), './a', importer, {})).toBeNull();
  });

  it('passes options through and checks externals', async () => {
    const plugin = lemmataGuard(s);
    const c = ctx({ id: 'F:/other/x.js', external: true });
    await expect(async () => plugin.resolveId.handler.call(c, './x', importer, { custom: 1 })).rejects.toThrow(/\(outside\)/);
    expect(c.calls).toEqual([{ src: './x', imp: importer, opts: { custom: 1, skipSelf: true } }]);
  });

  it('load refuses a bad id with importer null, and passes a good one', async () => {
    const logFile = tmpLog();
    const plugin = lemmataGuard({ ...s, logFile });
    await expect(async () => plugin.load.handler('F:/other/x.js')).rejects.toThrow(
      /^lemmata guard refused an import \(outside\)$/,
    );
    expect(readFileSync(logFile, 'utf8').trimEnd()).toBe('{"importer":null,"id":"F:/other/x.js","why":"outside"}');
    expect(await plugin.load.handler('F:/repo/src/a.ts')).toBeNull();
  });

  it('maps lemmata/witness to the judge witness without asking the repo, and loads it', async () => {
    const plugin = lemmataGuard(s);
    const c = ctx({ id: 'F:/repo/dist/runtime/witness.js' });
    expect(await plugin.resolveId.handler.call(c, 'lemmata/witness', importer, {})).toEqual({ id: s.witness });
    expect(c.calls).toEqual([]);
    // the judge's file is outside every allowed dir, yet loads; its siblings do not
    expect(await plugin.load.handler(s.witness)).toBeNull();
    expect(await plugin.load.handler('f:\\judge\\dist\\runtime\\witness.js')).toBeNull();
    await expect(async () => plugin.load.handler('F:/judge/dist/runtime/guard.js')).rejects.toThrow(/\(outside\)/);
  });

  it('does not alias lemmata/witness subpaths: they resolve (and are checked) as before', async () => {
    const plugin = lemmataGuard(s);
    const c = ctx({ id: 'F:/other/witness/x.js' });
    await expect(async () => plugin.resolveId.handler.call(c, 'lemmata/witness/x', importer, {})).rejects.toThrow(/\(outside\)/);
    expect(c.calls).toHaveLength(1);
  });

  it('declares resolveId and load as order: pre object hooks, and stays enforce: pre', () => {
    const plugin = lemmataGuard(s);
    expect(plugin.enforce).toBe('pre');
    expect(plugin.resolveId).toMatchObject({ order: 'pre', handler: expect.any(Function) });
    expect(plugin.load).toMatchObject({ order: 'pre', handler: expect.any(Function) });
  });

  it('writes one start line with the run key when first used, before any refusal', async () => {
    const logFile = tmpLog();
    const plugin = lemmataGuard({ ...s, logFile, runKey: 'k-1' });
    expect(existsSync(logFile)).toBe(false);
    expect(await plugin.load.handler('F:/repo/src/a.ts')).toBeNull();
    expect(await plugin.resolveId.handler.call(ctx({ id: 'F:/repo/src/b.ts' }), './b', importer, {})).toEqual({ id: 'F:/repo/src/b.ts' });
    await expect(async () => plugin.load.handler('F:/other/x.js')).rejects.toThrow(/\(outside\)/);
    expect(readFileSync(logFile, 'utf8').trimEnd().split('\n')).toEqual([
      '{"alive":"k-1"}',
      '{"importer":null,"id":"F:/other/x.js","why":"outside"}',
    ]);
  });

  it('a resolveId call alone writes the start line too; runKey null writes none', async () => {
    const logFile = tmpLog();
    await lemmataGuard({ ...s, logFile, runKey: 'k-2' }).resolveId.handler.call(ctx(null), './a', importer, {});
    expect(readFileSync(logFile, 'utf8')).toBe('{"alive":"k-2"}\n');
    const quiet = tmpLog();
    await lemmataGuard({ ...s, logFile: quiet, runKey: null }).load.handler('F:/repo/src/a.ts');
    expect(existsSync(quiet)).toBe(false);
  });

  it('still throws the refusal when the log cannot be written', async () => {
    const dirAsLog = mkdtempSync(join(tmpdir(), 'guard-'));
    const plugin = lemmataGuard({ ...s, logFile: dirAsLog, runKey: 'k-3' });
    await expect(async () => plugin.load.handler('F:/other/x.js')).rejects.toThrow(/^lemmata guard refused an import \(outside\)$/);
  });
});

describe('8.3 short names only below the allowed dir', () => {
  const short: GuardSettings = { ...s, allowDirs: ['C:/Users/RUNNER~1/AppData/Local/Temp/repo'] };
  it('an allowed dir under an 8.3 TEMP prefix still allows its files', () => {
    expect(checkId('C:/Users/RUNNER~1/AppData/Local/Temp/repo/src/a.ts', short)).toBeNull();
  });
  it('an 8.3 name below the allowed dir is refused', () => {
    expect(checkId('C:/Users/RUNNER~1/AppData/Local/Temp/repo/ENVLOC~1.TS', short)).toBe('outside');
    expect(checkId('C:/Users/RUNNER~1/AppData/Local/Temp/repo/PROGRA~1/a.ts', short)).toBe('outside');
  });
});
