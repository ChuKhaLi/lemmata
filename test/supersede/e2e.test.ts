import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { acceptDrafts, lockDraft, type LockDeps } from '../../src/lock/draft.js';
import { CostMeter } from '../../src/llm/meter.js';
import { loadRuleSets } from '../../src/rules/store.js';
import { superpowersAdapter } from '../../src/specs/superpowers.js';
import { lockAccept, verify } from '../../src/verify.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';
import { removeDir } from '../helpers/removeDir.js';

const FIXTURE = join(__dirname, '../fixtures/ev-repo');
const OLD_SPEC = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const NEW_SPEC = 'docs/superpowers/specs/2026-01-04-other-design.md';
const T = 240_000;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-sup-'));
  cpSync(FIXTURE, root, { recursive: true, filter: (s) => !/node_modules/.test(s) && skipTempFiles(s) });
  symlinkSync(join(FIXTURE, 'node_modules'), join(root, 'node_modules'), 'junction');
});
afterEach(() => removeDir(root));

const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const extracted = (statement: string, quote: string) => ({
  rules: [{ existingId: null, statement, quote, line: 18, kind: 'behavior', criticality: 'normal', witness: 'a request with 40 covers', vague: [] }],
});
const deps = (script: Record<string, unknown>): LockDeps => ({
  adapter: superpowersAdapter,
  extractor: fakeLlm(script),
  reviewers: [fakeLlm(script)],
  skipped: [],
  meter: new CostMeter(root, 100),
});
const evidence = (id: string, expected: number) => `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { pickCovers } from '../../src/covers.js';

describe('covers', () => {
  it('caps the batch [${id}]', () => {
    witness('${id}');
    expect(pickCovers(Array.from({ length: 40 }, (_, i) => String(i)))).toHaveLength(${expected});
  });
});
`;

describe('superseded rules: lock to verify', () => {
  it('a newer spec replaces one rule; the old rule is marked, its evidence file is not run, the report lists it', async () => {
    // Normal rules block too, so a failing evidence file turns verify red (exit 1).
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(join(root, '.lemmata/config.yaml'), 'blockOn: [money, security, data-loss, normal]\n');
    // Lock the older spec alone.
    const first = await lockDraft(root, deps({
      'extract:cover-cap': extracted('The covers endpoint must create at most 36 covers per call', 'creates at most 36 covers per call'),
      'review:cover-cap:anthropic': { findings: [] },
    }), {});
    expect(first.exitCode).toBe(0);
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);

    // A newer spec changes that rule.
    writeFileSync(
      join(root, NEW_SPEC),
      read(OLD_SPEC).replace('Date: 2026-01-02', 'Date: 2026-01-04').replace('at most 36 covers per call', 'at most 30 covers per call'),
    );
    const d = deps({
      'extract:other': extracted('The covers endpoint must create at most 30 covers per call', 'creates at most 30 covers per call'),
      'review:other:anthropic': { findings: [] },
      'supersede:other': { answers: [{ oldId: 'R-cover-cap-001', newIds: ['R-other-001'], kind: 'full', reason: 'the cap is now 30' }] },
    });
    const second = await lockDraft(root, d, { spec: NEW_SPEC });
    expect(second.exitCode).toBe(0);
    expect(parse(read('.lemmata/drafts/other.supersedes.yaml'))).toEqual({
      specId: 'other',
      entries: [{ rule: 'R-cover-cap-001', by: ['R-other-001'], reason: 'the cap is now 30' }],
    });

    // Positive control: accept the newer spec's rules with the supersede entry held back. The old evidence is stale
    // (expects 99, the code gives 36): while the old rule is active it is run and fails verify.
    const held = join(root, 'held.supersedes.yaml');
    renameSync(join(root, '.lemmata/drafts/other.supersedes.yaml'), held);
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    mkdirSync(join(root, 'tests/lemmata'), { recursive: true });
    writeFileSync(join(root, 'tests/lemmata/R-cover-cap-001.test.ts'), evidence('R-cover-cap-001', 99));
    writeFileSync(join(root, 'tests/lemmata/R-other-001.test.ts'), evidence('R-other-001', 36));
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const red = await verify(root, undefined, { mutation: false });
    expect(red.exitCode).toBe(1);
    expect(red.summary).not.toContain('superseded');
    expect(red.summary).toContain('cover-cap: 🔴 1 🟡 0 🟢 0');
    expect(read('.lemmata/reports/cover-cap.md')).toMatch(/\| R-cover-cap-001 \|[^\n]*🔴 red \| test-failed \|/);
    expect(read('.lemmata/reports/cover-cap.md')).toContain('R-cover-cap-001.test.ts — covers caps the batch [R-cover-cap-001] — fail');

    // Now confirm the supersede: the same files, and verify passes.
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    renameSync(held, join(root, '.lemmata/drafts/other.supersedes.yaml'));
    const accepted = await acceptDrafts(root, { allowChanges: true });
    expect(accepted.exitCode).toBe(0);
    const sets = await loadRuleSets(root);
    const oldRule = sets.find((s) => s.specId === 'cover-cap')!.rules[0]!;
    expect(oldRule.supersededBy).toEqual({ rules: ['R-other-001'], reason: 'the cap is now 30' });
    expect(sets.find((s) => s.specId === 'other')!.rules[0]!.supersededBy).toBeUndefined();

    const v = await verify(root, undefined, { mutation: false });
    expect(v.summary).toContain("1 superseded");
    expect(v.exitCode).toBe(0);
    const report = read('.lemmata/reports/cover-cap.md');
    expect(report).toContain('## Superseded');
    expect(report).toContain('- R-cover-cap-001 — superseded by R-other-001: the cap is now 30');
    expect(existsSync(join(root, '.lemmata/reports/other.md'))).toBe(true);
    expect(read('.lemmata/reports/other.md')).not.toContain('## Superseded');
  }, T);
});
