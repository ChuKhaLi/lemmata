import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findWiring } from '../../src/evidence/wiring.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-wiring-'));
  dirs.push(root);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
  }
  return root;
}

describe('findWiring path safety', () => {
  it('refuses a configured file whose real path leaves the repo (junction), and secret-looking files', async () => {
    const outside = repo({ 'guide.md': 'OUTSIDE SECRET\n' });
    const root = repo({
      'docs/testing.md': 'ok\n',
      '.env': 'K=1\n',
      '.env.local': 'K=1\n',
      'certs/server.pem': 'x\n',
      'keys/deploy.key': 'x\n',
      'ssh/id_rsa': 'x\n',
    });
    const link = path.join(root, 'docs', 'out');
    symlinkSync(outside, link, 'junction');
    try {
      const refused: { path: string; reason: string }[] = [];
      const missing: string[] = [];
      const got = await findWiring(
        root,
        ['docs/testing.md', 'docs/out/guide.md', '.env', '.env.local', 'certs/server.pem', 'keys/deploy.key', 'ssh/id_rsa'],
        'tests/lemmata',
        missing,
        refused,
      );
      expect(got.map((g) => g.path)).toEqual(['docs/testing.md']);
      expect(got.map((g) => g.text).join('')).not.toContain('OUTSIDE SECRET');
      expect(missing).toEqual([]);
      expect(refused.map((r) => r.path)).toEqual(['docs/out/guide.md', '.env', '.env.local', 'certs/server.pem', 'keys/deploy.key', 'ssh/id_rsa']);
      expect(refused[0]!.reason).toMatch(/outside the repository/);
      expect(refused[1]!.reason).toMatch(/secret/);
    } finally {
      // Remove the junction itself first, so no recursive delete ever walks into its target.
      unlinkSync(link);
    }
  });

  it('refuses Windows path tricks: trailing dot or space, stream suffix, 8.3 short names', async () => {
    const root = repo({ '.env': 'K=1\n', 'docs/a.md': 'ok\n' });
    const refused: { path: string; reason: string }[] = [];
    const tricks = ['.env.', '.env ', '.env::$DATA', 'docs/a.md:secret', 'ENV~1', 'DOCS~1/a.md'];
    const got = await findWiring(root, tricks, 'tests/lemmata', [], refused);
    expect(got).toEqual([]);
    expect(refused.map((r) => r.path)).toEqual(tricks);
  });

  it('checks the real name: an in-repo symlink named like a guide that points at .env is refused', async (ctx) => {
    const root = repo({ '.env': 'API_KEY=do-not-send\n' });
    try {
      symlinkSync(path.join(root, '.env'), path.join(root, 'guide.md'), 'file');
    } catch {
      ctx.skip(); // file symlinks need Developer Mode or admin on Windows
    }
    const refused: { path: string; reason: string }[] = [];
    const got = await findWiring(root, ['guide.md'], 'tests/lemmata', [], refused);
    expect(got.map((g) => g.text).join('')).not.toContain('do-not-send');
    expect(refused.map((r) => r.path)).toEqual(['guide.md']);
  });

  it('.env.example is not treated as a secret', async () => {
    const root = repo({ '.env.example': 'K=\n' });
    const refused: { path: string; reason: string }[] = [];
    expect((await findWiring(root, ['.env.example'], 'tests/lemmata', [], refused)).map((g) => g.path)).toEqual(['.env.example']);
    expect(refused).toEqual([]);
  });
});

describe('findWiring', () => {
  it('uses the configured files', async () => {
    const root = repo({ 'a/wire.ts': 'export const a = 1;\n', 'container.ts': 'auto' });
    const got = await findWiring(root, ['a/wire.ts'], 'tests/lemmata');
    expect(got).toEqual([{ path: 'a/wire.ts', text: 'export const a = 1;\n', truncated: false }]);
  });

  it('configured empty array sends none, without auto-detection', async () => {
    const root = repo({ 'container.ts': 'auto' });
    expect(await findWiring(root, [], 'tests/lemmata')).toEqual([]);
  });

  it('auto-detects container.ts, composition-root.ts, bootstrap.ts, at most 2, sorted', async () => {
    const root = repo({
      'src/container.ts': 'c',
      'src/composition-root.ts': 'r',
      'apps/x/bootstrap.ts': 'b',
      'src/other.ts': 'o',
    });
    const got = await findWiring(root, null, 'tests/lemmata');
    expect(got.map((g) => g.path)).toEqual(['apps/x/bootstrap.ts', 'src/composition-root.ts']);
  });

  it('ignores tests, node_modules, dist and the evidence dir', async () => {
    const root = repo({
      'node_modules/p/container.ts': 'x',
      'dist/container.ts': 'x',
      'tests/lemmata/container.ts': 'x',
      'test/container.ts': 'x',
      'src/container.test.ts': 'x',
      'src/__tests__/bootstrap.ts': 'x',
      'src/real/container.ts': 'real',
    });
    const got = await findWiring(root, null, 'tests/lemmata');
    expect(got.map((g) => g.path)).toEqual(['src/real/container.ts']);
  });

  it('cuts a file longer than 400 lines and marks it truncated', async () => {
    const lines = Array.from({ length: 450 }, (_, i) => `const v${i} = ${i};`);
    const root = repo({ 'container.ts': lines.join('\n') });
    const [f] = await findWiring(root, null, 'tests/lemmata');
    expect(f!.truncated).toBe(true);
    expect(f!.text.endsWith('// ... cut after 400 lines')).toBe(true);
    expect(f!.text).toContain('const v399 = 399;');
    expect(f!.text).not.toContain('const v400 = 400;');
  });

  it('a configured file that does not exist is skipped and named in missing', async () => {
    const root = repo({ 'a.ts': 'ok' });
    const missing: string[] = [];
    const got = await findWiring(root, ['missing.ts', 'a.ts'], 'tests/lemmata', missing);
    expect(got.map((g) => g.path)).toEqual(['a.ts']);
    expect(missing).toEqual(['missing.ts']);
  });

  it('a file of exactly 400 lines with a trailing newline is sent whole, not truncated', async () => {
    const NL = String.fromCharCode(10);
    const text = Array.from({ length: 400 }, (_, i) => `const v${i} = ${i};`).join(NL) + NL;
    const root = repo({ 'container.ts': text, 'bootstrap.ts': `${text}const v400 = 400;${NL}` });
    const got = await findWiring(root, null, 'tests/lemmata');
    expect(got.find((g) => g.path === 'container.ts')).toEqual({ path: 'container.ts', text, truncated: false });
    expect(got.find((g) => g.path === 'bootstrap.ts')!.truncated).toBe(true);
  });
});
