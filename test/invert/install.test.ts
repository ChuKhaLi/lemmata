import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectInstall, runInstall } from '../../src/invert/install.js';
import { removeDir } from '../helpers/removeDir.js';

const dirs: string[] = [];
function tmp(files: string[] = []): string {
  const d = mkdtempSync(path.join(tmpdir(), 'sp-install-'));
  dirs.push(d);
  for (const f of files) writeFileSync(path.join(d, f), '');
  return d;
}
// A killed install can still hold its cwd for a while on Windows (EBUSY under load), so retry the cleanup.
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
}, 60_000);

const node = (code: string): string => `"${process.execPath}" -e "${code}"`;

describe('detectInstall', () => {
  it('prefers the configured command', () => {
    expect(detectInstall(tmp(['pnpm-lock.yaml']), 'make deps')).toBe('make deps');
  });
  it('detects pnpm', () => {
    expect(detectInstall(tmp(['pnpm-lock.yaml']), null)).toBe('pnpm install --frozen-lockfile --prefer-offline');
  });
  it('detects npm', () => {
    expect(detectInstall(tmp(['package-lock.json']), null)).toBe('npm ci');
  });
  it('detects yarn', () => {
    expect(detectInstall(tmp(['yarn.lock']), null)).toBe('yarn install --frozen-lockfile');
  });
  it('returns null without a lockfile', () => {
    expect(detectInstall(tmp(), null)).toBeNull();
  });
});

describe('runInstall', () => {
  it('succeeds on exit 0', async () => {
    expect(await runInstall(tmp(), node('process.exit(0)'), 30_000)).toEqual({ ok: true });
  });
  it('reports output on failure', async () => {
    const r = await runInstall(tmp(), node("console.error('boom');process.exit(3)"), 30_000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('boom');
  });
  it('kills on timeout', async () => {
    const r = await runInstall(tmp(), node('setTimeout(()=>{},60000)'), 500);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/timed out/);
  }, 20_000);
});
