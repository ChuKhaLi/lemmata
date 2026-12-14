import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSupersedesDrafts, saveSupersedesDraft, supersedesDraftPath } from '../../src/supersede/store.js';
import { renderSupersedeSection } from '../../src/supersede/review.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-supersede-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const entry = { rule: 'R-cap-001', by: ['R-cap-v2-001'], reason: 'limit raised' };

describe('supersedes draft file', () => {
  it('names the file by specId', () => {
    expect(supersedesDraftPath(root, 'cap-v2')).toBe(join(root, '.lemmata', 'drafts', 'cap-v2.supersedes.yaml'));
  });

  it('round-trips entries, sorted by specId', async () => {
    await saveSupersedesDraft(root, 'b-spec', [entry]);
    await saveSupersedesDraft(root, 'a-spec', [{ rule: 'R-x-001', by: ['R-a-001', 'R-a-002'], reason: 'r' }]);
    const loaded = await loadSupersedesDrafts(root);
    expect(loaded).toEqual([
      { specId: 'a-spec', entries: [{ rule: 'R-x-001', by: ['R-a-001', 'R-a-002'], reason: 'r' }] },
      { specId: 'b-spec', entries: [entry] },
    ]);
  });

  it('returns [] when there is no drafts dir', async () => {
    expect(await loadSupersedesDrafts(root)).toEqual([]);
  });

  it('writes nothing for no entries and removes a stale file', async () => {
    await saveSupersedesDraft(root, 'cap-v2', []);
    expect(existsSync(supersedesDraftPath(root, 'cap-v2'))).toBe(false);
    await saveSupersedesDraft(root, 'cap-v2', [entry]);
    expect(existsSync(supersedesDraftPath(root, 'cap-v2'))).toBe(true);
    await saveSupersedesDraft(root, 'cap-v2', []);
    expect(existsSync(supersedesDraftPath(root, 'cap-v2'))).toBe(false);
  });

  it('names the file on bad YAML', async () => {
    const path = supersedesDraftPath(root, 'cap-v2');
    await mkdir(join(root, '.lemmata', 'drafts'), { recursive: true });
    await writeFile(path, 'specId: [unclosed\n', 'utf8');
    await expect(loadSupersedesDrafts(root)).rejects.toThrow(path);
  });

  it('names the file on a schema error', async () => {
    const path = supersedesDraftPath(root, 'cap-v2');
    await mkdir(join(root, '.lemmata', 'drafts'), { recursive: true });
    await writeFile(path, 'specId: cap-v2\nentries:\n  - rule: R-1\n', 'utf8');
    await expect(loadSupersedesDrafts(root)).rejects.toThrow(path);
  });

  it.each([[''], ['   ']])('names the file on an entry with an empty reason (%j)', async (reason) => {
    const path = supersedesDraftPath(root, 'cap-v2');
    await mkdir(join(root, '.lemmata', 'drafts'), { recursive: true });
    await writeFile(path, `specId: cap-v2\nentries:\n  - rule: R-cap-001\n    by: [R-cap-v2-001]\n    reason: '${reason}'\n`, 'utf8');
    await expect(loadSupersedesDrafts(root)).rejects.toThrow(path);
  });

  it('rejects a specId that differs from the file name', async () => {
    const path = supersedesDraftPath(root, 'cap-v2');
    await saveSupersedesDraft(root, 'other', [entry]);
    await writeFile(path, await readFile(supersedesDraftPath(root, 'other'), 'utf8'), 'utf8');
    await expect(loadSupersedesDrafts(root)).rejects.toThrow(path);
  });
});

describe('renderSupersedeSection', () => {
  const statements = new Map([
    ['R-cap-001', { statement: 'Covers must be at most 36 per call', specPath: 'specs/2026-01-02-cap-design.md' }],
    ['R-cap-v2-001', { statement: 'Covers must be at most 50 per call', specPath: 'specs/2026-02-01-cap-v2-design.md' }],
    ['R-cap-002', { statement: 'Refunds never exceed payment', specPath: 'specs/2026-01-02-cap-design.md' }],
  ]);

  it('lists old and new statements with spec paths and how to confirm', () => {
    const text = renderSupersedeSection('cap-v2', [entry], [], statements).join('\n');
    expect(text).toContain('## Rules this spec replaces');
    expect(text).toContain('R-cap-001');
    expect(text).toContain('Covers must be at most 36 per call');
    expect(text).toContain('specs/2026-01-02-cap-design.md');
    expect(text).toContain('R-cap-v2-001');
    expect(text).toContain('Covers must be at most 50 per call');
    expect(text).toContain('specs/2026-02-01-cap-v2-design.md');
    expect(text).toContain('limit raised');
    expect(text).toContain(
      'Keep an entry in .lemmata/drafts/cap-v2.supersedes.yaml to confirm it, delete it to reject it; accepting needs --allow-changes.',
    );
  });

  it('lists partial notes under their own heading', () => {
    const text = renderSupersedeSection('cap-v2', [], [{ rule: 'R-cap-002', by: ['R-cap-v2-001'], reason: 'only half covered' }], statements).join('\n');
    expect(text).toContain('## Rules to edit by hand');
    expect(text).toContain('R-cap-002');
    expect(text).toContain('only half covered');
    expect(text).not.toContain('## Rules this spec replaces');
    expect(text).not.toContain('Keep an entry');
  });

  it('says when the check did not run', () => {
    const lines = renderSupersedeSection('cap-v2', [], [], statements, 'model unavailable');
    expect(lines.join('\n')).toContain('Superseded-rule check did not run: model unavailable');
  });

  it('is empty when there is nothing to say', () => {
    expect(renderSupersedeSection('cap-v2', [], [], statements)).toEqual([]);
  });
});
