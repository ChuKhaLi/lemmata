import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makePatch, patchedContents, patchPaths } from '../../src/seed/patch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

function repo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-patch-'));
  dirs.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/a.ts'), 'export const a = 1;\nexport const keep = 2;\n');
  writeFileSync(path.join(root, 'src/c.ts'), 'export const c = 3;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

const files = [
  { path: 'src/a.ts', before: 'export const a = 1;\nexport const keep = 2;\n', after: 'export const a = 0;\nexport const keep = 2;\n' },
  { path: 'src/b.ts', before: null, after: 'export const b = 9;\n' },
  { path: 'src/c.ts', before: 'export const c = 3;\n', after: null },
];

describe('seed patches', () => {
  it('makePatch + patchedContents round-trip an edit, a new file and a deletion', async () => {
    const root = repo();
    const patch = await makePatch(files);
    expect(patchPaths(patch)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    const out = await patchedContents(root, patch, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(out.get('src/a.ts')).toBe('export const a = 0;\nexport const keep = 2;\n');
    expect(out.get('src/b.ts')).toBe('export const b = 9;\n');
    expect(out.get('src/c.ts')).toBeNull();
  });

  it('patchedContents throws when the patch does not apply at HEAD', async () => {
    const root = repo();
    const patch = await makePatch([{ path: 'src/a.ts', before: 'something else\n', after: 'x\n' }]);
    await expect(patchedContents(root, patch, ['src/a.ts'])).rejects.toThrow(/src\/a\.ts/);
  });

  it('a patch built from LF blobs applies in a checkout with core.autocrlf=true', async () => {
    const root = repo();
    const clone = mkdtempSync(path.join(tmpdir(), 'lemmata-crlf-'));
    dirs.push(clone);
    execFileSync('git', ['-c', 'core.autocrlf=true', 'clone', '-q', root, clone]);
    const patch = await makePatch(files);
    const patchPath = path.join(clone, '..', path.basename(clone) + '.patch');
    writeFileSync(patchPath, patch);
    dirs.push(patchPath);
    expect(() => git(clone, 'apply', '--check', patchPath)).not.toThrow();
  });
});

describe('seed patch paths are confined', () => {
  for (const bad of ['../x.ts', 'src/../../x.ts', '/etc/x.ts', 'C:/x.ts', 'src\\x.ts', '', 'src//x.ts', './x.ts']) {
    it(`makePatch refuses ${JSON.stringify(bad)} before writing anything`, async () => {
      await expect(makePatch([{ path: bad, before: null, after: 'x' }])).rejects.toThrow(/unsafe path/);
    });
  }
  it('patchedContents refuses an unsafe path', async () => {
    await expect(patchedContents(tmpdir(), '', ['../x.ts'])).rejects.toThrow(/unsafe path/);
  });
});

describe('patchedContents refuses links', () => {
  it('a patch creating a symlink is refused before it is applied', async () => {
    const root = repo();
    const link = 'diff --git a/src/link.ts b/src/link.ts\nnew file mode 120000\n--- /dev/null\n+++ b/src/link.ts\n@@ -0,0 +1 @@\n+../../outside\n\ No newline at end of file\n';
    await expect(patchedContents(root, link, ['src/link.ts'])).rejects.toThrow(/unsupported file mode/);
  });
});

describe('unsupported headers, as git reads them', () => {
  it('an index line with upper-case hashes and a link mode is refused', async () => {
    const { unsupportedHeaders } = await import('../../src/seed/patch.js');
    expect(unsupportedHeaders('diff --git a/src/a.ts b/src/a.ts\nindex ABCDEF0..1234ABC 120000\n').join('\n')).toMatch(/unsupported/);
  });
  it('gitSummaryProblems flags what git itself reports as a mode change, link or rename', async () => {
    const { gitSummaryProblems } = await import('../../src/seed/patch.js');
    const root = repo();
    const link = 'diff --git a/src/link.ts b/src/link.ts\nnew file mode 120000\n--- /dev/null\n+++ b/src/link.ts\n@@ -0,0 +1 @@\n+x\n';
    expect((await gitSummaryProblems(root, link)).join('\n')).toMatch(/120000/);
    const mode = 'diff --git a/src/a.ts b/src/a.ts\nold mode 100644\nnew mode 100755\n';
    expect((await gitSummaryProblems(root, mode)).join('\n')).toMatch(/mode change/);
    const plain = await makePatch([{ path: 'src/a.ts', before: 'export const a = 1;\nexport const keep = 2;\n', after: 'x\n' }]);
    expect(await gitSummaryProblems(root, plain)).toEqual([]);
  });
});

describe('seed patch paths never reach a .git directory', () => {
  for (const bad of ['.git/config', 'src/.GIT/hooks/x', '.Git/info/attributes']) {
    it(`makePatch refuses ${bad}`, async () => {
      await expect(makePatch([{ path: bad, before: null, after: 'not a git config, never executable' }])).rejects.toThrow(/unsafe path/);
    });
  }
});
