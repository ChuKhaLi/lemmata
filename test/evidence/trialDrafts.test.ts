import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDraftTrial } from '../../src/evidence/trialDrafts.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';
import { removeDir } from '../helpers/removeDir.js';

const FIXTURE = join(__dirname, '../fixtures/ev-repo');
const T = 120_000;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-td-'));
  cpSync(FIXTURE, root, { recursive: true, filter: (s) => !/node_modules/.test(s) && skipTempFiles(s) });
  symlinkSync(join(FIXTURE, 'node_modules'), join(root, 'node_modules'), 'junction');
});
afterEach(() => removeDir(root));

const test = (id: string, name: string, expected: number) => `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { pickCovers } from '../../../src/covers.js';

describe('covers', () => {
  it('${name} [${id}]', () => {
    witness('${id}');
    expect(pickCovers(Array.from({ length: 40 }, (_, i) => String(i)))).toHaveLength(${expected});
  });
});
`;
const draftDir = (spec: string) => join(root, '.lemmata/drafts/evidence', spec);
const putDraft = (spec: string, file: string, content: string) => {
  mkdirSync(draftDir(spec), { recursive: true });
  writeFileSync(join(draftDir(spec), file), content);
};

describe('runDraftTrial', () => {
  it('runs the drafts against the current code, names each failing test, and leaves the drafts and evidence dir as they were', async () => {
    putDraft('cover-cap', 'R-cover-cap-001.test.ts', test('R-cover-cap-001', 'caps at 36', 36));
    putDraft('cover-cap', 'R-cover-cap-002.test.ts', test('R-cover-cap-002', 'caps at 30', 30));
    const before = readFileSync(join(draftDir('cover-cap'), 'R-cover-cap-002.test.ts'), 'utf8');
    const r = await runDraftTrial(root, {}, {});
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('cover-cap: 1 of 2 tests pass');
    expect(r.summary).toMatch(/fail R-cover-cap-002\.test\.ts "[^"]*caps at 30[^"]*": .*expected/);
    expect(r.summary).not.toMatch(/fail R-cover-cap-001/);
    expect(readFileSync(join(draftDir('cover-cap'), 'R-cover-cap-002.test.ts'), 'utf8')).toBe(before);
    expect(existsSync(join(root, 'tests'))).toBe(false);
  }, T);

  it('every draft passing: exit 0', async () => {
    putDraft('cover-cap', 'R-cover-cap-001.test.ts', test('R-cover-cap-001', 'caps at 36', 36));
    const r = await runDraftTrial(root, {}, {});
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('cover-cap: 1 of 1 test pass');
  }, T);

  it('--spec runs only that spec; an unknown one is exit 2 naming the specs with drafts', async () => {
    putDraft('cover-cap', 'R-cover-cap-001.test.ts', test('R-cover-cap-001', 'caps at 36', 36));
    putDraft('other', 'R-other-001.test.ts', test('R-other-001', 'caps at 30', 30));
    const r = await runDraftTrial(root, {}, { spec: 'cover-cap' });
    expect(r.exitCode).toBe(0);
    expect(r.summary).not.toContain('other');
    const bad = await runDraftTrial(root, {}, { spec: 'nope' });
    expect(bad.exitCode).toBe(2);
    expect(bad.summary).toContain('nope');
    expect(bad.summary).toContain('cover-cap, other');
  }, T);

  it('no drafts: exit 0, says so, runs nothing', async () => {
    const r = await runDraftTrial(root, {}, {});
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('no evidence drafts to run');
  }, T);

  it('a spec dir with only helpers or stray files has no tests to run', async () => {
    putDraft('cover-cap', 'notes.md', 'x');
    const r = await runDraftTrial(root, {}, {});
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('cover-cap: no draft tests');
    expect(readdirSync(root).some((n) => n.startsWith('lemmata-trial-'))).toBe(false);
  }, T);
});
