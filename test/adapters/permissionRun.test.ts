import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTestsWith, runVitest, sandboxLines, supportedVitestMajor, vitestAdapter, wrapperConfig } from '../../src/adapters/vitest.js';
import type { EvidencePermissions } from '../../src/adapters/permissions.js';
import { DEFAULT_PERMISSIONS } from '../../src/adapters/permissions.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';
import { removeDir } from '../helpers/removeDir.js';

const NL = '\n';
const fixture = path.resolve(__dirname, '../fixtures/sample-app');
// Outside os.tmpdir(): a repo inside it gets no tmpdir grant (the root must stay read-only to tests), and these tests
// check that tests may write to os.tmpdir() but not into the repo.
const base = path.resolve(__dirname, '../../.tmp-fixtures');

/** A copy of sample-app outside os.tmpdir() with `extra` files (paths relative to the copy's root). */
async function inRepo<T>(extra: Record<string, string[]>, run: (dir: string) => Promise<T>): Promise<T> {
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'perm-'));
  try {
    for (const f of ['package.json', 'vitest.config.ts', 'src', 'tests']) {
      cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
    }
    symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    for (const [name, lines] of Object.entries(extra)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), lines.join(NL) + NL);
    }
    return await run(dir);
  } finally {
    await removeDir(dir);
  }
}

const perms = (p: Partial<EvidencePermissions>): EvidencePermissions => ({ ...DEFAULT_PERMISSIONS, ...p });
const T = 'tests/lemmata/perm.test.ts';

describe('generated config: the permission model', () => {
  const permission = { execArgv: ['--permission', '--allow-fs-read=*', '--allow-fs-write=C:/s/*'], vitestMajor: 2, env: { TMPDIR: 'C:/s', TEMP: 'C:/s', TMP: 'C:/s' } };
  type Built = { sandbox: Record<string, unknown>; sandboxEnv: Record<string, string>; baseEnv: unknown; notes: string[] };
  const FORCED = { poolMatchGlobs: [], coverage: { enabled: false } };
  /** Runs the generated sandbox lines against `cfg` (notes written through a stub). */
  const build = (setting: Parameters<typeof sandboxLines>[0], cfg: unknown): Built => {
    const written: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const fn = new Function('cfg', 'lemmataWriteNotes', [...sandboxLines(setting), 'return { sandbox, sandboxEnv, baseEnv };'].join(NL)) as (
      cfg: unknown,
      w: (f: string, t: string) => void,
    ) => Omit<Built, 'notes'>;
    return { ...fn(cfg, (_f, t) => written.push(t)), notes: written };
  };

  it('forces the forks pool and appends our flags to poolOptions.forks.execArgv (vitest < 4); tests get the scratch dir as TMPDIR/TEMP/TMP', () => {
    const text = wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs', permission });
    expect(text).toContain('...sandbox } };');
    expect(text).toContain('...sandboxEnv }');
    const out = build(permission, { test: { poolOptions: { forks: { singleFork: true, execArgv: ['--no-warnings'] } } } });
    expect(out.sandbox).toEqual({ pool: 'forks', ...FORCED, poolOptions: { forks: { singleFork: true, execArgv: ['--no-warnings', ...permission.execArgv] } } });
    expect(out.sandboxEnv).toEqual(permission.env);
  });

  it('uses test.execArgv on vitest 4+', () => {
    expect(build({ ...permission, vitestMajor: 5 }, { test: {} }).sandbox).toEqual({ pool: 'forks', ...FORCED, execArgv: permission.execArgv });
  });

  it('empties poolMatchGlobs and turns coverage off (keeping its other settings), at the top and in every inline project', () => {
    const cfg = {
      test: {
        poolMatchGlobs: [['**/a.test.ts', 'threads']],
        coverage: { enabled: true, provider: 'v8' },
        projects: [{ test: { poolMatchGlobs: [['**', 'vmThreads']], coverage: { enabled: true } } }],
      },
    };
    for (const vitestMajor of [2, 3, 5]) {
      const out = build({ ...permission, vitestMajor }, cfg);
      expect(out.sandbox.poolMatchGlobs).toEqual([]);
      expect(out.sandbox.coverage).toEqual({ enabled: false, provider: 'v8' });
      const p = (out.sandbox.projects as { test: Record<string, unknown> }[])[0]!.test;
      expect(p.poolMatchGlobs).toEqual([]);
      expect(p.coverage).toEqual({ enabled: false });
    }
  });

  it('the wrapper sets snapshotOptions.updateSnapshot to none', () => {
    for (const p of [permission, null]) {
      expect(wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs', permission: p })).toContain("snapshotOptions: { ...cfg.test?.snapshotOptions, updateSnapshot: 'none' }");
      expect(wrapperConfig('/r', ['a.test.ts'], { permission: p })).toContain("snapshotOptions: { ...cfg.test?.snapshotOptions, updateSnapshot: 'none' }");
    }
  });

  it('leaves the pool, execArgv and env alone without a permission setting (meta mode, no permission model)', () => {
    for (const text of [wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs' }), wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs', permission: null })]) {
      expect(text).toContain('const sandbox = {};');
      expect(text).toContain('const sandboxEnv = {};');
      expect(text).not.toContain("pool: 'forks'");
      expect(text).not.toContain('node:fs');
    }
  });

  it("drops the repo's own permission-model flags in any spelling and keeps its other execArgv", () => {
    const out = build({ ...permission, vitestMajor: 5 }, { test: { execArgv: ['--no-warnings', '--ALLOW_CHILD_PROCESS', '--allow-fs-write', '/x/*', '--Permission', '--expose-gc'] } });
    expect(out.sandbox.execArgv).toEqual(['--no-warnings', '--expose-gc', ...permission.execArgv]);
  });

  it('sandboxes every inline project config (test.projects)', () => {
    const cfg = {
      test: {
        projects: [
          { extends: true, test: { name: 'unit', pool: 'threads', execArgv: ['--allow-worker', '--no-warnings'], env: { A: '1' } } },
          { test: { name: 'two' } },
        ],
      },
    };
    const out = build({ ...permission, vitestMajor: 5, notesFile: 'C:/run/sandbox-notes.txt' }, cfg);
    expect(out.sandbox.projects).toEqual([
      { extends: true, test: { name: 'unit', pool: 'forks', ...FORCED, execArgv: ['--no-warnings', ...permission.execArgv], env: { A: '1', ...permission.env } } },
      { test: { name: 'two', pool: 'forks', ...FORCED, execArgv: permission.execArgv, env: permission.env } },
    ]);
    expect(out.notes).toEqual([]);
  });

  it('fails closed on a project config it cannot rewrite: writes the notes file, then throws naming it', () => {
    const written: string[] = [];
    const run = (cfg: unknown): void => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const fn = new Function('cfg', 'lemmataWriteNotes', [...sandboxLines({ ...permission, vitestMajor: 5, notesFile: 'n' }), 'return sandbox;'].join(NL)) as (
        cfg: unknown,
        w: (f: string, t: string) => void,
      ) => unknown;
      fn(cfg, (_f, t) => written.push(t));
    };
    expect(() => run({ test: { projects: [{ test: {} }, 'packages/*'] } })).toThrow(
      'lemmata: the permission model cannot be applied to test.projects[1] ("packages/*") is not an inline project config',
    );
    expect(written).toEqual(['test.projects[1] ("packages/*") is not an inline project config\n']);
    expect(() => run({ test: { workspace: 'vitest.workspace.ts' } })).toThrow(/test\.workspace is not a list/);
    expect(() => run({ test: { projects: [() => ({})] } })).toThrow(/test\.projects\[0\] \(function\)/);
  });

  it("filters NODE_OPTIONS in the repo's test.env and in every inline project's test.env", () => {
    const out = build({ ...permission, vitestMajor: 5 }, {
      test: { env: { A: '1', NODE_OPTIONS: '--allow-fs-write=* --no-warnings' }, projects: [{ test: { env: { NODE_OPTIONS: '--env-file=.env --allow-child-process' } } }] },
    });
    expect(out.sandboxEnv).toEqual({ ...permission.env, NODE_OPTIONS: '--no-warnings' });
    expect(out.baseEnv).toEqual({ A: '1' });
    expect((out.sandbox.projects as { test: { env: unknown } }[])[0]!.test.env).toEqual({ ...permission.env, NODE_OPTIONS: '' });
  });

  it('drops every case variant of NODE_OPTIONS from test.env (vitest upper-cases env keys on Windows) and sets NODE_OPTIONS last', () => {
    const out = build({ ...permission, vitestMajor: 5 }, {
      test: { env: { A: '1', node_options: '--allow-fs-write=*', Node_Options: '--expose-gc' }, projects: [{ test: { env: { nOdE_oPtIoNs: '--allow-child-process', B: '2' } } }] },
    });
    expect(out.baseEnv).toEqual({ A: '1' });
    expect(out.sandboxEnv).toEqual({ ...permission.env, NODE_OPTIONS: '--expose-gc' });
    expect((out.sandbox.projects as { test: { env: unknown } }[])[0]!.test.env).toEqual({ B: '2', ...permission.env, NODE_OPTIONS: '' });
    // the wrapper puts the stripped env first and ours last
    expect(wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs', permission })).toContain('env: { ...baseEnv, ');
  });

  it('projects: false (ng test) neither rewrites nor refuses test.projects', () => {
    const out = build({ ...permission, vitestMajor: 5, projects: false }, { test: { projects: ['packages/*'] } });
    expect(out.sandbox.projects).toBeUndefined();
    expect(out.notes).toEqual([]);
  });

  it('the wrapper imports writeFileSync only when it has a notes file', () => {
    expect(wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs', permission: { ...permission, notesFile: 'C:/run/n.txt' } })).toContain(
      "import { writeFileSync as lemmataWriteNotes } from 'node:fs';",
    );
  });
});

describe('supportedVitestMajor', () => {
  it.each([[2], [3], [4], [5]])('accepts vitest %i', (m) => {
    expect(supportedVitestMajor(m)).toBe(m);
  });
  it.each([[0, '0.x'], [1, '1.x'], [null, 'version unreadable']] as const)('refuses %s', (m, shown) => {
    expect(() => supportedVitestMajor(m)).toThrow(`vitest ${shown} in this repo: evidence runs under the permission model need vitest >= 2`);
  });
});

describe('file mode runs evidence under the permission model (real vitest runs)', () => {
  it('a reached module writing into the repo is refused; the test fails and the file is not written', async () => {
    await inRepo(
      {
        'src/scribble.ts': ["import { writeFileSync } from 'node:fs';", "export const scribble = (p: string): void => writeFileSync(p, 'x');"],
        [T]: [
          "import { it } from 'vitest';",
          "import path from 'node:path';",
          "import { scribble } from '../../src/scribble';",
          "it('w [R-demo-001]', () => { scribble(path.resolve(__dirname, '../../src/pwned.ts')); });",
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T]);
        expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
        expect(r.outcomes[0]!.message).toMatch(/ERR_ACCESS_DENIED|Access to this API has been restricted/);
        expect(existsSync(path.join(dir, 'src/pwned.ts'))).toBe(false);
      },
    );
  }, 120_000);

  for (const where of ['the parent env', "the repo config's test.env"] as const) {
    it(`NODE_OPTIONS='--allow-fs-write=*' in ${where} does not reopen writes into the repo`, async () => {
      const prev = process.env.NODE_OPTIONS;
      await inRepo(
        {
          ...(where === 'the parent env'
            ? {}
            : {
                'vitest.config.ts': [
                  "import { defineConfig } from 'vitest/config';",
                  "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], env: { NODE_OPTIONS: '--allow-fs-write=*' } } });",
                ],
              }),
          [T]: [
            "import { expect, it } from 'vitest';",
            "import { writeFileSync } from 'node:fs';",
            "import path from 'node:path';",
            "const code = (f: () => unknown): string => { try { f(); return 'ran'; } catch (e) { return String((e as { code?: string }).code); } };",
            "it('opts [R-demo-001]', () => { expect(code(() => writeFileSync(path.resolve(__dirname, '../../src/pwned.ts'), 'x'))).toBe('ERR_ACCESS_DENIED'); });",
          ],
        },
        async (dir) => {
          const env = where === 'the parent env' ? { ...process.env, NODE_OPTIONS: '--allow-fs-write=*' } : undefined;
          const r = await vitestAdapter.runTests(dir, [T], env ? { env } : undefined);
          expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
          expect(existsSync(path.join(dir, 'src/pwned.ts'))).toBe(false);
        },
      );
      expect(process.env.NODE_OPTIONS).toBe(prev);
    }, 120_000);
  }

  it('a repo config whose project is a path (vitest 2: test.workspace) makes runTests reject, naming it, before any test runs', async () => {
    await inRepo(
      {
        'vitest.config.ts': ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], workspace: './vitest.projects.ts' } });"],
        [T]: ["import { it } from 'vitest';", "import { writeFileSync } from 'node:fs';", "it('ran [R-demo-001]', () => { writeFileSync(process.env.SP_MARK!, 'ran'); });"],
      },
      async (dir) => {
        const mark = path.join(dir, 'ran.txt');
        await expect(vitestAdapter.runTests(dir, [T], { env: { ...process.env, SP_MARK: mark } })).rejects.toThrow(
          /the permission model cannot be applied to: test\.workspace is not a list; inline each project config/,
        );
        expect(existsSync(mark)).toBe(false);
      },
    );
  }, 120_000);

  it('a vitest workspace file in the root makes runTests reject before vitest starts', async () => {
    await inRepo(
      { 'vitest.workspace.ts': ["export default ['packages/*'];"], [T]: ["import { it } from 'vitest';", "it('x [R-demo-001]', () => {});"] },
      async (dir) => {
        await expect(vitestAdapter.runTests(dir, [T])).rejects.toThrow(/the permission model cannot be applied to: vitest\.workspace\.ts \(its projects load their own configs\)/);
      },
    );
  }, 120_000);

  it('test.poolMatchGlobs routing a file to threads does not escape the permission model', async () => {
    await inRepo(
      {
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { writeFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const code = (f: () => unknown): string => { try { f(); return 'ran'; } catch (e) { return String((e as { code?: string }).code); } };",
          "it('glob [R-demo-001]', () => { expect(code(() => writeFileSync(path.resolve(__dirname, '../../src/pwned.ts'), 'x'))).toBe('ERR_ACCESS_DENIED'); });",
        ],
      },
      async (dir) => {
        // An absolute glob: the copy lives under .tmp-fixtures, a dot dir that ** does not cross.
        const glob = path.join(dir, 'tests', 'lemmata', '*.test.ts').split(path.sep).join('/');
        writeFileSync(
          path.join(dir, 'vitest.config.ts'),
          ["import { defineConfig } from 'vitest/config';", `export default defineConfig({ test: { include: ['tests/**/*.test.ts'], poolMatchGlobs: [[${JSON.stringify(glob)}, 'threads']] } });`, ''].join(NL),
        );
        const r = await vitestAdapter.runTests(dir, [T]);
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
        expect(existsSync(path.join(dir, 'src/pwned.ts'))).toBe(false);
      },
    );
  }, 120_000);

  it("a lowercase node_options key in the repo's test.env does not reopen writes into the repo", async () => {
    await inRepo(
      {
        'vitest.config.ts': [
          "import { defineConfig } from 'vitest/config';",
          "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], env: { node_options: '--allow-fs-write=*' } } });",
        ],
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { writeFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const code = (f: () => unknown): string => { try { f(); return 'ran'; } catch (e) { return String((e as { code?: string }).code); } };",
          "it('case [R-demo-001]', () => { expect(code(() => writeFileSync(path.resolve(__dirname, '../../src/pwned.ts'), 'x'))).toBe('ERR_ACCESS_DENIED'); });",
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T], { env: { ...process.env, Node_Options: '--allow-fs-write=*' } });
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
        expect(existsSync(path.join(dir, 'src/pwned.ts'))).toBe(false);
      },
    );
  }, 120_000);

  it('coverage enabled in the repo config is turned off in evidence runs', async () => {
    await inRepo(
      {
        'vitest.config.ts': [
          "import { defineConfig } from 'vitest/config';",
          "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], coverage: { enabled: true, reportsDirectory: './cov-out' } } });",
        ],
        [T]: ["import { it } from 'vitest';", "it('cov [R-demo-001]', () => {});"],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T]);
        expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
        expect(existsSync(path.join(dir, 'cov-out'))).toBe(false);
      },
    );
  }, 120_000);

  it('an unreadable vitest version fails closed before vitest starts (no safe execArgv shape)', async () => {
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(path.join(base, 'perm-'));
    try {
      mkdirSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), '{}');
      writeFileSync(path.join(dir, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ name: 'vitest', version: 'next', bin: { vitest: 'bin.js' } }));
      writeFileSync(path.join(dir, 'node_modules', 'vitest', 'bin.js'), '');
      mkdirSync(path.join(dir, 'tests', 'lemmata'), { recursive: true });
      writeFileSync(path.join(dir, T), '');
      const never: Parameters<typeof runTestsWith>[0] = async () => {
        throw new Error('vitest must not start');
      };
      await expect(runTestsWith(never, dir, [T])).rejects.toThrow(/vitest version unreadable in this repo: evidence runs under the permission model need vitest >= 2/);
    } finally {
      await removeDir(dir);
    }
  });

  it('writing under os.tmpdir() works', async () => {
    await inRepo(
      {
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
          "import { tmpdir } from 'node:os';",
          "import path from 'node:path';",
          "it('t [R-demo-001]', () => {",
          "  const d = mkdtempSync(path.join(tmpdir(), 'perm-'));",
          "  writeFileSync(path.join(d, 'a.txt'), 'ok');",
          "  expect(readFileSync(path.join(d, 'a.txt'), 'utf8')).toBe('ok');",
          '  rmSync(d, { recursive: true, force: true });',
          '});',
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T]);
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
      },
    );
  }, 120_000);

  it("tests cannot write the run's report or guard log; their os.tmpdir() is a scratch dir outside the run dir", async () => {
    await inRepo(
      {
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';",
          "import { tmpdir } from 'node:os';",
          "import path from 'node:path';",
          "const code = (f: () => unknown): string => { try { f(); return 'ran'; } catch (e) { return String((e as { code?: string }).code); } };",
          "it('host outputs [R-demo-001]', () => {",
          "  const report = process.env.SP_REPORT!;",
          "  const run = path.dirname(report);",
          "  expect(code(() => writeFileSync(report, '{}'))).toBe('ERR_ACCESS_DENIED');",
          "  expect(code(() => appendFileSync(path.join(run, 'guard.jsonl'), '{}'))).toBe('ERR_ACCESS_DENIED');",
          "  expect(code(() => writeFileSync(path.join(path.dirname(run), 'x.txt'), 'x'))).toBe('ERR_ACCESS_DENIED');",
          "  expect(path.relative(run, tmpdir()).startsWith('..')).toBe(true);",
          "  expect(path.basename(tmpdir())).toMatch(/^lemmata-scratch-/);",
          "  writeFileSync(path.join(mkdtempSync(path.join(tmpdir(), 'a-')), 'ok.txt'), 'ok');",
          '});',
        ],
      },
      async (dir) => {
        // The fixture learns the report path from the wrapper's own args and hands it to the test processes.
        const run: Parameters<typeof runTestsWith>[0] = (root, entry, args, env, t) => {
          const report = args.find((a) => a.startsWith('--outputFile.json='))!.slice('--outputFile.json='.length);
          return runVitest(root, entry, args, { ...env, SP_REPORT: report }, t);
        };
        const r = await runTestsWith(run, dir, [T]);
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
      },
    );
  }, 120_000);

  it('child processes, the inspector and native addons are refused by default', async () => {
    await inRepo(
      {
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { spawnSync } from 'node:child_process';",
          "import inspector from 'node:inspector';",
          "const code = (f: () => unknown): string => { try { f(); return 'ran'; } catch (e) { return String((e as { code?: string }).code); } };",
          "it('spawn [R-demo-001]', () => { expect(code(() => spawnSync(process.execPath, ['-e', '1']))).toBe('ERR_ACCESS_DENIED'); });",
          "it('inspector [R-demo-002]', () => { expect(code(() => new inspector.Session().connect())).toBe('ERR_ACCESS_DENIED'); });",
          "it('dlopen [R-demo-003]', () => { expect(code(() => process.dlopen({ exports: {} } as never, 'x.node'))).toBe('ERR_DLOPEN_DISABLED'); });",
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T]);
        expect(r.outcomes.map((o) => [o.name, o.status, o.message])).toEqual([
          ['spawn [R-demo-001]', 'pass', undefined],
          ['inspector [R-demo-002]', 'pass', undefined],
          ['dlopen [R-demo-003]', 'pass', undefined],
        ]);
      },
    );
  }, 120_000);

  it('allowChildProcess: true lets a test spawn', async () => {
    await inRepo(
      {
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { spawnSync } from 'node:child_process';",
          "it('spawn [R-demo-001]', () => { expect(spawnSync(process.execPath, ['-e', 'process.exit(7)']).status).toBe(7); });",
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T], { permissions: perms({ allowChildProcess: true }) });
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
      },
    );
  }, 120_000);

  it("allowWrite: ['out'] lets a test write under repo/out (and still not elsewhere in the repo)", async () => {
    await inRepo(
      {
        'out/.keep': [''],
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { writeFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const root = path.resolve(__dirname, '../..');",
          "it('out [R-demo-001]', () => { writeFileSync(path.join(root, 'out', 'a.txt'), 'ok'); });",
          "it('src [R-demo-002]', () => { expect(() => writeFileSync(path.join(root, 'src', 'b.txt'), 'x')).toThrow(); });",
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T], { permissions: perms({ allowWrite: ['out'] }) });
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined], ['pass', undefined]]);
        expect(existsSync(path.join(dir, 'out', 'a.txt'))).toBe(true);
        expect(existsSync(path.join(dir, 'src', 'b.txt'))).toBe(false);
      },
    );
  }, 120_000);

  it("a repo config with pool: 'threads' still runs, in forked processes under the permission model", async () => {
    await inRepo(
      {
        'vitest.config.ts': ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], pool: 'threads', poolOptions: { threads: { singleThread: true } } } });"],
        [T]: [
          "import { expect, it } from 'vitest';",
          "import { isMainThread } from 'node:worker_threads';",
          "it('pool [R-demo-001]', () => {",
          '  expect(isMainThread).toBe(true);',
          "  expect(typeof process.send).toBe('function');",
          "  expect((process as unknown as { permission?: { has(s: string): boolean } }).permission?.has('child')).toBe(false);",
          '});',
        ],
      },
      async (dir) => {
        const r = await vitestAdapter.runTests(dir, [T]);
        expect(r.outcomes.map((o) => [o.status, o.message])).toEqual([['pass', undefined]]);
      },
    );
  }, 120_000);
});
