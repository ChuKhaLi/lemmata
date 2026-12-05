import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { superpowersAdapter, specIdFromPath, rulePrefix, numbered } from '../../src/specs/superpowers.js';

const FIXTURE = resolve(import.meta.dirname, '../fixtures/sp-repo');

describe('superpowersAdapter', () => {
  it('lists the fixture spec with specId cover-cap and 1-based lines without \r', async () => {
    const specs = await superpowersAdapter.listSpecs(FIXTURE);
    expect(specs).toHaveLength(1);
    const s = specs[0]!;
    expect(s.path).toBe('docs/superpowers/specs/2026-01-02-cover-cap-design.md');
    expect(s.specId).toBe('cover-cap');
    expect(s.lines[0]).toBe('# Cover Cap Design');
    expect(s.lines.some((l) => l.includes('\r'))).toBe(false);
    expect(s.lines.find((l) => l.includes('at most 36 covers per call'))).toBeDefined();
  });

  it('plan links to its spec via **Spec:** header', async () => {
    const plans = await superpowersAdapter.listPlans(FIXTURE);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.path).toBe('docs/superpowers/plans/2026-01-03-cover-cap.md');
    expect(plans[0]!.specPath).toBe('docs/superpowers/specs/2026-01-02-cover-cap-design.md');
    expect(plans[0]!.lines.some((l) => l.includes('limit to 50'))).toBe(true);
  });

  it('plan without header has specPath null', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'sp-'));
    await mkdir(join(root, 'docs/superpowers/plans'), { recursive: true });
    await writeFile(join(root, 'docs/superpowers/plans/p.md'), '# Plan\n\nno header\n');
    const plans = await superpowersAdapter.listPlans(root);
    expect(plans[0]!.specPath).toBeNull();
  });

  it('missing docs/superpowers dir gives []', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sp-'));
    expect(await superpowersAdapter.listSpecs(root)).toEqual([]);
    expect(await superpowersAdapter.listPlans(root)).toEqual([]);
  });
});

describe('specIdFromPath / rulePrefix / numbered', () => {
  it('derives the spec id', () => {
    expect(specIdFromPath('docs/superpowers/specs/2026-11-13-lemmata-design.md')).toBe('lemmata');
  });
  it('throws naming the file when the id is invalid', () => {
    expect(() => specIdFromPath('docs/superpowers/specs/2026-01-01--bad-design.md')).toThrow(/-bad-design\.md/);
  });
  it('builds a rule prefix', () => {
    expect(rulePrefix('dance_v1.2')).toBe('R-dance-v1-2');
  });
  it('numbers lines', () => {
    expect(numbered(['a', 'b'])).toBe('1| a\n2| b');
  });
});
