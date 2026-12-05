import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { isTestPath, isSourcePath, planFilesFor, keepReadable, repoSourceFiles } from '../../src/init/files.js';
import type { SpecDoc, PlanDoc } from '../../src/specs/types.js';

const EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py'];

describe('isTestPath / isSourcePath', () => {
  it('detects test paths', () => {
    for (const p of ['a/b.test.ts', 'x.spec.tsx', 'pkg/test/x.ts', 'src/__tests__/a.ts', 'src/__snapshots__/a.ts']) expect(isTestPath(p)).toBe(true);
    for (const p of ['src/testing.ts', 'src/contest.ts']) expect(isTestPath(p)).toBe(false);
  });
  it('source = extension match and not a test', () => {
    expect(isSourcePath('src/a.ts', EXTS)).toBe(true);
    expect(isSourcePath('src/a.test.ts', EXTS)).toBe(false);
    expect(isSourcePath('docs/a.md', EXTS)).toBe(false);
  });
});

describe('planFilesFor', () => {
  const spec: SpecDoc = { path: 'docs/s.md', specId: 's', lines: ['Touches `c/v.ts` and `notapath` and `d/e.md`.'] };
  const plan: PlanDoc = {
    path: 'docs/p.md',
    specPath: 'docs/s.md',
    lines: [
      '- Create: `a/x.ts`, `a/y.ts`',
      '- Modify: `b/z.ts` (thêm migration 23), `b/w.test.ts`',
      'Create: `ignored/no-bullet.ts`',
    ],
  };
  it('collects Create/Modify paths and spec paths, sorted and deduped', () => {
    expect(planFilesFor(spec, [plan])).toEqual(['a/x.ts', 'a/y.ts', 'b/w.test.ts', 'b/z.ts', 'c/v.ts']);
  });
  it('ignores plans for another spec', () => {
    expect(planFilesFor(spec, [{ ...plan, specPath: 'other.md' }])).toEqual(['c/v.ts']);
  });
  it('ignores identifiers in backticks on Create/Modify lines (only paths with a / or an extension)', () => {
    const p: PlanDoc = {
      ...plan,
      lines: ['- Modify: `t/d/sell.ts` (thêm `CLIP_READ_PROMPT`, `onCutoutSettled`), `Dockerfile.dev`, `ok`'],
    };
    expect(planFilesFor(spec, [p])).toEqual(['Dockerfile.dev', 'c/v.ts', 't/d/sell.ts']);
  });
});

describe('keepReadable / repoSourceFiles', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'lemmata-files-'));
    for (const f of ['src/a.ts', 'src/a.test.ts', 'docs/a.md', 'node_modules/x/i.js']) {
      await mkdir(dirname(join(root, f)), { recursive: true });
      await writeFile(join(root, f), 'x');
    }
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps only existing in-repo source files and reports reasons', () => {
    const r = keepReadable(root, ['../out.ts', '/abs.ts', 'gone.ts', 'docs/a.md', 'src/a.ts', 'src/a.test.ts'], EXTS);
    expect(r.kept).toEqual(['src/a.ts']);
    expect(r.skipped.map((s) => s.reason).sort()).toEqual(['missing', 'not-source', 'not-source', 'outside-repo', 'outside-repo']);
  });

  it('non-git root: globs sources without node_modules or tests', async () => {
    expect(await repoSourceFiles(root, EXTS)).toEqual(['src/a.ts']);
  });

  it('single extension on a non-git root still finds files', async () => {
    await writeFile(join(root, 'tool.py'), 'x');
    expect(await repoSourceFiles(root, ['.py'])).toEqual(['tool.py']);
  });

  it('symlinks pointing outside the repo are skipped and not listed', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'lemmata-outside-'));
    try {
      await writeFile(join(outside, 'secret.ts'), 'secret');
      await symlink(outside, join(root, 'linkdir'), 'junction');
      expect(keepReadable(root, ['linkdir/secret.ts'], EXTS)).toEqual({
        kept: [],
        skipped: [{ path: 'linkdir/secret.ts', reason: 'outside-repo' }],
      });
      expect(await repoSourceFiles(root, EXTS)).toEqual(['src/a.ts']);
    } finally {
      await unlink(join(root, 'linkdir')).catch(() => undefined);
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('a dir named ..foo is inside the repo', async () => {
    await mkdir(join(root, '..foo'));
    await writeFile(join(root, '..foo', 'a.ts'), 'x');
    expect(keepReadable(root, ['..foo/a.ts'], EXTS).kept).toEqual(['..foo/a.ts']);
  });

  it('git root: uses git ls-files', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', 'src', 'docs'], { cwd: root });
    expect(await repoSourceFiles(root, EXTS)).toEqual(['src/a.ts']);
  });
});
