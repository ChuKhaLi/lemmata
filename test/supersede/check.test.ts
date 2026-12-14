import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { acceptDrafts, type LockDeps } from '../../src/lock/draft.js';
import { CostMeter } from '../../src/llm/meter.js';
import { LlmError } from '../../src/llm/types.js';
import type { Rule } from '../../src/rules/schema.js';
import { saveRuleSet } from '../../src/rules/store.js';
import { superpowersAdapter } from '../../src/specs/superpowers.js';
import { checkSuperseded } from '../../src/supersede/check.js';
import { lockAccept } from '../../src/verify.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const SPEC1 = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const SPEC2 = 'docs/superpowers/specs/2026-01-04-other-design.md';
const SPEC3 = 'docs/superpowers/specs/2026-01-06-third-design.md';
const PATHS: Record<string, string> = { 'cover-cap': SPEC1, other: SPEC2, third: SPEC3 };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-check-'));
  cpSync(join(__dirname, '../fixtures/sp-repo'), root, { recursive: true, filter: skipTempFiles });
  cpSync(join(root, SPEC1), join(root, SPEC2));
  cpSync(join(root, SPEC1), join(root, SPEC3));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rule = (specId: string, n: number, o: Partial<Rule> = {}): Rule => ({
  id: `R-${specId}-00${n}`,
  statement: `${specId} rule ${n}`,
  source: { file: PATHS[specId]!, line: 18 },
  kind: 'limit',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...o,
});

async function lockAll(extra: Partial<Record<string, Rule[]>> = {}): Promise<void> {
  for (const specId of Object.keys(PATHS)) {
    await saveRuleSet(root, { spec: PATHS[specId]!, specId, rules: extra[specId] ?? [rule(specId, 1)] });
  }
  expect((await lockAccept(root)).exitCode).toBe(0);
}

const answer = (oldId: string, newIds: string[], kind = 'full') => ({ oldId, newIds, kind, reason: `${newIds.join('+')} changes ${oldId}` });
const script = {
  'supersede:other': { answers: [answer('R-cover-cap-001', ['R-other-001'])] },
  'supersede:third': { answers: [answer('R-other-001', ['R-third-001'], 'partial')] },
};
function deps(s: Record<string, unknown>, over: Partial<LockDeps> = {}): LockDeps {
  return { adapter: superpowersAdapter, extractor: fakeLlm(s), reviewers: [], skipped: [], meter: new CostMeter(root, 100), ...over };
}
const calls = (d: LockDeps) => (d.extractor as ReturnType<typeof fakeLlm>).calls;
const labels = (d: LockDeps) => calls(d).map((c) => c.label);
const userOf = (d: LockDeps, label: string) => calls(d).find((c) => c.label === label)!.user;
const draftFiles = () => (existsSync(join(root, '.lemmata/drafts')) ? readdirSync(join(root, '.lemmata/drafts')).sort() : []);
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('checkSuperseded', () => {
  it('no --spec: every locked spec against its older ones; proposals in the newer spec drafts, no rule drafts', async () => {
    await lockAll();
    const meter = new CostMeter(root, 100);
    const d = deps(script, { meter, extractor: fakeLlm(script, { meter }) });
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['supersede:other', 'supersede:third']);
    expect(userOf(d, 'supersede:other')).toContain('R-cover-cap-001');
    expect(userOf(d, 'supersede:third')).toContain('R-cover-cap-001');
    expect(userOf(d, 'supersede:third')).toContain('R-other-001');
    expect(draftFiles()).toEqual(['other.supersedes.review.md', 'other.supersedes.yaml', 'third.supersedes.review.md']);
    expect(parse(read('.lemmata/drafts/other.supersedes.yaml'))).toEqual({
      specId: 'other',
      entries: [{ rule: 'R-cover-cap-001', by: ['R-other-001'], reason: 'R-other-001 changes R-cover-cap-001' }],
    });
    const md = read('.lemmata/drafts/other.supersedes.review.md');
    expect(md).toContain('## Rules this spec replaces');
    expect(md).toContain(`R-cover-cap-001 (${SPEC1}): cover-cap rule 1`);
    expect(md).toContain(`replaced by R-other-001 (${SPEC2}): other rule 1`);
    expect(read('.lemmata/drafts/third.supersedes.review.md')).toContain('## Rules to edit by hand');
    expect(r.summary).toContain('other: 1 replaced rules proposed, 0 to edit by hand -> .lemmata/drafts/other.supersedes.yaml');
    expect(r.summary).toContain('third: 0 replaced rules proposed, 1 to edit by hand');
    expect(r.summary).toContain('lock --accept --allow-changes');
    expect(r.summary).toContain('cost: $0.02');
  });

  it('--spec X looks both ways: X against older specs, each newer spec against X only', async () => {
    await lockAll();
    const d = deps(script);
    const r = await checkSuperseded(root, d, { spec: 'other' });
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['supersede:other', 'supersede:third']);
    expect(userOf(d, 'supersede:other')).toContain('R-cover-cap-001');
    expect(userOf(d, 'supersede:third')).toContain('R-other-001');
    expect(userOf(d, 'supersede:third')).not.toContain('R-cover-cap-001');
  });

  it('--spec on the oldest spec: only each newer spec against it', async () => {
    await lockAll();
    const d = deps(script);
    expect((await checkSuperseded(root, d, { spec: 'cover-cap' })).exitCode).toBe(0);
    expect(labels(d)).toEqual(['supersede:other', 'supersede:third']);
    expect(userOf(d, 'supersede:other')).toContain('R-cover-cap-001');
    expect(userOf(d, 'supersede:third')).toContain('R-cover-cap-001');
    expect(userOf(d, 'supersede:third')).not.toContain('R-other-001');
  });

  it('--spec X with a newer spec pending: that spec is kept, not checked', async () => {
    await lockAll();
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/third.supersedes.yaml'), 'specId: third\nentries: []\n');
    const d = deps(script);
    const r = await checkSuperseded(root, d, { spec: 'cover-cap' });
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['supersede:other']);
    expect(r.summary).toContain('third: kept: .lemmata/drafts/third.supersedes.yaml pending');
    expect(read('.lemmata/drafts/third.supersedes.yaml')).toBe('specId: third\nentries: []\n');
  });

  it('--spec takes a spec path as well', async () => {
    await lockAll();
    const d = deps(script);
    expect((await checkSuperseded(root, d, { spec: SPEC3 })).exitCode).toBe(0);
    expect(labels(d)).toEqual(['supersede:third']);
  });

  it('superseded rules are neither sent as newer rules nor as candidates', async () => {
    const marker = { rules: ['R-other-001'], reason: 'r' };
    await lockAll({
      'cover-cap': [rule('cover-cap', 1), rule('cover-cap', 2, { supersededBy: marker })],
      other: [rule('other', 1), rule('other', 2, { supersededBy: { rules: ['R-third-001'], reason: 'r' } })],
    });
    const d = deps(script);
    await checkSuperseded(root, d, {});
    expect(userOf(d, 'supersede:other')).not.toContain('R-cover-cap-002');
    expect(userOf(d, 'supersede:other')).not.toContain('R-other-002');
    expect(userOf(d, 'supersede:third')).not.toContain('R-other-002');
  });

  it('spec not locked -> exit 2 naming it, no model call', async () => {
    await lockAll();
    const d = deps(script);
    const r = await checkSuperseded(root, d, { spec: 'nope' });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('"nope"');
    expect(r.summary).toContain('not locked');
    expect(labels(d)).toEqual([]);
  });

  it('nothing locked -> exit 2, no model call', async () => {
    const d = deps(script);
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('no locked rules');
    expect(labels(d)).toEqual([]);
  });

  it('locked rules tampered -> exit 2 with the lockDraft refusal, no model call', async () => {
    await lockAll();
    const f = join(root, '.lemmata/rules/other.rules.yaml');
    writeFileSync(f, read('.lemmata/rules/other.rules.yaml').replace('other rule 1', 'other rule one'));
    const d = deps(script);
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('locked rules, contracts or config changed since the last lock');
    expect(r.summary).toContain('.lemmata/rules/other.rules.yaml');
    expect(r.summary).toContain('lock --accept --allow-changes');
    expect(labels(d)).toEqual([]);
  });

  it('a failed model call: that spec review says the check did not run, the others go on, exit 1', async () => {
    await lockAll();
    const d = deps({ ...script, 'supersede:other': new LlmError('supersede:other: refused') });
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(1);
    expect(read('.lemmata/drafts/other.supersedes.review.md')).toContain('Superseded-rule check did not run: supersede:other: refused');
    expect(draftFiles()).not.toContain('other.supersedes.yaml');
    expect(labels(d)).toEqual(['supersede:other', 'supersede:third']);
    expect(r.summary).toContain('other: check did not run: supersede:other: refused');
  });

  it('cost ceiling: exit 2 naming done and not done specs, nothing more written', async () => {
    await lockAll();
    const meter = new CostMeter(root, 1);
    const d = deps(script, { meter, extractor: fakeLlm(script, { costUsd: 1, meter }) });
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('cost ceiling');
    expect(r.summary).toContain(`checked: ${SPEC2}`);
    expect(r.summary).toContain(`not done (nothing written for them): ${SPEC3}`);
    expect(draftFiles()).toEqual(['other.supersedes.review.md', 'other.supersedes.yaml']);
  });

  it('a pending .supersedes.yaml is kept, its spec is not checked again', async () => {
    await lockAll();
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/other.supersedes.yaml'), 'specId: other\nentries: []\n');
    const d = deps(script);
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['supersede:third']);
    expect(r.summary).toContain('other: kept: .lemmata/drafts/other.supersedes.yaml pending (superseded-rule check not run; delete it to check other again)');
  });

  it('nothing found: no files written, a stale review file is removed', async () => {
    await lockAll();
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/third.supersedes.review.md'), 'old\n');
    const d = deps({ 'supersede:other': { answers: [] }, 'supersede:third': { answers: [] } });
    const r = await checkSuperseded(root, d, {});
    expect(r.exitCode).toBe(0);
    expect(draftFiles()).toEqual([]);
    expect(r.summary).toContain('other: nothing replaced');
  });

  it('lock --accept --spec of the newer spec applies the entries and removes its review file', async () => {
    await lockAll();
    await checkSuperseded(root, deps(script), {});
    const r = await acceptDrafts(root, { allowChanges: true, spec: 'other' });
    expect(r.exitCode).toBe(0);
    expect(draftFiles()).toEqual(['third.supersedes.review.md']);
    expect(read('.lemmata/rules/cover-cap.rules.yaml')).toContain('supersededBy');
  });
});
