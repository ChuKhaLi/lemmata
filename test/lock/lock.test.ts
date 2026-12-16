import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { hashFile } from '../../src/lock/hash.js';
import { checkLock, computeLock, listCovered, packageNameFor, readLock, writeLock } from '../../src/lock/lock.js';

const config: Config = {
  evidenceDir: 'tests/lemmata',
  protected: ['test/helpers/**'],
  blockOn: ['money', 'security', 'data-loss'],
  costCeilingUsd: 5,
};

let root: string;
async function put(rel: string, content: string) {
  const p = join(root, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-lock-'));
  await put('.lemmata/rules/a.rules.yaml', 'rules: []\n');
  await put('tests/lemmata/a.test.ts', 'test\n');
  await put('test/helpers/x.ts', 'helper\n');
  await put('src/other.ts', 'other\n');
  await put('node_modules/pkg/index.js', 'x\n');
  await put('.lemmata/config.yaml', 'evidenceDir: x\n');
  await put('.lemmata/reports/a.md', 'report\n');
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('hashFile', () => {
  it('same content with CRLF and LF hashes equal', async () => {
    await put('lf.txt', 'a\nb\n');
    await put('crlf.txt', 'a\r\nb\r\n');
    expect(await hashFile(join(root, 'crlf.txt'))).toBe(await hashFile(join(root, 'lf.txt')));
  });
});

describe('computeLock', () => {
  it('covers rules, evidence and protected files with posix keys; ignores the rest', async () => {
    const lock = await computeLock(root, config);
    expect(Object.keys(lock.files)).toEqual([
      '.lemmata/config.yaml',
      '.lemmata/rules/a.rules.yaml',
      'test/helpers/x.ts',
      'tests/lemmata/a.test.ts',
    ]);
    expect(Object.keys(lock.files).every((k) => !k.includes(String.fromCharCode(92)))).toBe(true);
    expect(lock.version).toBe(1);
  });

  it('covers locked conformance case files but not case drafts', async () => {
    await put('.lemmata/conformance/R-a-001.cases.json', '{}\n');
    await put('.lemmata/drafts/R-a-001.cases.json', '{}\n');
    const covered = await listCovered(root, config);
    expect(covered).toContain('.lemmata/conformance/R-a-001.cases.json');
    expect(covered).not.toContain('.lemmata/drafts/R-a-001.cases.json');
  });

  it('always covers config.yaml when present; never lock.json, reports or node_modules', async () => {
    for (const protectedGlobs of [[], ['**']]) {
      const lock = await computeLock(root, { ...config, protected: protectedGlobs });
      expect(lock.files['.lemmata/config.yaml']).toBeDefined();
      expect(lock.files['.lemmata/lock.json']).toBeUndefined();
      expect(lock.files['.lemmata/reports/a.md']).toBeUndefined();
      expect(Object.keys(lock.files).some((k) => k.startsWith('node_modules/'))).toBe(false);
    }
  });
  it('skips OS junk files but still locks files inside a directory with a junk name', async () => {
    await put('tests/lemmata/sub/Thumbs.db', 'x');
    await put('tests/lemmata/.DS_Store/hidden.test.ts', 'test\n');
    await put('tests/lemmata/desktop.ini/h.ts', 'helper\n');
    const keys = Object.keys((await computeLock(root, config)).files);
    expect(keys).toContain('tests/lemmata/.DS_Store/hidden.test.ts');
    expect(keys).toContain('tests/lemmata/desktop.ini/h.ts');
    expect(keys).not.toContain('tests/lemmata/sub/Thumbs.db');
  });
  it('config.yaml absent -> no entry', async () => {
    await rm(join(root, '.lemmata/config.yaml'));
    const lock = await computeLock(root, config);
    expect(Object.keys(lock.files)).not.toContain('.lemmata/config.yaml');
  });
});

describe('writeLock / readLock', () => {
  it('round-trips with sorted keys', async () => {
    const lock = await computeLock(root, config);
    await writeLock(root, lock);
    expect(await readLock(root)).toEqual(lock);
    const text = await readFile(join(root, '.lemmata', 'lock.json'), 'utf8');
    const keys = Object.keys(JSON.parse(text).files);
    expect(keys).toEqual([...keys].sort());
  });
  it('readLock throws naming lock.json on malformed JSON', async () => {
    await put('.lemmata/lock.json', '{nope');
    await expect(readLock(root)).rejects.toThrow(/\.lemmata\/lock\.json.*invalid/i);
  });
  it('readLock throws on wrong version or shape', async () => {
    await put('.lemmata/lock.json', JSON.stringify({ version: 2, files: {} }));
    await expect(readLock(root)).rejects.toThrow(/\.lemmata\/lock\.json.*invalid/i);
    await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: { a: 1 } }));
    await expect(readLock(root)).rejects.toThrow(/invalid/i);
    await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: [] }));
    await expect(readLock(root)).rejects.toThrow(/invalid/i);
  });
  it('readLock returns null when missing', async () => {
    expect(await readLock(root)).toBeNull();
  });
});

describe('checkLock', () => {
  beforeEach(async () => writeLock(root, await computeLock(root, config)));

  it('unchanged tree → []', async () => {
    expect(await checkLock(root, config)).toEqual([]);
  });
  it('CRLF rewrite of a locked file is not a violation', async () => {
    await put('tests/lemmata/a.test.ts', 'test\r\n');
    expect(await checkLock(root, config)).toEqual([]);
  });
  it('editing an evidence file → modified', async () => {
    await put('tests/lemmata/a.test.ts', 'changed\n');
    expect(await checkLock(root, config)).toEqual([
      { path: 'tests/lemmata/a.test.ts', change: 'modified' },
    ]);
  });
  it('new file in evidenceDir → added', async () => {
    await put('tests/lemmata/b.test.ts', 'new\n');
    expect(await checkLock(root, config)).toEqual([
      { path: 'tests/lemmata/b.test.ts', change: 'added' },
    ]);
  });
  it('deleting a rule file → removed', async () => {
    await rm(join(root, '.lemmata/rules/a.rules.yaml'));
    expect(await checkLock(root, config)).toEqual([
      { path: '.lemmata/rules/a.rules.yaml', change: 'removed' },
    ]);
  });
  it('file matching protected glob is covered', async () => {
    await put('test/helpers/x.ts', 'tampered\n');
    expect(await checkLock(root, config)).toEqual([{ path: 'test/helpers/x.ts', change: 'modified' }]);
  });
  it('file outside all sets is ignored', async () => {
    await put('src/other.ts', 'edited\n');
    await put('src/new.ts', 'new\n');
    expect(await checkLock(root, config)).toEqual([]);
  });
  it('editing config.yaml after locking → modified', async () => {
    await put('.lemmata/config.yaml', 'blockOn: []\n');
    expect(await checkLock(root, config)).toEqual([
      { path: '.lemmata/config.yaml', change: 'modified' },
    ]);
  });
  it('a covered file named constructor is locked and reported removed when deleted', async () => {
    await put('tests/lemmata/constructor', 'x\n');
    const lock = await computeLock(root, config);
    expect(Object.hasOwn(lock.files, 'tests/lemmata/constructor')).toBe(true);
    await writeLock(root, lock);
    expect(await checkLock(root, config)).toEqual([]);
    await rm(join(root, 'tests/lemmata/constructor'));
    expect(await checkLock(root, config)).toEqual([
      { path: 'tests/lemmata/constructor', change: 'removed' },
    ]);
  });
  it('a root-level protected file named constructor is handled', async () => {
    const cfg = { ...config, protected: ['constructor'] };
    await put('constructor', 'x\n');
    await writeLock(root, await computeLock(root, cfg));
    await rm(join(root, 'constructor'));
    expect(await checkLock(root, cfg)).toEqual([{ path: 'constructor', change: 'removed' }]);
  });
  it('no lock.json → missing', async () => {
    await rm(join(root, '.lemmata/lock.json'));
    expect(await checkLock(root, config)).toBe('missing');
  });
});

describe('contracts are locked', () => {
  it('editing .lemmata/contracts after lock is reported modified', async () => {
    await put('.lemmata/contracts/x.contract.yaml', 'specId: x\nentries: []\n');
    await writeLock(root, await computeLock(root, config));
    expect((await readLock(root))!.files).toHaveProperty(['.lemmata/contracts/x.contract.yaml']);
    await put('.lemmata/contracts/x.contract.yaml', 'specId: x\nentries: [] # edit\n');
    expect(await checkLock(root, config)).toContainEqual({ path: '.lemmata/contracts/x.contract.yaml', change: 'modified' });
  });
});

describe('suites', () => {
  const ngTest = (setupFiles: string[], extra: object = {}, build: object | null = null, more: object = {}) =>
    JSON.stringify({
      defaultProject: 'app',
      projects: {
        app: {
          architect: {
            ...(build ? { build } : {}),
            test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json', setupFiles, ...extra } },
          },
        },
        ...more,
      },
    });
  const appBuild = (configurations: object = {}) => ({
    builder: '@angular/build:application',
    options: { tsConfig: 'tsconfig.app.json' },
    configurations: { production: {}, development: {}, ...configurations },
    defaultConfiguration: 'production',
  });
  const web = {
    ...config,
    suites: {
      web: {
        evidenceDir: 'test/web/lemmata',
        runner: 'angular' as const,
        tsconfig: null,
        description: 'browser rules',
        angular: { project: null, target: 'test' },
      },
    },
  } as unknown as Config;
  beforeEach(async () => {
    await put('angular.json', ngTest(['src/test-setup.ts']));
    await put('test/web/lemmata/a/R-a-001.test.ts', 'web test\n');
  });

  it('hashes files under every suite evidence dir; editing one is a violation', async () => {
    const lock = await computeLock(root, web);
    expect(Object.keys(lock.files)).toContain('test/web/lemmata/a/R-a-001.test.ts');
    await writeLock(root, lock);
    await put('test/web/lemmata/a/R-a-001.test.ts', 'edited\n');
    expect(await checkLock(root, web)).toEqual([{ path: 'test/web/lemmata/a/R-a-001.test.ts', change: 'modified' }]);
  });

  it('records the angular test target and reports a changed setupFiles list until re-accepted', async () => {
    await writeLock(root, await computeLock(root, web));
    const saved = JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8'));
    expect(saved.suites.web.testTarget).toEqual({
      options: { setupFiles: ['src/test-setup.ts'], tsConfig: 'tsconfig.spec.json' },
      build: { conditions: null, define: null, externalDependencies: null, fileReplacements: null, loader: null, polyfills: null, preserveSymlinks: null, tsConfig: null },
    });
    await put('angular.json', ngTest(['src/other-setup.ts']));
    const found = await checkLock(root, web);
    expect(found).toEqual([{ path: 'angular.json', change: 'web test target changed: setupFiles' }]);
    expect((found as { path: string; change: string }[]).map((v) => `${v.path} (${v.change})`)).toEqual([
      'angular.json (web test target changed: setupFiles)',
    ]);
    await writeLock(root, await computeLock(root, web));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).suites.web.testTarget.options.setupFiles).toEqual([
      'src/other-setup.ts',
    ]);
    expect(await checkLock(root, web)).toEqual([]);
  });

  it('a changed tsConfig is reported; other angular.json edits are not', async () => {
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild()));
    await writeLock(root, await computeLock(root, web));
    // budgets in production, an unused configuration, build assets, another project: not what ng test compiles with
    await put(
      'angular.json',
      ngTest(
        ['src/test-setup.ts'],
        {},
        {
          ...appBuild({ production: { budgets: [{ type: 'initial', maximumError: '2mb' }] }, ci: { define: { Y: '1' } } }),
          options: { tsConfig: 'tsconfig.app.json', assets: ['public'] },
        },
        { other: { architect: { build: { builder: '@angular/build:application', options: { define: { X: '1' } } } } } },
      ),
    );
    expect(await checkLock(root, web)).toEqual([]);
    await put('angular.json', ngTest(['src/test-setup.ts'], { tsConfig: 'tsconfig.other.json' }, appBuild()));
    expect(await checkLock(root, web)).toEqual([{ path: 'angular.json', change: 'web test target changed: tsConfig' }]);
  });

  it('with no buildTarget, fileReplacements in build development is a violation; in production it is not', async () => {
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild()));
    await writeLock(root, await computeLock(root, web));
    const swap = [{ replace: 'src/app/cap.ts', with: 'src/app/cap.fake.ts' }];
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild({ production: { fileReplacements: swap } })));
    expect(await checkLock(root, web)).toEqual([]);
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild({ development: { fileReplacements: swap } })));
    expect(await checkLock(root, web)).toEqual([{ path: 'angular.json', change: 'web test target changed: build.fileReplacements' }]);
  });

  it('new test options and build settings are listed by key', async () => {
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild()));
    await writeLock(root, await computeLock(root, web));
    await put(
      'angular.json',
      ngTest(
        ['src/test-setup.ts'],
        { providersFile: 'src/providers.ts', runnerConfig: 'vitest-base.config.ts' },
        appBuild({ development: { define: { X: '1' }, polyfills: ['src/p.ts'] } }),
      ),
    );
    expect(await checkLock(root, web)).toEqual([
      { path: 'angular.json', change: 'web test target changed: build.define, build.polyfills, providersFile, runnerConfig' },
    ]);
  });

  it('R5: a loader change in build development is a violation; an assets change is not', async () => {
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild()));
    await writeLock(root, await computeLock(root, web));
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild({ development: { assets: ['public', 'more'] } })));
    expect(await checkLock(root, web)).toEqual([]);
    await put('angular.json', ngTest(['src/test-setup.ts'], {}, appBuild({ development: { loader: { '.ts': 'text' } } })));
    expect(await checkLock(root, web)).toEqual([{ path: 'angular.json', change: 'web test target changed: build.loader' }]);
  });

  it('the record is written with sorted keys', async () => {
    await put('angular.json', ngTest(['src/test-setup.ts'], { watch: false, browsers: ['chromium'] }, appBuild()));
    await writeLock(root, await computeLock(root, web));
    const saved = JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).suites.web.testTarget;
    expect(Object.keys(saved.options)).toEqual(['browsers', 'setupFiles', 'tsConfig', 'watch']);
    expect(Object.keys(saved.build)).toEqual(['conditions', 'define', 'externalDependencies', 'fileReplacements', 'loader', 'polyfills', 'preserveSymlinks', 'tsConfig']);
  });

  it('an old-format record (setupFiles/tsConfig only) fails closed until re-accepted', async () => {
    const lock = await computeLock(root, web);
    await writeLock(root, { ...lock, suites: { web: { testTarget: { setupFiles: ['src/test-setup.ts'], tsConfig: 'tsconfig.spec.json' } } } } as never);
    expect(await checkLock(root, web)).toEqual([{ path: 'angular.json', change: 'web test target: not recorded in lock.json' }]);
    await writeLock(root, await computeLock(root, web));
    expect(await checkLock(root, web)).toEqual([]);
  });

  it('a lock.json without a test target record fails closed when an angular suite is configured', async () => {
    await writeLock(root, await computeLock(root, config));
    const found = await checkLock(root, web);
    expect(found).toContainEqual({ path: 'angular.json', change: 'web test target: not recorded in lock.json' });
  });

  it('without angular suites lock.json has no suites record', async () => {
    await writeLock(root, await computeLock(root, config));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).suites).toBeUndefined();
  });

  it('with suites, lock.json records the root package.json name; a different name is a violation', async () => {
    await put('package.json', JSON.stringify({ name: 'demo-app', version: '1.0.0' }));
    await writeLock(root, await computeLock(root, web));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).packageName).toBe('demo-app');
    expect((await readLock(root))!.packageName).toBe('demo-app');
    expect(await checkLock(root, web)).toEqual([]);
    // other package.json edits are not a name change
    await put('package.json', JSON.stringify({ name: 'demo-app', version: '2.0.0' }));
    expect(await checkLock(root, web)).toEqual([]);
    await put('package.json', JSON.stringify({ name: 'other-app' }));
    expect(await checkLock(root, web)).toEqual([{ path: 'package.json', change: 'name changed: demo-app → other-app' }]);
    await put('package.json', JSON.stringify({ version: '1.0.0' }));
    expect(await checkLock(root, web)).toEqual([{ path: 'package.json', change: 'name changed: demo-app → (none)' }]);
  });

  it('with suites and no package name, null is recorded; gaining a name is a violation', async () => {
    await writeLock(root, await computeLock(root, web));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).packageName).toBeNull();
    await put('package.json', JSON.stringify({ name: 'vitest-ish' }));
    expect(await checkLock(root, web)).toEqual([{ path: 'package.json', change: 'name changed: (none) → vitest-ish' }]);
  });

  it('with suites, a lock.json without the package name record fails closed', async () => {
    await put('package.json', JSON.stringify({ name: 'demo-app' }));
    const { packageName: _drop, ...old } = await computeLock(root, web);
    await writeLock(root, old);
    expect(await checkLock(root, web)).toEqual([{ path: 'package.json', change: 'name: not recorded in lock.json' }]);
  });

  it('without suites the package name is not recorded and never a violation', async () => {
    await put('package.json', JSON.stringify({ name: 'demo-app' }));
    await writeLock(root, await computeLock(root, config));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8'))).not.toHaveProperty('packageName');
    await put('package.json', JSON.stringify({ name: 'other-app' }));
    expect(await checkLock(root, config)).toEqual([]);
  });

  describe('a vitest suite', () => {
    const worker = {
      ...config,
      suites: {
        worker: {
          evidenceDir: 'shop/worker/lemmata',
          runner: 'vitest' as const,
          root: 'shop/worker',
          vitestConfig: 'shop/worker/vitest.config.ts',
          tsconfig: 'shop/worker/tsconfig.json',
          prepare: null,
          description: 'worker rules',
        },
      },
    } as unknown as Config;
    beforeEach(async () => {
      await put('shop/worker/package.json', JSON.stringify({ name: 'booking-worker' }));
      await put('shop/worker/lemmata/a.test.ts', 'w\n');
    });

    it('computeLock records the suite package name, no testTarget, and never reads angular.json', async () => {
      const lock = await computeLock(root, worker);
      expect(lock.suites).toEqual({ worker: { packageName: 'booking-worker' } });
      expect(lock.suites!.worker).not.toHaveProperty('testTarget');
      expect(await checkLock(root, worker)).toEqual('missing');
      await writeLock(root, lock);
      expect((await readLock(root))!.suites).toEqual({ worker: { packageName: 'booking-worker' } });
      expect(await checkLock(root, worker)).toEqual([]);
    });

    it('a renamed suite package is a violation at <root>/package.json; losing the name too', async () => {
      await writeLock(root, await computeLock(root, worker));
      await put('shop/worker/package.json', JSON.stringify({ name: 'other', version: '2' }));
      expect(await checkLock(root, worker)).toEqual([{ path: 'shop/worker/package.json', change: 'name changed: booking-worker → other' }]);
      await put('shop/worker/package.json', JSON.stringify({}));
      expect(await checkLock(root, worker)).toEqual([{ path: 'shop/worker/package.json', change: 'name changed: booking-worker → (none)' }]);
    });

    it('a lock without the suite record fails closed', async () => {
      const { suites: _drop, ...old } = await computeLock(root, worker);
      await writeLock(root, old);
      expect(await checkLock(root, worker)).toEqual([{ path: 'shop/worker/package.json', change: 'name: not recorded in lock.json' }]);
    });

    it('packageNameFor picks the deepest vitest suite root containing the path, else the root name', () => {
      const names = new Map<string, string | null>([['worker', 'booking-worker']]);
      expect(packageNameFor(worker, 'shop/worker/src/x.ts', 'shop', names)).toBe('booking-worker');
      expect(packageNameFor(worker, 'shop/workerish/x.ts', 'shop', names)).toBe('shop');
      expect(packageNameFor(worker, 'src/x.ts', 'shop', names)).toBe('shop');
      expect(packageNameFor(worker, 'shop/worker/src/x.ts', 'shop', new Map([['worker', null]]))).toBeNull();
    });
  });

  it('readLock rejects a packageName that is not a string or null', async () => {
    await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: {}, packageName: 3 }));
    await expect(readLock(root)).rejects.toThrow(/packageName/);
  });
});

describe('evidence.allowBuiltins is locked', () => {
  const withAllow = (allowBuiltins: string[]): Config => ({ ...config, evidence: { trial: null, wiring: null, guides: [], allowBuiltins } }) as Config;

  it('is recorded only when non-empty, sorted, and read back', async () => {
    await writeLock(root, await computeLock(root, withAllow([])));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8'))).not.toHaveProperty('allowBuiltins');
    await writeLock(root, await computeLock(root, withAllow(['v8', 'sqlite'])));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).allowBuiltins).toEqual(['sqlite', 'v8']);
    expect((await readLock(root))!.allowBuiltins).toEqual(['sqlite', 'v8']);
    expect(await checkLock(root, withAllow(['sqlite', 'v8']))).toEqual([]);
  });

  it('a lock without the record is fine while the knob is empty (no churn for existing locks)', async () => {
    await writeLock(root, await computeLock(root, config));
    expect(await checkLock(root, withAllow([]))).toEqual([]);
  });

  it('adding, widening or dropping builtins is a violation', async () => {
    await writeLock(root, await computeLock(root, withAllow([])));
    expect(await checkLock(root, withAllow(['v8']))).toEqual([{ path: '.lemmata/config.yaml', change: 'evidence.allowBuiltins changed: (none) → v8' }]);
    await writeLock(root, await computeLock(root, withAllow(['v8'])));
    expect(await checkLock(root, withAllow(['sqlite', 'v8']))).toEqual([{ path: '.lemmata/config.yaml', change: 'evidence.allowBuiltins changed: v8 → sqlite, v8' }]);
    expect(await checkLock(root, withAllow([]))).toEqual([{ path: '.lemmata/config.yaml', change: 'evidence.allowBuiltins changed: v8 → (none)' }]);
  });

  it('readLock rejects an allowBuiltins that is not a string array', async () => {
    await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: {}, allowBuiltins: 'v8' }));
    await expect(readLock(root)).rejects.toThrow(/allowBuiltins/);
  });
});

describe('evidence.permissions is locked', () => {
  const none = { allowWrite: [] as string[], allowChildProcess: false, allowAddons: false, allowWorker: false, allowWasi: false, allowNet: false };
  const withPerms = (p: Partial<typeof none>): Config =>
    ({ ...config, evidence: { trial: null, wiring: null, guides: [], allowBuiltins: [], permissions: { ...none, ...p } } }) as Config;

  it('is recorded only when non-default, allowWrite sorted, and read back', async () => {
    await writeLock(root, await computeLock(root, withPerms({})));
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8'))).not.toHaveProperty('permissions');
    await writeLock(root, await computeLock(root, withPerms({ allowWrite: ['out', 'build'], allowChildProcess: true })));
    const rec = { allowWrite: ['build', 'out'], allowChildProcess: true, allowAddons: false, allowWorker: false, allowWasi: false, allowNet: false };
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).permissions).toEqual(rec);
    expect((await readLock(root))!.permissions).toEqual(rec);
    expect(await checkLock(root, withPerms({ allowWrite: ['out', 'build'], allowChildProcess: true }))).toEqual([]);
  });

  it('a lock without the record is fine while the knob is at its defaults (no churn for existing locks)', async () => {
    await writeLock(root, await computeLock(root, config));
    expect(await checkLock(root, withPerms({}))).toEqual([]);
  });

  it('widening or narrowing is a violation', async () => {
    await writeLock(root, await computeLock(root, withPerms({})));
    expect(await checkLock(root, withPerms({ allowChildProcess: true }))).toEqual([
      { path: '.lemmata/config.yaml', change: 'evidence.permissions changed: (defaults) → allowChildProcess' },
    ]);
    await writeLock(root, await computeLock(root, withPerms({ allowWrite: ['out'] })));
    expect(await checkLock(root, withPerms({ allowWrite: ['out'], allowWasi: true }))).toEqual([
      { path: '.lemmata/config.yaml', change: 'evidence.permissions changed: allowWrite: out → allowWrite: out; allowWasi' },
    ]);
    expect(await checkLock(root, withPerms({}))).toEqual([{ path: '.lemmata/config.yaml', change: 'evidence.permissions changed: allowWrite: out → (defaults)' }]);
  });

  it('a record written before allowNet existed reads as allowNet false', async () => {
    await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: {}, permissions: { allowWrite: ['out'], allowChildProcess: false, allowAddons: false, allowWorker: false, allowWasi: false } }));
    expect((await readLock(root))!.permissions).toEqual({ allowWrite: ['out'], allowChildProcess: false, allowAddons: false, allowWorker: false, allowWasi: false });
  });

  it('allowNet is locked like the others', async () => {
    await writeLock(root, await computeLock(root, withPerms({})));
    expect(await checkLock(root, withPerms({ allowNet: true }))).toEqual([{ path: '.lemmata/config.yaml', change: 'evidence.permissions changed: (defaults) → allowNet' }]);
  });

  it('readLock rejects a malformed permissions record', async () => {
    for (const bad of [{ allowWrite: 'out' }, { ...none, allowAddons: 'yes' }, { ...none, extra: true }, []]) {
      await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: {}, permissions: bad }));
      await expect(readLock(root)).rejects.toThrow(/permissions/);
    }
  });
});

describe('approvedFindings', () => {
  const entry = { file: 'src/store.ts', code: 'helper-registers-test', hash: 'a'.repeat(64), count: 1, text: 'globalThis.x = 1;' } as const;

  it('approvedFindings round-trips; a malformed entry is rejected by readLock; absent means empty', async () => {
    await writeLock(root, { ...(await computeLock(root, config)), approvedFindings: [entry] });
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8')).approvedFindings).toEqual([entry]);
    expect((await readLock(root))!.approvedFindings).toEqual([entry]);
    // checkLock does not compare the baseline
    expect(await checkLock(root, config)).toEqual([]);

    await writeLock(root, { ...(await computeLock(root, config)), approvedFindings: [] });
    expect(JSON.parse(await readFile(join(root, '.lemmata/lock.json'), 'utf8'))).not.toHaveProperty('approvedFindings');
    expect((await readLock(root))!.approvedFindings ?? []).toEqual([]);

    for (const bad of [
      'x',
      [{ ...entry, count: 0 }],
      [{ ...entry, count: 1.5 }],
      [{ ...entry, hash: 3 }],
      [{ ...entry, code: 'not-a-code' }],
      [{ file: entry.file, code: entry.code, hash: entry.hash, count: 1 }],
      [{ ...entry, extra: true }],
      [null],
    ]) {
      await put('.lemmata/lock.json', JSON.stringify({ version: 1, files: {}, approvedFindings: bad }));
      await expect(readLock(root)).rejects.toThrow(/approvedFindings/);
    }
  });
});
