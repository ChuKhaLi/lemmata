import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { checkSeed, seedExclude } from '../../src/seed/checks.js';
import { makePatch } from '../../src/seed/patch.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const fixture = path.resolve(__dirname, '..', 'fixtures', 'sample-app');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

const CAP = 'export function pickCovers(clips: string[]): string[] {\n  return clips.slice(0, 36);\n}\n';
const OPTS = { exts: ['.ts', '.tsx', '.js'], exclude: ['.lemmata/', 'docs/', 'tests/lemmata/'] };
const T = 120_000;

function repo(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-chk-'));
  dirs.push(root);
  for (const f of ['package.json', 'tsconfig.json', 'src']) cpSync(path.join(fixture, f), path.join(root, f), { recursive: true, filter: skipTempFiles });
  symlinkSync(path.join(fixture, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  writeFileSync(path.join(root, 'src/cap.ts'), CAP);
  writeFileSync(path.join(root, 'src/util.js'), 'export const u = 1;\n');
  for (const [p, t] of Object.entries(extra)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), t);
  }
  writeFileSync(path.join(root, '.gitignore'), 'node_modules\n.lemmata/tmp/\n');
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}
const edit = (p: string, before: string | null, after: string | null) => makePatch([{ path: p, before, after }]);
const noOverlayLeft = (root: string) => {
  const tmp = path.join(root, '.lemmata', 'tmp');
  expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
};

describe('checkSeed', () => {
  it('a clean seed inside the allowed files passes with typecheck passed', async () => {
    const root = repo();
    const patch = await edit('src/cap.ts', CAP, CAP.replace('36', '40'));
    expect(await checkSeed(root, patch, ['src/cap.ts'], OPTS)).toEqual({ ok: true, typecheck: 'passed' });
    noOverlayLeft(root);
  }, T);

  it('typechecks against opts.tsconfig, not tsconfig.json', async () => {
    const root = repo();
    cpSync(path.join(root, 'tsconfig.json'), path.join(root, 'tsconfig.api.json'));
    rmSync(path.join(root, 'tsconfig.json'));
    const patch = await edit('src/cap.ts', CAP, CAP.replace('36', '40'));
    expect(await checkSeed(root, patch, ['src/cap.ts'], OPTS)).toEqual({ ok: true, typecheck: 'skipped' });
    expect(await checkSeed(root, patch, ['src/cap.ts'], { ...OPTS, tsconfig: 'tsconfig.api.json' })).toEqual({ ok: true, typecheck: 'passed' });
  }, T);

  it('a configured but missing verify.tsconfig fails loudly, not skipped', async () => {
    const root = repo();
    const patch = await edit('src/cap.ts', CAP, CAP.replace('36', '40'));
    await expect(checkSeed(root, patch, ['src/cap.ts'], { ...OPTS, tsconfig: 'tsconfig.typo.json' })).rejects.toThrow(/no tsconfig\.typo\.json/);
    noOverlayLeft(root);
  }, T);

  it('a seed touching a file outside the allowed set fails naming it', async () => {
    const root = repo();
    const patch = await makePatch([
      { path: 'src/cap.ts', before: CAP, after: CAP.replace('36', '40') },
      { path: 'src/util.js', before: 'export const u = 1;\n', after: 'export const u = 2;\n' },
    ]);
    const r = await checkSeed(root, patch, ['src/cap.ts'], OPTS);
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : r.problems).toContain('outside the allowed files: src/util.js');
  }, T);

  it('a seed touching a test file or .lemmata/ fails', async () => {
    const root = repo({ 'src/cap.test.ts': 'export {};\n', '.lemmata/x.ts': 'export {};\n' });
    for (const p of ['src/cap.test.ts', '.lemmata/x.ts']) {
      const patch = await edit(p, 'export {};\n', 'export const z = 1;\n');
      const r = await checkSeed(root, patch, [p], OPTS);
      expect(r.ok ? [] : r.problems, p).toContain(`not a source file: ${p}`);
    }
  }, T);

  it('a seed that does not apply at HEAD fails with the git message', async () => {
    const root = repo();
    const patch = await edit('src/cap.ts', 'something else\n', 'x\n');
    const r = await checkSeed(root, patch, ['src/cap.ts'], OPTS);
    expect(r.ok ? '' : r.problems.join('\n')).toMatch(/does not apply at HEAD: .*src\/cap\.ts/);
  }, T);

  it('a seed adding a type error fails naming the file and message', async () => {
    const root = repo();
    const patch = await edit('src/cap.ts', CAP, CAP.replace('return clips.slice(0, 36);', 'return 5;'));
    const r = await checkSeed(root, patch, ['src/cap.ts'], OPTS);
    expect(r.ok ? '' : r.problems.join('\n')).toMatch(/new type error in src\/cap\.ts: .*number/);
    noOverlayLeft(root);
  }, T);

  it('an existing type error in the repo is not counted as new', async () => {
    const bad = "export const x: number = 'a';\n";
    const root = repo({ 'src/bad.ts': bad });
    const patch = await edit('src/bad.ts', bad, '// touched\n' + bad);
    expect(await checkSeed(root, patch, ['src/bad.ts'], OPTS)).toEqual({ ok: true, typecheck: 'passed' });
  }, T);

  it('a .js-only seed passes with typecheck skipped', async () => {
    const root = repo();
    const patch = await edit('src/util.js', 'export const u = 1;\n', 'export const u = 2;\n');
    expect(await checkSeed(root, patch, ['src/util.js'], OPTS)).toEqual({ ok: true, typecheck: 'skipped' });
  }, T);

  it('an empty patch fails', async () => {
    const root = repo();
    const r = await checkSeed(root, '', ['src/cap.ts'], OPTS);
    expect(r.ok ? [] : r.problems).toContain('empty patch');
  }, T);
});

describe('checkSeed sees what git sees', () => {
  it('a section without a diff --git header is still counted (outside the allowed set)', async () => {
    const root = repo();
    const ok = await edit('src/cap.ts', CAP, CAP.replace('36', '40'));
    const hidden = '--- a/src/util.js\n+++ b/src/util.js\n@@ -1 +1 @@\n-export const u = 1;\n+export const u = 2;\n';
    const r = await checkSeed(root, ok + hidden, ['src/cap.ts'], OPTS);
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : r.problems.join('\n')).toMatch(/src\/util\.js/);
  }, T);

  it('a patch creating a symlink is refused', async () => {
    const root = repo();
    const link = 'diff --git a/src/link.ts b/src/link.ts\nnew file mode 120000\n--- /dev/null\n+++ b/src/link.ts\n@@ -0,0 +1 @@\n+../../outside\n\ No newline at end of file\n';
    const r = await checkSeed(root, link, ['src/link.ts'], OPTS);
    expect(r.ok ? [] : r.problems.join('\n')).toMatch(/unsupported file mode/);
  }, T);

  it('a rename or mode change is refused', async () => {
    const root = repo();
    const rename = 'diff --git a/src/cap.ts b/src/cap2.ts\nsimilarity index 100%\nrename from src/cap.ts\nrename to src/cap2.ts\n';
    const r1 = await checkSeed(root, rename, ['src/cap.ts', 'src/cap2.ts'], OPTS);
    expect(r1.ok ? [] : r1.problems.join('\n')).toMatch(/rename|copy|mode/);
    const mode = 'diff --git a/src/cap.ts b/src/cap.ts\nold mode 100644\nnew mode 100755\n';
    const r2 = await checkSeed(root, mode, ['src/cap.ts'], OPTS);
    expect(r2.ok ? [] : r2.problems.join('\n')).toMatch(/mode/);
  }, T);
});

describe('checkSeed on a Windows-style checkout', () => {
  it('an LF seed passes when the working tree has CRLF files (core.autocrlf=true)', async () => {
    const root = repo();
    git(root, 'config', 'core.autocrlf', 'true');
    // Re-checkout so the working tree gets CRLF line endings, as Git for Windows does by default.
    rmSync(path.join(root, 'src/cap.ts'));
    git(root, 'checkout', '--', 'src/cap.ts');
    expect(require('node:fs').readFileSync(path.join(root, 'src/cap.ts'), 'utf8')).toContain('\r\n');
    const patch = await edit('src/cap.ts', CAP, CAP.replace('36', '40'));
    expect(await checkSeed(root, patch, ['src/cap.ts'], OPTS)).toEqual({ ok: true, typecheck: 'passed' });
  }, T);

  it('uncommitted edits in the working tree do not change the type-check verdict (HEAD on both sides)', async () => {
    const bad = "export const x: number = 'a';\n";
    const root = repo({ 'src/bad.ts': bad });
    // The user fixed the error locally without committing: the seed is still judged against HEAD.
    writeFileSync(path.join(root, 'src/bad.ts'), 'export const x: number = 1;\n');
    const patch = await edit('src/bad.ts', bad, '// touched\n' + bad);
    expect(await checkSeed(root, patch, ['src/bad.ts'], OPTS)).toEqual({ ok: true, typecheck: 'passed' });
  }, T);
});

describe('checkSeed keeps what the locked evidence imports', () => {
  const CAP2 = CAP + 'export const LIMIT = 36;\n';
  const EV = "import { describe, expect, it } from 'vitest';\nimport { LIMIT, pickCovers } from '../../../src/cap';\ndescribe('x', () => { it('y [R-demo-001]', () => { expect(pickCovers([]).length).toBeLessThanOrEqual(LIMIT); }); });\n";
  const OPTS_EV = { ...OPTS, evidenceDirs: ['tests/lemmata'] };

  it('a seed that removes an export a locked evidence file imports fails, naming both', async () => {
    const root = repo({ 'src/cap.ts': CAP2, 'tests/lemmata/demo/R-demo-001.test.ts': EV });
    const patch = await edit('src/cap.ts', CAP2, CAP.replace('36', '40'));
    const r = await checkSeed(root, patch, ['src/cap.ts'], OPTS_EV);
    expect(r.ok ? '' : r.problems.join('\n')).toMatch(/removes export LIMIT .*tests\/lemmata\/demo\/R-demo-001\.test\.ts/);
  }, T);

  it('a seed touching a module the evidence imports and one it does not passes (both are applied)', async () => {
    const OTHER = 'export const other = 1;\n';
    const root = repo({ 'src/cap.ts': CAP2, 'src/other.ts': OTHER, 'tests/lemmata/demo/R-demo-001.test.ts': EV });
    const patch = await makePatch([
      { path: 'src/other.ts', before: OTHER, after: 'export const other = 2;\n' },
      { path: 'src/cap.ts', before: CAP2, after: CAP2.replace('slice(0, 36)', 'slice(0, 40)') },
    ]);
    expect(await checkSeed(root, patch, ['src/cap.ts', 'src/other.ts'], OPTS_EV)).toEqual({ ok: true, typecheck: 'passed' });
  }, T);

  it('with onlyRules, a test file naming none of those rules does not block the seed (invert --spec runs only in-scope files)', async () => {
    const root = repo({ 'src/cap.ts': CAP2, 'tests/lemmata/demo/R-demo-001.test.ts': EV });
    const patch = await edit('src/cap.ts', CAP2, CAP.replace('36', '40'));
    const r = await checkSeed(root, patch, ['src/cap.ts'], { ...OPTS_EV, onlyRules: ['R-other-001'] });
    expect(r).toEqual({ ok: true, typecheck: 'passed' });
    const inScope = await checkSeed(root, patch, ['src/cap.ts'], { ...OPTS_EV, onlyRules: ['R-demo-001'] });
    expect(inScope.ok ? '' : inScope.problems.join('\n')).toMatch(/removes export LIMIT .*R-demo-001\.test\.ts/);
  }, T);

  it('with onlyRules, a helper that names no rule still blocks the seed (an in-scope test may import it)', async () => {
    const HELPER = "export { LIMIT } from '../../../../src/cap';\nimport { LIMIT as L } from '../../../../src/cap';\nexport const limit = (): number => L;\n";
    const root = repo({ 'src/cap.ts': CAP2, 'tests/lemmata/demo/helpers/cap.ts': HELPER });
    const patch = await edit('src/cap.ts', CAP2, CAP.replace('36', '40'));
    const r = await checkSeed(root, patch, ['src/cap.ts'], { ...OPTS_EV, onlyRules: ['R-other-001'] });
    expect(r.ok ? '' : r.problems.join('\n')).toMatch(/removes export LIMIT .*helpers\/cap\.ts/);
  }, T);

  it('a seed that keeps the imported exports passes', async () => {
    const root = repo({ 'src/cap.ts': CAP2, 'tests/lemmata/demo/R-demo-001.test.ts': EV });
    const patch = await edit('src/cap.ts', CAP2, CAP2.replace('slice(0, 36)', 'slice(0, 40)'));
    expect(await checkSeed(root, patch, ['src/cap.ts'], OPTS_EV)).toEqual({ ok: true, typecheck: 'passed' });
  }, T);
});

describe('checkSeed across suites', () => {
  const CAP2 = CAP + 'export const LIMIT = 36;\n';
  const WEB = "import { LIMIT } from '../../../src/cap';\nit('y [R-web-001]', () => { expect(LIMIT).toBe(36); });\n";
  const DIRS = { ...OPTS, evidenceDirs: ['tests/lemmata', 'test/web/lemmata'] };

  it('a seed removing an export a web suite evidence file imports fails, naming the web file', async () => {
    const root = repo({ 'src/cap.ts': CAP2, 'test/web/lemmata/R-web-001.spec.ts': WEB });
    const patch = await edit('src/cap.ts', CAP2, CAP.replace('36', '40'));
    const r = await checkSeed(root, patch, ['src/cap.ts'], DIRS);
    expect(r.ok ? '' : r.problems.join(' ')).toMatch(/removes export LIMIT .*test\/web\/lemmata\/R-web-001\.spec\.ts/);
  }, T);

  it('seedExclude lists every suite dir and the plain protected files, not globs', () => {
    const config = {
      evidenceDir: 'tests/lemmata',
      protected: ['vitest.config.*', 'tsconfig.spec.json', 'src/test-setup.ts'],
      verify: { tsconfig: null, witness: 'mutation' },
      suites: { web: { evidenceDir: 'test/web/lemmata/', runner: 'angular', angular: { project: null, target: 'test' }, tsconfig: 'tsconfig.spec.json', description: '' } },
    } as unknown as Parameters<typeof seedExclude>[0];
    expect(seedExclude(config)).toEqual(['.lemmata/', 'docs/', 'tests/lemmata/', 'test/web/lemmata/', 'tsconfig.spec.json', 'src/test-setup.ts']);
  });

  it('a seed editing the Angular test setup or suite tsconfig is not a source file', async () => {
    const SETUP = 'export const a = 1;\n';
    const root = repo({ 'src/test-setup.ts': SETUP, 'src/cap.ts': CAP });
    const patch = await edit('src/test-setup.ts', SETUP, 'export const a = 2;\n');
    const exclude = ['.lemmata/', 'docs/', 'tests/lemmata/', 'src/test-setup.ts'];
    const r = await checkSeed(root, patch, ['src/test-setup.ts'], { ...OPTS, exclude });
    expect(r.ok ? '' : r.problems.join(' ')).toContain('not a source file: src/test-setup.ts');
  }, T);

  it('a seed touching the suite tsconfig (the test target tsConfig, none configured) is refused through the loaded config', async () => {
    const SPEC_TS = '{ "extends": "./tsconfig.json" }\n';
    const root = repo({
      'tsconfig.unit.json': SPEC_TS,
      'angular.json': JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.unit.json' } } } } } }),
      '.lemmata/config.yaml': 'suites:\n  web:\n    evidenceDir: test/web/lemmata\n    runner: angular\n',
    });
    const config = await loadConfig(root);
    const patch = await edit('tsconfig.unit.json', SPEC_TS, '{ "extends": "./tsconfig.json", "compilerOptions": { "strict": false } }\n');
    const r = await checkSeed(root, patch, ['tsconfig.unit.json'], { exts: ['.ts', '.json'], exclude: seedExclude(config) });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.problems.join(' ')).toContain('not a source file: tsconfig.unit.json');
  }, T);
});
