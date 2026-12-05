import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadManifest, patchFile, saveManifest, seedsDir, type SeedEntry } from '../../src/seed/manifest.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmpRoot = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'lemmata-man-'));
  dirs.push(d);
  return d;
};
const entry = (id: string, over: Partial<SeedEntry> = {}): SeedEntry => ({
  id,
  commit: id.padEnd(40, '0'),
  subject: `fix ${id}`,
  files: ['src/a.ts'],
  description: 'brings back the bug',
  origin: 'ai',
  status: 'draft',
  typecheck: 'passed',
  createdAt: '2026-11-15T10:00:00.000Z',
  ...over,
});

describe('seed manifest', () => {
  it('manifest round-trips entries sorted by id', async () => {
    const root = tmpRoot();
    await saveManifest(root, [entry('bbbbbbbb'), entry('aaaaaaaa', { status: 'approved', origin: 'reverse' })]);
    const back = await loadManifest(root);
    expect(back.map((e) => e.id)).toEqual(['aaaaaaaa', 'bbbbbbbb']);
    expect(back[0]).toEqual(entry('aaaaaaaa', { status: 'approved', origin: 'reverse' }));
    expect(seedsDir(root)).toBe(path.join(root, '.lemmata', 'seeds'));
    expect(patchFile(root, 'aaaaaaaa')).toBe(path.join(root, '.lemmata', 'seeds', 'aaaaaaaa.patch'));
  });

  it('loadManifest rejects an unknown status, naming seeds.yaml and the field', async () => {
    const root = tmpRoot();
    await saveManifest(root, [entry('aaaaaaaa')]);
    const file = path.join(seedsDir(root), 'seeds.yaml');
    const { readFileSync } = await import('node:fs');
    writeFileSync(file, readFileSync(file, 'utf8').replace('status: draft', 'status: maybe'));
    await expect(loadManifest(root)).rejects.toThrow(/seeds\.yaml.*status/s);
  });

  it('loadManifest rejects a duplicate id', async () => {
    const root = tmpRoot();
    await saveManifest(root, [entry('aaaaaaaa')]);
    const file = path.join(seedsDir(root), 'seeds.yaml');
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text + text.replace(/^seeds:\s*\n/, ''));
    await expect(loadManifest(root)).rejects.toThrow(/duplicate seed id aaaaaaaa/);
  });

  it('loadManifest rejects invalid YAML naming the file', async () => {
    const root = tmpRoot();
    mkdirSync(seedsDir(root), { recursive: true });
    writeFileSync(path.join(seedsDir(root), 'seeds.yaml'), 'seeds: [\n');
    await expect(loadManifest(root)).rejects.toThrow(/seeds\.yaml/);
  });

  it('loadManifest returns [] when the file is missing', async () => {
    expect(await loadManifest(tmpRoot())).toEqual([]);
  });
});

describe('seed prompt', () => {
  it('tells the model never to remove or rename an export', async () => {
    const { SEED_SYSTEM } = await import('../../src/seed/prompt.js');
    expect(SEED_SYSTEM).toMatch(/Never remove or rename an export/);
  });
});
