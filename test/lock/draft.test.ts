import { cpSync, existsSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { acceptDrafts, lockDraft, type LockDeps } from '../../src/lock/draft.js';
import { CostMeter } from '../../src/llm/meter.js';
import { LlmError } from '../../src/llm/types.js';
import { RuleSetSchema, type Rule, type RuleSet } from '../../src/rules/schema.js';
import { lockedReference } from '../../src/conformance/reference.js';
import { CaseFileSchema } from '../../src/conformance/schema.js';
import { loadRuleSets, saveRuleSet } from '../../src/rules/store.js';
import { activeRules, supersedeState } from '../../src/rules/supersede.js';
import { superpowersAdapter } from '../../src/specs/superpowers.js';
import { lockAccept, verify } from '../../src/verify.js';
import { expandProbes } from '../../src/conformance/probes.js';
import { loadConfig } from '../../src/config.js';
import { checkLock } from '../../src/lock/lock.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

vi.mock('../../src/verify.js', async (orig) => {
  const real = await orig<typeof import('../../src/verify.js')>();
  return { ...real, lockAccept: vi.fn(real.lockAccept) };
});

const SPEC = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const SPEC2 = 'docs/superpowers/specs/2026-01-04-other-design.md';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-draft-'));
  cpSync(join(__dirname, '../fixtures/sp-repo'), root, { recursive: true, filter: skipTempFiles });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const out = (o: Record<string, unknown> = {}) => ({
  existingId: null,
  statement: 'The covers endpoint must create at most 36 covers per call',
  quote: 'creates at most 36 covers per call',
  line: 18,
  kind: 'limit',
  criticality: 'normal',
  witness: 'a request with 37 covers',
  vague: [],
  ...o,
});
const extracted = (o: Record<string, unknown> = {}) => ({ rules: [out(o)] });
const vagueCap = extracted({ vague: [{ phrase: 'fail fast', question: 'within how many ms?' }] });
const noFindings = { findings: [] };

function deps(script: Record<string, unknown>, over: Partial<LockDeps> = {}): LockDeps {
  return {
    adapter: superpowersAdapter,
    extractor: fakeLlm(script),
    reviewers: [fakeLlm(script)],
    skipped: [],
    meter: new CostMeter(root, 100),
    ...over,
  };
}
const ok = { 'extract:cover-cap': vagueCap, 'review:cover-cap:anthropic': noFindings };
const draftFiles = () =>
  existsSync(join(root, '.lemmata/drafts')) ? readdirSync(join(root, '.lemmata/drafts')).sort() : [];
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('lockDraft', () => {
  it('writes draft yaml and review md for each spec; exit 0', async () => {
    const r = await lockDraft(root, deps(ok), {});
    expect(r.exitCode).toBe(0);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
    const set = RuleSetSchema.parse(parse(read('.lemmata/drafts/cover-cap.rules.yaml')));
    expect(set.rules).toHaveLength(1);
    expect(set.rules[0]!.pinned).toEqual({ 'fail fast': 'TODO' });
    expect(r.summary).toContain('cover-cap');
    expect(existsSync(join(root, '.lemmata/rules'))).toBe(false);
  });

  it('review md lists TODO pins with spec file:line', async () => {
    await lockDraft(root, deps(ok), {});
    const md = read('.lemmata/drafts/cover-cap.review.md');
    expect(md).toContain('Pin these');
    expect(md).toContain('R-cover-cap-001');
    expect(md).toContain('fail fast');
    expect(md).toContain('within how many ms?');
    expect(md).toContain(`${SPEC}:18`);
    expect(md).toMatch(/1 rules? · 1 need a number · 0 rejected · cost \$\d+\.\d\d/);
    expect(md).not.toContain('Skipped');
    expect(md).not.toContain('Reviewer findings');
    expect(md).not.toContain('No evidence will be written');
  });

  it('review md lists external-contract and global rules as getting no evidence', async () => {
    const script = {
      'extract:cover-cap': {
        rules: [
          out(),
          out({ statement: 'POST /groups must return { code }', quote: 'A single call to the covers endpoint', kind: 'external-contract' }),
          out({ statement: 'Groups must stay behind a flag', quote: 'A single call to the covers endpoint', kind: 'global' }),
        ],
      },
      'review:cover-cap:anthropic': noFindings,
    };
    await lockDraft(root, deps(script), {});
    const md = read('.lemmata/drafts/cover-cap.review.md');
    expect(md).toContain('## No evidence will be written');
    expect(md).toMatch(/- R-cover-cap-002 \(external-contract\): POST \/groups must return \{ code \}/);
    expect(md).toMatch(/- R-cover-cap-003 \(global\): Groups must stay behind a flag/);
    expect(md).not.toMatch(/- R-cover-cap-001 \(/);
    expect(md).toMatch(/change the kind to "behavior"/);
  });

  it('review md lists rules of a non-main suite under a Suite section', async () => {
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(
      join(root, 'angular.json'),
      JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json' } } } } } }),
    );
    writeFileSync(
      join(root, '.lemmata/config.yaml'),
      'suites:\n  web:\n    evidenceDir: test/web/lemmata\n    runner: angular\n    description: browser rules\n',
    );
    const script = {
      'extract:cover-cap': {
        rules: [out(), out({ statement: 'The form must show an error', quote: 'A single call to the covers endpoint', suite: 'web' })],
      },
      'review:cover-cap:anthropic': noFindings,
    };
    const res = await lockDraft(root, deps(script), {});
    expect(res.summary).not.toContain('lemmata:');
    const md = read('.lemmata/drafts/cover-cap.review.md');
    expect(md).toContain('## Suite: web');
    expect(md).toMatch(/- R-cover-cap-002: The form must show an error/);
    expect(md).not.toMatch(/- R-cover-cap-001:/);
    expect(read('.lemmata/drafts/cover-cap.rules.yaml')).toContain('suite: web');
  });

  it('review md lists reviewer findings, rejected quotes, dropped ids and skipped reviewers', async () => {
    const old: Rule = {
      id: 'R-cover-cap-009',
      statement: 'old',
      source: { file: SPEC, line: 1 },
      kind: 'limit',
      criticality: 'normal',
      pinned: {},
      target_level: 'L2',
      witness: null,
    };
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [old] });
    const script = {
      'extract:cover-cap': { rules: [out(), out({ statement: 'bogus', quote: 'not in the spec', line: 7 })] },
      'review:cover-cap:anthropic': {
        findings: [
          {
            ruleId: null,
            problem: 'missing',
            detail: 'refund cap not covered',
            line: 28,
            quote: 'A refund must never exceed the amount the customer actually paid',
          },
          { ruleId: null, problem: 'missing', detail: 'invented gap', line: 3, quote: 'a sentence this spec never says' },
        ],
      },
    };
    await lockDraft(root, deps(script, { skipped: ['cross-vendor review skipped: GEMINI_API_KEY not set'] }), {});
    const md = read('.lemmata/drafts/cover-cap.review.md');
    expect(md).toContain('Reviewer findings');
    expect(md).toContain('missing');
    expect(md).toContain('missing (line 28) - refund cap not covered');
    expect(md).toContain('missing (line unverified) - invented gap');
    expect(md).not.toContain('(line 3)');
    expect(md).toContain('Rejected by quote check');
    expect(md).toContain('model cited line 7 (quote not found)');
    expect(md).toContain('Dropped from locked rules');
    expect(md).toContain('R-cover-cap-009');
    expect(md).toContain('Skipped');
    expect(md).toContain('GEMINI_API_KEY');
    expect(md).toMatch(/⚠ 1 reviewer\(s\) skipped/);
  });

  it('LlmError from extractor -> exit 2, no files under .lemmata/drafts', async () => {
    const script = { 'extract:cover-cap': new LlmError('extract:cover-cap: refused') };
    const r = await lockDraft(root, deps(script), {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('refused');
    expect(draftFiles()).toEqual([]);
  });

  it('a failure in review writes nothing for that spec', async () => {
    const script = { 'extract:cover-cap': extracted(), 'review:cover-cap:anthropic': new Error('boom') };
    await expect(lockDraft(root, deps(script), {})).rejects.toThrow('boom');
    expect(draftFiles()).toEqual([]);
  });

  it('cost ceiling after spec 1 of 2 -> exit 2, first draft kept, second named unfinished, costs logged', async () => {
    cpSync(join(root, SPEC), join(root, SPEC2));
    const meter = new CostMeter(root, 1.5);
    const script = {
      'extract:cover-cap': extracted(),
      'review:cover-cap:anthropic': noFindings,
      'extract:other': extracted(),
      'review:other:anthropic': noFindings,
    };
    const d = deps(script, {
      meter,
      extractor: fakeLlm(script, { costUsd: 1, meter }),
      reviewers: [fakeLlm(script, { costUsd: 1, meter })],
    });
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
    expect(r.summary).toContain('cost ceiling');
    const notDone = r.summary.split('\n').filter((l) => l.includes('not done'));
    expect(notDone.join('\n')).toContain(SPEC2);
    expect(notDone.join('\n')).not.toContain('cover-cap-design');
    expect(read('.lemmata/costs.jsonl').trim().split('\n')).toHaveLength(2);
  });

  it('--spec limits to one spec; unknown --spec -> exit 2', async () => {
    cpSync(join(root, SPEC), join(root, SPEC2));
    const one = await lockDraft(root, deps(ok), { spec: SPEC });
    expect(one.exitCode).toBe(0);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
    rmSync(join(root, '.lemmata'), { recursive: true });
    const bad = await lockDraft(root, deps(ok), { spec: 'docs/nope.md' });
    expect(bad.exitCode).toBe(2);
    expect(bad.summary).toContain('docs/nope.md');
    expect(draftFiles()).toEqual([]);
  });

  it('reviewer failing at runtime -> warning line in review md and summary', async () => {
    const script = { 'extract:cover-cap': extracted(), 'review:cover-cap:anthropic': new LlmError('review:cover-cap:anthropic: refused') };
    const r = await lockDraft(root, deps(script), {});
    expect(r.exitCode).toBe(0);
    expect(read('.lemmata/drafts/cover-cap.review.md')).toMatch(/⚠ 1 reviewer[(]s[)] skipped/);
    expect(r.summary).toContain('skipped');
    expect(r.summary).toContain('refused');
  });

  it('existing draft is kept: no LLM call for that spec, summary says so', async () => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), 'human pins\n');
    const d = deps({});
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(0);
    expect((d.extractor as ReturnType<typeof fakeLlm>).calls).toHaveLength(0);
    expect(r.summary).toContain('draft kept: .lemmata/drafts/cover-cap.rules.yaml (delete it to re-draft)');
    expect(read('.lemmata/drafts/cover-cap.rules.yaml')).toBe('human pins\n');
  });

  it('LLM failure on spec 1 lists a later spec whose draft exists as kept, never as not done', async () => {
    cpSync(join(root, SPEC), join(root, SPEC2));
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/other.rules.yaml'), 'human pins\n');
    const r = await lockDraft(root, deps({ 'extract:cover-cap': new LlmError('extract:cover-cap: refused') }), {});
    expect(r.exitCode).toBe(2);
    const lines = r.summary.split('\n');
    expect(lines.filter((l) => l.includes('not done')).join('\n')).not.toContain(SPEC2);
    expect(lines.filter((l) => l.includes('not done')).join('\n')).toContain(SPEC);
    expect(lines.filter((l) => l.includes('draft kept')).join('\n')).toContain(SPEC2);
  });

  it('two specs mapping to the same rule prefix -> exit 2 before any LLM call', async () => {
    const dot = 'docs/superpowers/specs/2026-01-05-cover.cap-design.md';
    cpSync(join(root, SPEC), join(root, dot));
    const d = deps(ok);
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap');
    expect(r.summary).toContain(SPEC);
    expect(r.summary).toContain(dot);
    expect((d.extractor as ReturnType<typeof fakeLlm>).calls).toHaveLength(0);
    expect(draftFiles()).toEqual([]);
  });

  it('review md shows old -> new for a re-extracted rule whose guarded fields changed', async () => {
    const locked: Rule = {
      id: 'R-cover-cap-001',
      statement: 'The covers endpoint must create at most 36 covers per call',
      source: { file: SPEC, line: 18 },
      kind: 'limit',
      criticality: 'money',
      pinned: {},
      target_level: 'L3',
      witness: null,
    };
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [locked] });
    const script = {
      'extract:cover-cap': extracted({ existingId: 'R-cover-cap-001', criticality: 'normal' }),
      'review:cover-cap:anthropic': noFindings,
    };
    await lockDraft(root, deps(script), {});
    const md = read('.lemmata/drafts/cover-cap.review.md');
    expect(md).toContain('Changed from locked rules');
    expect(md).toContain('R-cover-cap-001');
    expect(md).toContain('criticality: money → normal');
    expect(md).not.toContain('statement:');
  });

  it('rules tampered after the lock -> exit 2 naming the file, zero LLM calls', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1, { pinned: { max: 36 } })] });
    expect((await lockAccept(root)).exitCode).toBe(0);
    const f = join(root, '.lemmata/rules/cover-cap.rules.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('max: 36', 'max: 99'));
    const d = deps(ok);
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/rules/cover-cap.rules.yaml');
    expect(r.summary).toContain('lock --accept --allow-changes');
    expect((d.extractor as ReturnType<typeof fakeLlm>).calls).toHaveLength(0);
    expect(draftFiles()).toEqual([]);
  });

  it('no specs found -> exit 2', async () => {
    rmSync(join(root, 'docs'), { recursive: true });
    const r = await lockDraft(root, deps(ok), {});
    expect(r.exitCode).toBe(2);
  });
});

describe('lockDraft: superseded rules', () => {
  const replaces = (o: Record<string, unknown> = {}) => ({
    answers: [{ oldId: 'R-cover-cap-001', newIds: ['R-other-001'], kind: 'full', reason: 'the newer spec sets the cap', ...o }],
  });
  const both = {
    'extract:cover-cap': extracted(),
    'review:cover-cap:anthropic': noFindings,
    'extract:other': extracted(),
    'review:other:anthropic': noFindings,
    'supersede:other': replaces(),
  };
  const labels = (d: LockDeps) => (d.extractor as ReturnType<typeof fakeLlm>).calls.map((c) => c.label);
  beforeEach(() => cpSync(join(root, SPEC), join(root, SPEC2)));

  it('first lock drafts oldest first and proposes the older spec rules the newer one replaces', async () => {
    const reversed = { ...superpowersAdapter, listSpecs: async (r: string) => (await superpowersAdapter.listSpecs(r)).reverse() };
    const d = deps(both, { adapter: reversed });
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['extract:cover-cap', 'extract:other', 'supersede:other']);
    const call = (d.extractor as ReturnType<typeof fakeLlm>).calls[2]!;
    expect(call.user).toContain('R-cover-cap-001');
    expect(parse(read('.lemmata/drafts/other.supersedes.yaml'))).toEqual({
      specId: 'other',
      entries: [{ rule: 'R-cover-cap-001', by: ['R-other-001'], reason: 'the newer spec sets the cap' }],
    });
    const md = read('.lemmata/drafts/other.review.md');
    expect(md).toContain('## Rules this spec replaces');
    expect(md).toContain(`R-cover-cap-001 (${SPEC})`);
    expect(md).toContain(`replaced by R-other-001 (${SPEC2})`);
    expect(draftFiles()).not.toContain('cover-cap.supersedes.yaml');
    expect(read('.lemmata/drafts/cover-cap.review.md')).not.toContain('Rules this spec replaces');
  });

  it('oldest spec: no detection call', async () => {
    const d = deps(both);
    await lockDraft(root, d, {});
    expect(labels(d).filter((l) => l.startsWith('supersede:'))).toEqual(['supersede:other']);
  });

  it('summary line gains the count of replaced rules proposed', async () => {
    const r = await lockDraft(root, deps(both), {});
    expect(r.summary).toContain('other: 1 rules, 0 need a number, 1 replaced rules proposed -> .lemmata/drafts/other.rules.yaml');
    expect(r.summary).toContain('cover-cap: 1 rules, 0 need a number -> .lemmata/drafts/cover-cap.rules.yaml');
  });

  it('a partial answer and model problems show in the review, with no supersedes file', async () => {
    const script = { ...both, 'supersede:other': { answers: [replaces({ kind: 'partial' }).answers[0], replaces({ oldId: 'R-ghost-001' }).answers[0]] } };
    await lockDraft(root, deps(script), {});
    const md = read('.lemmata/drafts/other.review.md');
    expect(md).toContain('## Rules to edit by hand');
    expect(md).not.toContain('## Rules this spec replaces');
    expect(md).toMatch(/## Problems[\s\S]*R-ghost-001/);
    expect(draftFiles()).not.toContain('other.supersedes.yaml');
  });

  it('--spec on the newer spec: candidates are the locked older rules, never a superseded one', async () => {
    await saveRuleSet(root, {
      spec: SPEC,
      specId: 'cover-cap',
      rules: [rule(1, { statement: 'Covers are capped at 36' }), rule(2, { statement: 'Old dead rule', supersededBy: { rules: ['R-cover-cap-001'], reason: 'r' } })],
    });
    const d = deps(both);
    const r = await lockDraft(root, d, { spec: SPEC2 });
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['extract:other', 'supersede:other']);
    const call = (d.extractor as ReturnType<typeof fakeLlm>).calls[1]!;
    expect(call.user).toContain('Covers are capped at 36');
    expect(call.user).not.toContain('R-cover-cap-002');
    expect(read('.lemmata/drafts/other.review.md')).toContain('R-cover-cap-001 (' + SPEC + '): Covers are capped at 36');
  });

  it('a drafted older spec replaces its locked version as candidate', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1, { statement: 'Locked statement' })] });
    const d = deps(both);
    await lockDraft(root, d, {});
    const call = (d.extractor as ReturnType<typeof fakeLlm>).calls.find((c) => c.label === 'supersede:other')!;
    expect(call.user).not.toContain('Locked statement');
    expect(call.user).toContain('The covers endpoint must create at most 36 covers per call');
  });

  it('a pending .supersedes.yaml with hand edits survives a plain lock byte-for-byte; no check for its spec', async () => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    const yaml = 'specId: other\nentries:\n  - rule: R-cover-cap-001\n    by: [R-other-001]\n    reason: kept by hand # edited\n';
    writeFileSync(join(root, '.lemmata/drafts/other.supersedes.yaml'), yaml);
    writeFileSync(join(root, '.lemmata/drafts/other.supersedes.review.md'), '# earlier check\n');
    const d = deps(both);
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toEqual(['extract:cover-cap', 'extract:other']);
    expect(read('.lemmata/drafts/other.supersedes.yaml')).toBe(yaml);
    expect(read('.lemmata/drafts/other.supersedes.review.md')).toBe('# earlier check\n');
    expect(draftFiles()).toContain('other.rules.yaml');
    const msg = 'kept: .lemmata/drafts/other.supersedes.yaml pending (superseded-rule check not run; delete it to check other again)';
    expect(r.summary).toContain(msg);
    expect(read('.lemmata/drafts/other.review.md')).toContain(msg);
  });

  it('a fresh check removes a stale .supersedes.review.md left with no .supersedes.yaml', async () => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/other.supersedes.review.md'), '# earlier check: edit by hand only\n');
    const d = deps(both);
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(0);
    expect(labels(d)).toContain('supersede:other');
    expect(draftFiles()).not.toContain('other.supersedes.review.md');
    expect(read('.lemmata/drafts/other.review.md')).toContain('## Rules this spec replaces');
  });

  it('a fresh check that did not run (LlmError) keeps an earlier .supersedes.review.md', async () => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/other.supersedes.review.md'), '# earlier check: edit by hand only\n');
    const r = await lockDraft(root, deps({ ...both, 'supersede:other': new LlmError('supersede:other: refused') }), {});
    expect(r.exitCode).toBe(0);
    expect(read('.lemmata/drafts/other.supersedes.review.md')).toBe('# earlier check: edit by hand only\n');
  });

  it('detection LlmError: exit 0, drafts written, review and summary say the check did not run', async () => {
    const r = await lockDraft(root, deps({ ...both, 'supersede:other': new LlmError('supersede:other: refused') }), {});
    expect(r.exitCode).toBe(0);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml', 'other.review.md', 'other.rules.yaml']);
    expect(read('.lemmata/drafts/other.review.md')).toContain('Superseded-rule check did not run: supersede:other: refused');
    expect(r.summary).toContain('other: 1 rules, 0 need a number -> .lemmata/drafts/other.rules.yaml\n  superseded-rule check did not run: supersede:other: refused\n');
  });

  it('the review tells which .supersedes.yaml to edit', async () => {
    await lockDraft(root, deps(both), {});
    expect(read('.lemmata/drafts/other.review.md')).toContain('Keep an entry in .lemmata/drafts/other.supersedes.yaml to confirm it');
  });

  it('a locked older rule whose marker dangles is sent as a candidate', async () => {
    await saveRuleSet(root, {
      spec: SPEC,
      specId: 'cover-cap',
      rules: [rule(1), rule(2, { statement: 'Dangling rule', supersededBy: { rules: ['R-gone-001'], reason: 'r' } })],
    });
    const d = deps(both);
    await lockDraft(root, d, { spec: SPEC2 });
    const call = (d.extractor as ReturnType<typeof fakeLlm>).calls.find((c) => c.label === 'supersede:other')!;
    expect(call.user).toContain('R-cover-cap-002: Dangling rule');
  });

  it('a drafted rule that is itself superseded is not sent as a newer rule', async () => {
    const LATER = 'docs/superpowers/specs/2026-02-01-later-design.md';
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1)] });
    await saveRuleSet(root, {
      spec: SPEC2,
      specId: 'other',
      rules: [rule(1, { id: 'R-other-001', source: { file: SPEC2, line: 18 }, supersededBy: { rules: ['R-later-001'], reason: 'r' } })],
    });
    await saveRuleSet(root, { spec: LATER, specId: 'later', rules: [rule(1, { id: 'R-later-001', source: { file: LATER, line: 1 } })] });
    const d = deps({ ...both, 'extract:other': extracted({ existingId: 'R-other-001' }) });
    const r = await lockDraft(root, d, { spec: SPEC2 });
    expect(r.exitCode).toBe(0);
    expect((parse(read('.lemmata/drafts/other.rules.yaml')) as RuleSet).rules[0]!.supersededBy).toEqual({ rules: ['R-later-001'], reason: 'r' });
    expect(labels(d)).toEqual(['extract:other']);
  });

  it('detection hits the cost ceiling: exit 2 with done / not done lines like an extraction ceiling', async () => {
    const meter = new CostMeter(root, 3.5);
    const d = deps(both, { meter, extractor: fakeLlm(both, { costUsd: 1, meter }), reviewers: [fakeLlm(both, { costUsd: 1, meter })] });
    const r = await lockDraft(root, d, {});
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('cost ceiling');
    expect(r.summary).toContain(`drafts written: ${SPEC}`);
    expect(r.summary).toContain(`not done (nothing written for them): ${SPEC2}`);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
  });
});

const rule = (n: number, o: Partial<Rule> = {}): Rule => ({
  id: `R-cover-cap-00${n}`,
  statement: `rule ${n}`,
  source: { file: SPEC, line: 18 },
  kind: 'limit',
  criticality: 'normal',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...o,
});
function putDraft(rules: Rule[]) {
  const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules };
  mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
  writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
  writeFileSync(join(root, '.lemmata/drafts/cover-cap.review.md'), '# review\n');
}
const lockedYaml = () => read('.lemmata/rules/cover-cap.rules.yaml');

describe('lockAccept: hand edits to locked rules and contracts', () => {
  const RULES = '.lemmata/rules/cover-cap.rules.yaml';
  const CONTRACT = '.lemmata/contracts/cover-cap.contract.yaml';
  async function lockedWithContract() {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1, { pinned: { max: 36 } })] });
    mkdirSync(join(root, '.lemmata/contracts'), { recursive: true });
    writeFileSync(join(root, CONTRACT), 'specId: cover-cap\nentries: []\n');
    expect((await lockAccept(root)).exitCode).toBe(0);
  }

  it('hand-edited locked contract needs --allow-changes', async () => {
    await lockedWithContract();
    writeFileSync(join(root, CONTRACT), 'specId: cover-cap\nentries: []\nscopes:\n  R-cover-cap-001: ["src/a.ts#f"]\n');
    const refused = await lockAccept(root);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.summary).toContain(`${CONTRACT} (modified)`);
    expect(refused.summary).toContain('locked rules or contracts edited by hand');
    const ok = await lockAccept(root, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toContain('Changes approved:');
    expect(ok.summary).toContain(`${CONTRACT} (modified)`);
  });

  it('hand-edited locked rules file needs --allow-changes', async () => {
    await lockedWithContract();
    writeFileSync(join(root, RULES), read(RULES).replace('target_level: L2', 'target_level: L1'));
    const refused = await lockAccept(root);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.summary).toContain(`${RULES} (modified)`);
    const ok = await lockAccept(root, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toContain('Changes approved:');
    expect(ok.summary).toContain(`${RULES} (modified)`);
  });

  it('a new rules file added by hand needs --allow-changes', async () => {
    await lockedWithContract();
    writeFileSync(join(root, '.lemmata/rules/extra.rules.yaml'), 'rules: []\n');
    const refused = await lockAccept(root);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.summary).toContain('.lemmata/rules/extra.rules.yaml (added)');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
  });

  it('a locked rules file deleted by hand needs --allow-changes', async () => {
    await lockedWithContract();
    rmSync(join(root, RULES));
    const refused = await lockAccept(root);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.summary).toContain(`${RULES} (removed)`);
    const ok = await lockAccept(root, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toContain('Changes approved:');
    expect(ok.summary).toContain(`${RULES} (removed)`);
  });

  it('a draft promoted over a locked rules file: a changed rule needs the flag by design, an unchanged one does not', async () => {
    await lockedWithContract();
    putDraft([rule(1, { pinned: { max: 40 } })]);
    const changed = await acceptDrafts(root, { allowChanges: false });
    expect(changed.exitCode).toBe(2);
    expect(changed.summary).toContain('--allow-changes');
    putDraft([rule(1, { pinned: { max: 36 } })]);
    const same = await acceptDrafts(root, { allowChanges: false });
    expect(same.exitCode).toBe(0);
    expect(lockedYaml()).toContain('max: 36');
  });

  it('first lock lists nothing', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1)] });
    mkdirSync(join(root, '.lemmata/contracts'), { recursive: true });
    writeFileSync(join(root, CONTRACT), 'specId: cover-cap\nentries: []\n');
    const r = await lockAccept(root);
    expect(r.exitCode).toBe(0);
    expect(r.summary).not.toContain('Changes approved:');
  });

  it('approved paths are not listed', async () => {
    await lockedWithContract();
    writeFileSync(join(root, CONTRACT), 'specId: cover-cap\nentries: []\nscopes:\n  R-cover-cap-001: ["src/a.ts#f"]\n');
    expect((await lockAccept(root, { approved: new Set([CONTRACT]) })).exitCode).toBe(0);
  });
});

describe('acceptDrafts', () => {
  it('TODO pin -> exit 2, names rule id and phrase, nothing moved', async () => {
    putDraft([rule(1, { pinned: { 'fail fast': 'TODO' } })]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001');
    expect(r.summary).toContain('fail fast');
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
    expect(existsSync(join(root, '.lemmata/rules'))).toBe(false);
    expect(existsSync(join(root, '.lemmata/lock.json'))).toBe(false);
  });

  it.each([['todo '], [''], ['  ']])('pin %j counts as unpinned -> exit 2', async (v) => {
    putDraft([rule(1, { pinned: { 'fail fast': v } })]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('fail fast');
    expect(existsSync(join(root, '.lemmata/rules'))).toBe(false);
  });

  it('rules or config tampered after the lock -> exit 2 naming the paths; --allow-changes -> exit 0', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1, { pinned: { max: 36 } })] });
    expect((await lockAccept(root)).exitCode).toBe(0);
    const f = join(root, '.lemmata/rules/cover-cap.rules.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('max: 36', 'max: 99'));
    writeFileSync(join(root, '.lemmata/config.yaml'), 'costCeilingUsd: 9\n');
    putDraft([rule(1, { pinned: { max: 99 } })]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/rules/cover-cap.rules.yaml');
    expect(r.summary).toContain('.lemmata/config.yaml');
    expect(r.summary).toContain('--allow-changes');
    expect(draftFiles()).toHaveLength(2);
    const r2 = await acceptDrafts(root, { allowChanges: true });
    expect(r2.exitCode).toBe(0);
    expect(lockedYaml()).toContain('max: 99');
  });

  describe('with a spec filter', () => {
    const putOther = () => {
      const set: RuleSet = { spec: SPEC2, specId: 'other', rules: [rule(1, { id: 'R-other-001', source: { file: SPEC2, line: 5 } })] };
      writeFileSync(join(root, '.lemmata/drafts/other.rules.yaml'), stringify(set));
      writeFileSync(join(root, '.lemmata/drafts/other.review.md'), '# review\n');
      mkdirSync(join(root, '.lemmata/drafts/evidence/other'), { recursive: true });
      writeFileSync(join(root, '.lemmata/drafts/evidence/other/R-other-001.test.ts'), '// other evidence\n');
    };

    it('promotes only that spec; the other spec drafts stay out of rules and lock.json', async () => {
      putDraft([rule(1)]);
      putOther();
      const r = await acceptDrafts(root, { allowChanges: false, spec: 'cover-cap' });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(root, '.lemmata/rules/cover-cap.rules.yaml'))).toBe(true);
      expect(existsSync(join(root, '.lemmata/rules/other.rules.yaml'))).toBe(false);
      expect(draftFiles().sort()).toEqual(['evidence', 'other.review.md', 'other.rules.yaml']);
      expect(existsSync(join(root, '.lemmata/drafts/evidence/other/R-other-001.test.ts'))).toBe(true);
      const lock = JSON.parse(read('.lemmata/lock.json')) as { files: Record<string, string> };
      expect(Object.keys(lock.files).some((f) => f.includes('other'))).toBe(false);
    });

    it('promotes the selected spec evidence and contract drafts too, leaving the other spec untouched', async () => {
      putDraft([rule(1)]);
      putOther();
      const ent = (m: string, rules: string[]) => ({ module: m, export: 'f', signature: '() => void', rules, origin: 'proposed' as const });
      writeFileSync(join(root, '.lemmata/drafts/cover-cap.contract.yaml'), stringify({ specId: 'cover-cap', entries: [ent('src/a.ts', ['R-cover-cap-001'])] }));
      writeFileSync(join(root, '.lemmata/drafts/other.contract.yaml'), stringify({ specId: 'other', entries: [ent('src/b.ts', ['R-other-001'])] }));
      writeFileSync(join(root, '.lemmata/drafts/cover-cap.evidence-review.md'), '# r\n');
      mkdirSync(join(root, '.lemmata/drafts/evidence/cover-cap'), { recursive: true });
      writeFileSync(join(root, '.lemmata/drafts/evidence/cover-cap/R-cover-cap-001.test.ts'), '// cover evidence\n');
      const r = await acceptDrafts(root, { allowChanges: false, spec: 'cover-cap' });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(root, '.lemmata/contracts/cover-cap.contract.yaml'))).toBe(true);
      expect(existsSync(join(root, '.lemmata/contracts/other.contract.yaml'))).toBe(false);
      expect(existsSync(join(root, 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts'))).toBe(true);
      expect(draftFiles().sort()).toEqual(['evidence', 'other.contract.yaml', 'other.review.md', 'other.rules.yaml']);
      expect(readdirSync(join(root, '.lemmata/drafts/evidence'))).toEqual(['other']);
    });

    it('a draft whose file name differs from its specId is promoted and its file removed', async () => {
      const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules: [rule(1)] };
      mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
      writeFileSync(join(root, '.lemmata/drafts/renamed.rules.yaml'), stringify(set));
      const r = await acceptDrafts(root, { allowChanges: false, spec: 'cover-cap' });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(root, '.lemmata/rules/cover-cap.rules.yaml'))).toBe(true);
      expect(existsSync(join(root, '.lemmata/drafts/renamed.rules.yaml'))).toBe(false);
    });

    it('accepting foo never touches the drafts of a spec whose id extends it (foo.bar)', async () => {
      const mk = (specId: string, id: string): RuleSet => ({ spec: SPEC, specId, rules: [rule(1, { id })] });
      const dd = join(root, '.lemmata/drafts');
      mkdirSync(join(dd, 'evidence/foo.bar'), { recursive: true });
      writeFileSync(join(dd, 'foo.rules.yaml'), stringify(mk('foo', 'R-foo-001')));
      writeFileSync(join(dd, 'foo.review.md'), '# r\n');
      writeFileSync(join(dd, 'foo.bar.rules.yaml'), stringify(mk('foo.bar', 'R-foobar-001')));
      writeFileSync(join(dd, 'foo.bar.review.md'), '# r\n');
      writeFileSync(join(dd, 'foo.bar.evidence-review.md'), '# r\n');
      writeFileSync(join(dd, 'foo.bar.contract.yaml'), stringify({ specId: 'foo.bar', entries: [] }));
      writeFileSync(join(dd, 'evidence/foo.bar/R-foobar-001.test.ts'), '// e\n');
      const r = await acceptDrafts(root, { allowChanges: false, spec: 'foo' });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(root, '.lemmata/rules/foo.rules.yaml'))).toBe(true);
      expect(readdirSync(dd).sort()).toEqual(['evidence', 'foo.bar.contract.yaml', 'foo.bar.evidence-review.md', 'foo.bar.review.md', 'foo.bar.rules.yaml']);
      expect(existsSync(join(dd, 'evidence/foo.bar/R-foobar-001.test.ts'))).toBe(true);
    });

    it('an unknown spec id exits 2 naming it and touches nothing', async () => {
      putDraft([rule(1)]);
      const r = await acceptDrafts(root, { allowChanges: false, spec: 'nope' });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('nope');
      expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
      expect(existsSync(join(root, '.lemmata/rules'))).toBe(false);
    });
  });

  it('keepDrafts re-locks a changed config while another spec has drafts pending, and leaves the drafts alone', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1, { pinned: { max: 36 } })] });
    expect((await lockAccept(root)).exitCode).toBe(0);
    writeFileSync(join(root, '.lemmata/config.yaml'), 'costCeilingUsd: 9\n');
    putDraft([rule(1, { pinned: { max: 99 } })]);
    const refused = await acceptDrafts(root, { allowChanges: false, keepDrafts: true });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('.lemmata/config.yaml');
    const r = await acceptDrafts(root, { allowChanges: true, keepDrafts: true });
    expect(r.exitCode).toBe(0);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
    expect(lockedYaml()).toContain('max: 36');
    expect((await acceptDrafts(root, { allowChanges: false, keepDrafts: true })).exitCode).toBe(0);
  });

  it('accepting an L3 rule in a repo without fast-check warns before any evidence is drafted', async () => {
    putDraft([rule(1, { criticality: 'money', target_level: 'L3' })]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('⚠ 1 rule(s) target L3 (R-cover-cap-001)');
    expect(r.summary).toContain('fast-check');
  });

  it('accepting only L2 rules says nothing about fast-check', async () => {
    putDraft([rule(1)]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).not.toContain('fast-check');
  });

  it('keepDrafts with a spec filter is a usage error', async () => {
    putDraft([rule(1)]);
    const r = await acceptDrafts(root, { allowChanges: false, keepDrafts: true, spec: 'cover-cap' });
    expect(r.exitCode).toBe(2);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
  });

  it('pinned filled -> rules written, drafts deleted, lock.json written', async () => {
    putDraft([rule(1, { pinned: { 'fail fast': 200 } })]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(draftFiles()).toEqual([]);
    expect(lockedYaml()).toContain('fail fast: 200');
    const lock = JSON.parse(read('.lemmata/lock.json')) as { files: Record<string, string> };
    expect(Object.keys(lock.files)).toContain('.lemmata/rules/cover-cap.rules.yaml');
  });

  describe('against a locked rule set', () => {
    beforeEach(async () => {
      await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1), rule(2)] });
    });

    it('changed statement -> exit 2 listing the id; --allow-changes -> exit 0', async () => {
      putDraft([rule(1, { statement: 'weakened' }), rule(2)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('R-cover-cap-001');
      expect(r.summary).toContain('statement: "rule 1" → "weakened"');
      expect(r.summary).not.toContain('R-cover-cap-002');
      expect(lockedYaml()).not.toContain('weakened');
      expect(draftFiles()).toHaveLength(2);
      const r2 = await acceptDrafts(root, { allowChanges: true });
      expect(r2.exitCode).toBe(0);
      expect(lockedYaml()).toContain('weakened');
      expect(draftFiles()).toEqual([]);
    });

    it.each([
      ['criticality', { criticality: 'money' as const }],
      ['target_level', { target_level: 'L3' as const }],
      ['pinned', { pinned: { x: 1 } }],
      ['kind', { kind: 'data' as const }],
      ['witness', { witness: 'new witness' }],
    ])('changed %s -> exit 2', async (field, change) => {
      putDraft([rule(1, change), rule(2)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(field);
    });

    it('changed suite -> exit 2 naming suite; passes with --allow-changes', async () => {
      // the suite must be configured (an unknown one is refused outright)
      writeFileSync(
        join(root, 'angular.json'),
        JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json' } } } } } }),
      );
      mkdirSync(join(root, '.lemmata'), { recursive: true });
      writeFileSync(join(root, '.lemmata/config.yaml'), 'suites:\n  web:\n    evidenceDir: test/web/lemmata\n    runner: angular\n');
      putDraft([rule(1, { suite: 'web' }), rule(2)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('suite');
      expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    });

    it('suite: main written explicitly equals absent', async () => {
      putDraft([rule(1, { suite: 'main' }), rule(2)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(0);
    });

    it('changed witness shows old -> new and passes with --allow-changes', async () => {
      putDraft([rule(1, { witness: 'an easier input' }), rule(2)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.summary).toMatch(/witness: .* → "an easier input"/);
      expect(lockedYaml()).not.toContain('an easier input');
      const r2 = await acceptDrafts(root, { allowChanges: true });
      expect(r2.exitCode).toBe(0);
      expect(lockedYaml()).toContain('an easier input');
    });

    describe('with a supersededBy marker', () => {
      const marker = { rules: ['R-other-001'], reason: 'replaced' };
      beforeEach(async () => {
        await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1, { supersededBy: marker }), rule(2)] });
      });

      it('a draft rule that lost its marker keeps the locked marker; the summary says the draft was ignored', async () => {
        putDraft([rule(1), rule(2)]);
        const r = await acceptDrafts(root, { allowChanges: false });
        expect(r.exitCode).toBe(0);
        expect(r.summary).toContain('R-cover-cap-001 (cover-cap draft): supersededBy in the draft ignored; markers change only through .supersedes.yaml or the locked rules file');
        expect(r.summary).not.toContain('changed supersededBy');
        expect((parse(lockedYaml()) as RuleSet).rules[0]!.supersededBy).toEqual(marker);
      });

      it('an unchanged marker lists no change', async () => {
        putDraft([rule(1, { supersededBy: marker }), rule(2)]);
        const r = await acceptDrafts(root, { allowChanges: false });
        expect(r.exitCode).toBe(0);
        expect(r.summary).not.toContain('supersededBy');
      });
    });

    it('new rules are allowed', async () => {
      putDraft([rule(1), rule(2), rule(3)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(0);
      expect(lockedYaml()).toContain('R-cover-cap-003');
    });

    it('locked rule missing from draft -> exit 2; --allow-changes -> exit 0', async () => {
      putDraft([rule(1)]);
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('R-cover-cap-002');
      expect(r.summary).toMatch(/missing|dropped/i);
      expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
      expect(lockedYaml()).not.toContain('R-cover-cap-002');
    });
  });

  it('broken config -> exit 2, locked rules byte-identical, drafts kept', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1)] });
    const before = lockedYaml();
    putDraft([rule(1), rule(2)]);
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(join(root, '.lemmata/config.yaml'), 'bogusKey: 1\n');
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(lockedYaml()).toBe(before);
    expect(draftFiles()).toEqual(['cover-cap.review.md', 'cover-cap.rules.yaml']);
    expect(existsSync(join(root, '.lemmata/lock.json'))).toBe(false);
  });

  it('after accept, verify reports no rule as not-locked', async () => {
    const app = join(__dirname, '../fixtures/sample-app');
    const dir = mkdtempSync(join(tmpdir(), 'lemmata-draft-app-'));
    try {
      for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests']) cpSync(join(app, f), join(dir, f), { recursive: true, filter: skipTempFiles });
      symlinkSync(join(app, 'node_modules'), join(dir, 'node_modules'), 'junction');
      mkdirSync(join(dir, '.lemmata/drafts'), { recursive: true });
      cpSync(join(app, '.lemmata/rules/demo.rules.yaml'), join(dir, '.lemmata/drafts/demo.rules.yaml'));
      expect((await acceptDrafts(dir, { allowChanges: false })).exitCode).toBe(0);
      await verify(dir);
      expect(readFileSync(join(dir, '.lemmata/reports/demo.md'), 'utf8')).not.toContain('not-locked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('invalid draft file -> exit 2 naming the file', async () => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/bad.rules.yaml'), 'spec: x\nrules: 5\n');
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('bad.rules.yaml');
  });

  it('no drafts -> same as plan 1 lock --accept', async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1)] });
    const a = await acceptDrafts(root, { allowChanges: false });
    expect(a.exitCode).toBe(0);
    expect(a.summary).toMatch(/^Locked \d+ files\.\n$/);
    expect(a.summary).toBe((await lockAccept(root)).summary);
  });

  // With no drafts, an edit to any locked file must still need approval: otherwise an agent can loosen
  // config (mutationThreshold, evidence.permissions), evidence or protected setup and bless it with lock --accept.
  describe('no drafts, locked files edited since the lock', () => {
    const EVIDENCE = 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts';
    async function lockedRepo() {
      await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1)] });
      mkdirSync(join(root, 'tests/lemmata/cover-cap'), { recursive: true });
      writeFileSync(join(root, EVIDENCE), "it('caps [R-cover-cap-001]', () => {});\n");
      writeFileSync(join(root, 'vitest.config.ts'), 'export default {};\n');
      expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    }
    it.each([
      ['.lemmata/config.yaml', 'mutationThreshold: 0.1\n'],
      [EVIDENCE, "it('caps [R-cover-cap-001]', () => { /* weakened */ });\n"],
      ['vitest.config.ts', 'export default { test: { passWithNoTests: true } };\n'],
    ])('an edited %s needs --allow-changes', async (file, text) => {
      await lockedRepo();
      writeFileSync(join(root, file), text);
      const lockBefore = read('.lemmata/lock.json');
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(file);
      expect(r.summary).toContain('--allow-changes');
      expect(r.summary).toContain('other locked files (config, evidence or protected setup) changed since the lock');
      expect(r.summary).not.toContain('edited by hand');
      expect(read('.lemmata/lock.json')).toBe(lockBefore);
      expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
      expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    });
    it('an unchanged repo re-locks without the flag', async () => {
      await lockedRepo();
      expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    });
  });
});

describe('acceptDrafts: superseded rules', () => {
  const REASON = 'the newer spec raises the cap';
  const specPath = (name: string) => `docs/superpowers/specs/${name}.md`;
  const other = (n: number, specId = 'other', spec = SPEC2): Rule =>
    rule(n, { id: `R-${specId}-00${n}`, source: { file: spec, line: 5 } });
  const extraSets: RuleSet[] = [
    { spec: specPath('2026-01-02-same-design'), specId: 'same', rules: [other(1, 'same', specPath('2026-01-02-same-design'))] },
    { spec: specPath('2025-12-01-old-design'), specId: 'old', rules: [other(1, 'old', specPath('2025-12-01-old-design'))] },
    { spec: specPath('undated-design'), specId: 'undated', rules: [other(1, 'undated', specPath('undated-design'))] },
    { spec: specPath('2026-02-01-later-design'), specId: 'later', rules: [other(1, 'later', specPath('2026-02-01-later-design'))] },
  ];
  async function lockAll(coverCap: Rule[] = [rule(1), rule(2)]) {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: coverCap });
    await saveRuleSet(root, { spec: SPEC2, specId: 'other', rules: [other(1)] });
    for (const s of extraSets) await saveRuleSet(root, s);
    expect((await lockAccept(root)).exitCode).toBe(0);
  }
  const entry = (old = 'R-cover-cap-001', by = ['R-other-001']) => ({ rule: old, by, reason: REASON });
  function putSupersedes(specId: string, entries: ReturnType<typeof entry>[]) {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, `.lemmata/drafts/${specId}.supersedes.yaml`), stringify({ specId, entries }));
  }
  function putOtherDraft(rules: Rule[] = [other(1)]) {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/other.rules.yaml'), stringify({ spec: SPEC2, specId: 'other', rules }));
  }
  const lockedRules = (specId = 'cover-cap') => (parse(read(`.lemmata/rules/${specId}.rules.yaml`)) as RuleSet).rules;
  /** every file under .lemmata, to prove a refused accept wrote nothing */
  const state = () => {
    const files: Record<string, string> = {};
    const walk = (rel: string) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        const p = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(p);
        else files[p] = read(p);
      }
    };
    walk('.lemmata');
    return files;
  };

  it('only a .supersedes.yaml pending, --allow-changes: marks the old rule, keeps its fields, removes the file, lists it', async () => {
    await lockAll();
    putSupersedes('other', [entry()]);
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('R-cover-cap-001 superseded by R-other-001');
    const [r1, r2] = lockedRules();
    expect(r1).toEqual({ ...rule(1), supersededBy: { rules: ['R-other-001'], reason: REASON } });
    expect(r2!.supersededBy).toBeUndefined();
    expect(draftFiles()).toEqual([]);
    // the lock covers the marked file
    expect((await lockAccept(root)).exitCode).toBe(0);
  });

  it('several newer rules: all named in the marker and the summary', async () => {
    await lockAll();
    putSupersedes('later', [entry('R-cover-cap-002', ['R-other-001', 'R-later-001'])]);
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('R-cover-cap-002 superseded by R-other-001, R-later-001');
    expect(lockedRules()[1]!.supersededBy).toEqual({ rules: ['R-other-001', 'R-later-001'], reason: REASON });
  });

  it('a locked old rule without --allow-changes: exit 2 naming the entry and the flag, nothing written', async () => {
    await lockAll();
    putSupersedes('other', [entry()]);
    const before = state();
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001 superseded by R-other-001');
    expect(r.summary).toContain('--allow-changes');
    expect(state()).toEqual(before);
  });

  it('old and new rule both in drafts accepted in the same run (nothing locked): applied without the flag', async () => {
    putDraft([rule(1), rule(2)]);
    putOtherDraft();
    putSupersedes('other', [entry()]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('R-cover-cap-001 superseded by R-other-001');
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-001'], reason: REASON });
    expect(lockedRules('other')).toEqual([other(1)]);
    expect(draftFiles()).toEqual([]);
  });

  it('old rule locked and also in a draft of this run: the marker goes on the draft and needs the flag', async () => {
    await lockAll();
    putDraft([rule(1), rule(2), rule(3)]);
    putSupersedes('other', [entry()]);
    const refused = await acceptDrafts(root, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('R-cover-cap-001 superseded by R-other-001');
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(lockedRules().map((x) => x.id)).toEqual(['R-cover-cap-001', 'R-cover-cap-002', 'R-cover-cap-003']);
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-001'], reason: REASON });
  });

  it('a new rule being accepted in this run may supersede a locked rule', async () => {
    await lockAll();
    putOtherDraft([other(1), other(2)]);
    putSupersedes('other', [entry('R-cover-cap-001', ['R-other-002'])]);
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-002'], reason: REASON });
  });

  it.each([
    ['the old rule is missing', entry('R-cover-cap-009'), 'R-cover-cap-009'],
    ['a newer rule is missing', entry('R-cover-cap-001', ['R-other-009']), 'R-other-009'],
    ['a newer rule has the same date', entry('R-cover-cap-001', ['R-same-001']), 'R-same-001'],
    ['a newer rule is older', entry('R-cover-cap-001', ['R-old-001']), 'R-old-001'],
    ['a newer rule is undated', entry('R-cover-cap-001', ['R-undated-001']), 'R-undated-001'],
    ['a newer rule is in the same spec', entry('R-cover-cap-001', ['R-cover-cap-002']), 'R-cover-cap-002'],
    ['the old rule is undated', entry('R-undated-001', ['R-other-001']), 'R-undated-001'],
  ])('refused when %s: exit 2 even with --allow-changes, nothing written', async (_name, e, named) => {
    await lockAll();
    putSupersedes('other', [entry('R-cover-cap-002'), e]);
    const before = state();
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('other.supersedes.yaml');
    expect(r.summary).toContain(named);
    expect(state()).toEqual(before);
  });

  it('refused when the old rule is already superseded, or named twice', async () => {
    await lockAll([rule(1, { supersededBy: { rules: ['R-later-001'], reason: 'earlier' } }), rule(2)]);
    putSupersedes('other', [entry()]);
    const before = state();
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001 is already superseded');
    expect(state()).toEqual(before);
    putSupersedes('other', [entry('R-cover-cap-002'), entry('R-cover-cap-002', ['R-later-001'])]);
    const beforeTwice = state();
    const twice = await acceptDrafts(root, { allowChanges: true });
    expect(twice.exitCode).toBe(2);
    expect(twice.summary).toContain('R-cover-cap-002 is already superseded');
    expect(state()).toEqual(beforeTwice);
  });

  describe('a rule id used by more than one spec', () => {
    const SPECZ = specPath('2026-01-01-zz-design');
    function putZz(rules: Rule[]) {
      mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
      writeFileSync(join(root, '.lemmata/drafts/zz.rules.yaml'), stringify({ spec: SPECZ, specId: 'zz', rules }));
    }
    const zzRule = (o: Partial<Rule> = {}) => rule(1, { source: { file: SPECZ, line: 1 }, ...o });

    it('a new draft reusing a locked old rule id cannot supersede it: exit 2 naming the id and specs, nothing written', async () => {
      await lockAll();
      putZz([zzRule()]);
      putSupersedes('zz', [entry()]);
      const before = state();
      const r = await acceptDrafts(root, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('R-cover-cap-001');
      expect(r.summary).toContain('cover-cap, zz');
      expect(state()).toEqual(before);
    });

    it('a reused id among the newer rules is refused too', async () => {
      await lockAll();
      putZz([zzRule({ id: 'R-other-001' })]);
      putSupersedes('other', [entry()]);
      const before = state();
      const r = await acceptDrafts(root, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('R-other-001');
      expect(r.summary).toContain('other, zz');
      expect(state()).toEqual(before);
    });

    it('a hand-written marker on a reused id in a new draft is ignored; the locked rule of the other spec stays active', async () => {
      await lockAll();
      putZz([zzRule({ supersededBy: { rules: ['R-other-001'], reason: 'by hand' } })]);
      const r = await acceptDrafts(root, { allowChanges: true });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain('R-cover-cap-001 (zz draft): supersededBy in the draft ignored');
      expect(lockedRules('zz')[0]!.supersededBy).toBeUndefined();
      const sets = await loadRuleSets(root);
      const coverCap = sets.find((s) => s.specId === 'cover-cap')!;
      expect(activeRules(coverCap, supersedeState(sets)).map((x) => x.id)).toEqual(['R-cover-cap-001', 'R-cover-cap-002']);
    });
  });

  it('a rule dropped by a draft of this run cannot be superseded', async () => {
    await lockAll();
    putDraft([rule(2)]);
    putSupersedes('other', [entry()]);
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001');
  });

  it('--spec X applies only X.supersedes.yaml', async () => {
    await lockAll();
    putSupersedes('other', [entry()]);
    putSupersedes('later', [entry('R-cover-cap-002', ['R-later-001'])]);
    const r = await acceptDrafts(root, { allowChanges: true, spec: 'other' });
    expect(r.exitCode).toBe(0);
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-001'], reason: REASON });
    expect(lockedRules()[1]!.supersededBy).toBeUndefined();
    expect(draftFiles()).toEqual(['later.supersedes.yaml']);
  });

  it('a malformed .supersedes.yaml: exit 2 naming the file, nothing written', async () => {
    await lockAll();
    putDraft([rule(1), rule(2), rule(3)]);
    writeFileSync(join(root, '.lemmata/drafts/other.supersedes.yaml'), 'specId: other\nentries: 5\n');
    const before = state();
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('other.supersedes.yaml');
    expect(state()).toEqual(before);
  });

  it('a marker added by hand to a locked rule in a rule draft is ignored: the rule stays active, the summary says so', async () => {
    await lockAll();
    putDraft([rule(1, { supersededBy: { rules: ['R-other-001'], reason: 'by hand' } }), rule(2)]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('R-cover-cap-001 (cover-cap draft): supersededBy in the draft ignored; markers change only through .supersedes.yaml or the locked rules file');
    expect(lockedRules()[0]!.supersededBy).toBeUndefined();
  });

  it('a marker on a never-locked rule in a rule draft is ignored too: the rule is active', async () => {
    putDraft([rule(1), rule(2)]);
    putOtherDraft([other(1), rule(2, { id: 'R-other-002', source: { file: SPEC2, line: 5 }, supersededBy: { rules: ['R-other-001'], reason: 'by hand' } })]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('R-other-002 (other draft): supersededBy in the draft ignored; markers change only through .supersedes.yaml or the locked rules file');
    expect(lockedRules('other')[1]!.supersededBy).toBeUndefined();
    const sets = await loadRuleSets(root);
    expect(activeRules(sets.find((x) => x.specId === 'other')!, supersedeState(sets)).map((x) => x.id)).toEqual(['R-other-001', 'R-other-002']);
  });

  it('a re-draft written before a supersede was accepted still accepts afterwards: marker kept, new rule locked', async () => {
    await lockAll([rule(1)]);
    putDraft([rule(1), rule(2)]);
    putSupersedes('other', [entry()]);
    expect((await acceptDrafts(root, { allowChanges: true, spec: 'other' })).exitCode).toBe(0);
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-001'], reason: REASON });
    const r = await acceptDrafts(root, { allowChanges: true, spec: 'cover-cap' });
    expect(r.exitCode).toBe(0);
    expect(lockedRules().map((x) => x.id)).toEqual(['R-cover-cap-001', 'R-cover-cap-002']);
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-001'], reason: REASON });
    expect((await lockAccept(root)).exitCode).toBe(0);
  });

  it('a re-draft carrying a marker removed from the locked file since: accepts, the marker stays removed', async () => {
    const marker = { rules: ['R-other-001'], reason: 'earlier' };
    await lockAll([rule(1, { supersededBy: marker }), rule(2)]);
    putDraft([rule(1, { supersededBy: marker }), rule(2), rule(3)]);
    const path = join(root, '.lemmata/rules/cover-cap.rules.yaml');
    const set = parse(read('.lemmata/rules/cover-cap.rules.yaml')) as RuleSet;
    writeFileSync(path, stringify({ ...set, rules: set.rules.map(({ supersededBy: _drop, ...r }) => r) }));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(lockedRules().map((x) => x.id)).toEqual(['R-cover-cap-001', 'R-cover-cap-002', 'R-cover-cap-003']);
    expect(lockedRules()[0]!.supersededBy).toBeUndefined();
    expect(r.summary).toContain('R-cover-cap-001 (cover-cap draft): supersededBy in the draft ignored');
  });

  it('a re-draft carrying the locked marker unchanged is accepted without the flag', async () => {
    const marker = { rules: ['R-other-001'], reason: 'earlier' };
    await lockAll([rule(1, { supersededBy: marker }), rule(2)]);
    putDraft([rule(1, { supersededBy: marker }), rule(2), rule(3)]);
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(lockedRules()[0]!.supersededBy).toEqual(marker);
  });

  it('un-superseding: delete the marker in the locked set, then lock --accept --allow-changes', async () => {
    await lockAll([rule(1, { supersededBy: { rules: ['R-other-001'], reason: 'earlier' } }), rule(2)]);
    const path = join(root, '.lemmata/rules/cover-cap.rules.yaml');
    const set = parse(read('.lemmata/rules/cover-cap.rules.yaml')) as RuleSet;
    writeFileSync(path, stringify({ ...set, rules: set.rules.map(({ supersededBy: _drop, ...r }) => r) }));
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(2);
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(lockedRules()[0]!.supersededBy).toBeUndefined();
    expect((await lockAccept(root)).exitCode).toBe(0);
  });

  it.each([[''], ['  ']])('an entry with an empty reason (%j): exit 2 naming the file, nothing written', async (reason) => {
    await lockAll();
    putSupersedes('other', [{ ...entry(), reason }]);
    const before = state();
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('other.supersedes.yaml');
    expect(state()).toEqual(before);
    expect(await loadRuleSets(root)).toHaveLength(6);
  });

  it('a rule whose marker dangles may be superseded again: the entry replaces the marker (needs the flag)', async () => {
    await lockAll([rule(1, { supersededBy: { rules: ['R-gone-001'], reason: 'earlier' } }), rule(2)]);
    putSupersedes('other', [entry()]);
    const refused = await acceptDrafts(root, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('R-cover-cap-001 superseded by R-other-001');
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(lockedRules()[0]!.supersededBy).toEqual({ rules: ['R-other-001'], reason: REASON });
  });
});

describe('acceptDrafts: evidence and contracts', () => {
  const FIXTURE = join(__dirname, '../fixtures/ev-repo');
  const SPEC_EV = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
  const T = 120_000;
  const TEST_001 = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { pickCovers } from '../../../src/covers.js';

describe('covers', () => {
  it('caps at 36 covers [R-cover-cap-001]', () => {
    const clips = Array.from({ length: 40 }, (_, i) => String(i));
    witness('R-cover-cap-001');
    expect(pickCovers(clips)).toHaveLength(36);
  });
});
`;
  const entry = (signature = 'function pickCovers(clips: string[]): string[]') => ({
    module: 'src/covers.ts',
    export: 'pickCovers',
    signature,
    rules: ['R-cover-cap-001'],
    origin: 'existing' as const,
  });
  let evRoot: string;
  beforeEach(() => {
    evRoot = mkdtempSync(join(tmpdir(), 'lemmata-acc-'));
    cpSync(FIXTURE, evRoot, { recursive: true, filter: (s) => !/node_modules/.test(s) });
    symlinkSync(join(FIXTURE, 'node_modules'), join(evRoot, 'node_modules'), 'junction');
  });
  afterEach(() => rmSync(evRoot, { recursive: true, force: true }));

  const put = (rel: string, text: string) => {
    mkdirSync(join(evRoot, rel, '..'), { recursive: true });
    writeFileSync(join(evRoot, rel), text);
  };
  const evRead = (rel: string) => readFileSync(join(evRoot, rel), 'utf8');
  async function lockRules(suite?: string): Promise<void> {
    const set: RuleSet = {
      spec: SPEC_EV,
      specId: 'cover-cap',
      rules: [
        {
          id: 'R-cover-cap-001',
          statement: 'The covers endpoint must create at most 36 covers per call',
          source: { file: SPEC_EV, line: 18 },
          kind: 'limit',
          criticality: 'normal',
          pinned: { 'covers per call': 36 },
          target_level: 'L2',
          witness: null,
          ...(suite ? { suite } : {}),
        },
      ],
    };
    put('.lemmata/drafts/cover-cap.rules.yaml', stringify(set));
    expect((await acceptDrafts(evRoot, { allowChanges: false })).exitCode).toBe(0);
  }
  const draftEvidence = (content = TEST_001, signature?: string) => {
    put('.lemmata/drafts/evidence/cover-cap/R-cover-cap-001.test.ts', content);
    put('.lemmata/drafts/evidence/cover-cap/helpers/h.ts', 'export const h = 1;\n');
    put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [entry(signature)] }));
    put('.lemmata/drafts/cover-cap.evidence-review.md', '# review\n');
  };

  it('promotes evidence-only drafts, hashes them, deletes drafts, and verify runs', async () => {
    await lockRules();
    draftEvidence();
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(evRead('tests/lemmata/cover-cap/R-cover-cap-001.test.ts')).toBe(TEST_001);
    expect(existsSync(join(evRoot, 'tests/lemmata/cover-cap/helpers/h.ts'))).toBe(true);
    expect(existsSync(join(evRoot, '.lemmata/contracts/cover-cap.contract.yaml'))).toBe(true);
    expect(existsSync(join(evRoot, '.lemmata/drafts'))).toBe(false);
    const lock = JSON.parse(evRead('.lemmata/lock.json')).files as Record<string, string>;
    expect(Object.keys(lock)).toEqual(
      expect.arrayContaining([
        'tests/lemmata/cover-cap/R-cover-cap-001.test.ts',
        'tests/lemmata/cover-cap/helpers/h.ts',
        '.lemmata/contracts/cover-cap.contract.yaml',
      ]),
    );
    expect([0, 1]).toContain((await verify(evRoot)).exitCode);
  }, T);

  it('refuses to replace locked evidence without --allow-changes, then lists it as approved', async () => {
    await lockRules();
    draftEvidence();
    await acceptDrafts(evRoot, { allowChanges: false });
    draftEvidence(TEST_001 + '// changed\n');
    const refused = await acceptDrafts(evRoot, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('evidence: tests/lemmata/cover-cap/R-cover-cap-001.test.ts (replaced)');
    expect(refused.summary).not.toContain('helpers/h.ts');
    expect(evRead('tests/lemmata/cover-cap/R-cover-cap-001.test.ts')).toBe(TEST_001);
    expect(existsSync(join(evRoot, '.lemmata/drafts'))).toBe(true);
    const ok = await acceptDrafts(evRoot, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toMatch(/Changes approved:[\s\S]*\(replaced\)/);
    expect(evRead('tests/lemmata/cover-cap/R-cover-cap-001.test.ts')).toContain('// changed');
  }, T);

  it('lock --accept adds a mutants file of a locked rule without --allow-changes', async () => {
    await lockRules();
    draftEvidence();
    await acceptDrafts(evRoot, { allowChanges: false });
    const lockBefore = JSON.parse(evRead('.lemmata/lock.json')).files as Record<string, string>;
    const mutants = TEST_001.replace('caps at 36', 'mutants: caps at 36');
    put('.lemmata/drafts/evidence/cover-cap/R-cover-cap-001.mutants.test.ts', mutants);
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(evRead('tests/lemmata/cover-cap/R-cover-cap-001.mutants.test.ts')).toBe(mutants);
    const lock = JSON.parse(evRead('.lemmata/lock.json')).files as Record<string, string>;
    expect(Object.keys(lock)).toContain('tests/lemmata/cover-cap/R-cover-cap-001.mutants.test.ts');
    const old = 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts';
    expect(lock[old]).toBe(lockBefore[old]);
  }, T);

  it('identical evidence content is not a change', async () => {
    await lockRules();
    draftEvidence();
    await acceptDrafts(evRoot, { allowChanges: false });
    draftEvidence();
    expect((await acceptDrafts(evRoot, { allowChanges: false })).exitCode).toBe(0);
  }, T);

  it('promoting evidence that reaches a new flagged module is refused without the flag and lock.json is unchanged', async () => {
    await lockRules();
    put('src/flag.ts', [
      "const STORE = Symbol.for('ev-repo.store');",
      'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});',
      'export const bump = (): number => (s.n = (s.n ?? 0) + 1);',
      '',
    ].join('\n'));
    const reaching = TEST_001.replace(
      "import { pickCovers } from '../../../src/covers.js';",
      "import { pickCovers } from '../../../src/covers.js';\nimport { bump } from '../../../src/flag.js';",
    ).replace('expect(pickCovers(clips)).toHaveLength(36);', 'expect(pickCovers(clips)).toHaveLength(36);\n    expect(bump()).toBeGreaterThan(0);');
    expect(reaching).toContain('src/flag.js');
    draftEvidence(reaching);
    const lockBefore = evRead('.lemmata/lock.json');
    const refused = await acceptDrafts(evRoot, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('new or changed findings in reached modules');
    expect(refused.summary).toMatch(/finding: src\/flag\.ts:2 helper-registers-test — .*globalThis/);
    expect(evRead('.lemmata/lock.json')).toBe(lockBefore);
    expect(existsSync(join(evRoot, 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts'))).toBe(false);
    expect(existsSync(join(evRoot, '.lemmata/drafts'))).toBe(true);
    const ok = await acceptDrafts(evRoot, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toMatch(/Changes approved:[\s\S]*finding: src\/flag\.ts:2 helper-registers-test/);
    expect(JSON.parse(evRead('.lemmata/lock.json')).approvedFindings).toEqual([
      expect.objectContaining({ file: 'src/flag.ts', code: 'helper-registers-test', count: 1 }),
    ]);
  }, T);

  it('refuses a changed or dropped contract signature without --allow-changes', async () => {
    await lockRules();
    draftEvidence();
    await acceptDrafts(evRoot, { allowChanges: false });
    const wider = 'function pickCovers(clips: string[], n: number): string[]';
    draftEvidence(TEST_001, wider);
    const refused = await acceptDrafts(evRoot, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain(
      `contract: src/covers.ts#pickCovers signature function pickCovers(clips: string[]): string[] -> ${wider}`,
    );
    expect((await acceptDrafts(evRoot, { allowChanges: true })).exitCode).toBe(0);
    expect(evRead('.lemmata/contracts/cover-cap.contract.yaml')).toContain('n: number');
    put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [] }));
    const dropped = await acceptDrafts(evRoot, { allowChanges: false });
    expect(dropped.exitCode).toBe(2);
    expect(dropped.summary).toContain('contract: src/covers.ts#pickCovers (dropped)');
  }, T);

  describe('contract scopes', () => {
    const R = 'R-cover-cap-001';
    const putScoped = (scopes?: Record<string, string[]>) =>
      put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [entry()], ...(scopes ? { scopes } : {}) }));
    const lockScoped = async (scopes?: Record<string, string[]>) => {
      await lockRules();
      draftEvidence();
      if (scopes) putScoped(scopes);
      expect((await acceptDrafts(evRoot, { allowChanges: true })).exitCode).toBe(0);
    };

    it('first scope on a locked contract needs --allow-changes', async () => {
      await lockScoped();
      putScoped({ [R]: ['src/covers.ts#pickCovers'] });
      const refused = await acceptDrafts(evRoot, { allowChanges: false });
      expect(refused.exitCode).toBe(2);
      expect(refused.summary).toContain(`contract: scope ${R} - -> src/covers.ts#pickCovers`);
      const ok = await acceptDrafts(evRoot, { allowChanges: true });
      expect(ok.exitCode).toBe(0);
      expect(ok.summary).toContain(`contract: scope ${R} - -> src/covers.ts#pickCovers`);
    }, T);

    it('new contract carrying a scope needs --allow-changes', async () => {
      await lockRules();
      draftEvidence();
      putScoped({ [R]: ['src/covers.ts#pickCovers'] });
      const refused = await acceptDrafts(evRoot, { allowChanges: false });
      expect(refused.exitCode).toBe(2);
      expect(refused.summary).toContain(`contract: scope ${R} - -> src/covers.ts#pickCovers`);
      expect((await acceptDrafts(evRoot, { allowChanges: true })).exitCode).toBe(0);
    }, T);

    it('changed scope needs it', async () => {
      await lockScoped({ [R]: ['src/covers.ts#pickCovers'] });
      putScoped({ [R]: ['src/covers.ts#pickCovers', 'src/covers.ts#other'] });
      const refused = await acceptDrafts(evRoot, { allowChanges: false });
      expect(refused.exitCode).toBe(2);
      expect(refused.summary).toContain(`contract: scope ${R} src/covers.ts#pickCovers -> src/covers.ts#other,src/covers.ts#pickCovers`);
    }, T);

    it('removed scope is listed but accepted without the flag', async () => {
      await lockScoped({ [R]: ['src/covers.ts#pickCovers'] });
      putScoped();
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain(`contract: scope ${R} removed (scored on whole files again)`);
    }, T);

    it('unchanged or reordered scope is not listed', async () => {
      await lockScoped({ [R]: ['src/covers.ts#a', 'src/covers.ts#b'] });
      putScoped({ [R]: ['src/covers.ts#b', 'src/covers.ts#a'] });
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(0);
      expect(r.summary).not.toContain('scope');
    }, T);
  });

  it('a failing hash step copies nothing and keeps the drafts', async () => {
    await lockRules();
    draftEvidence();
    put('.lemmata/config.yaml', 'evidenceDir: [\n');
    const r = await acceptDrafts(evRoot, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
    expect(existsSync(join(evRoot, '.lemmata/contracts'))).toBe(false);
    expect(existsSync(join(evRoot, '.lemmata/drafts/evidence/cover-cap/R-cover-cap-001.test.ts'))).toBe(true);
  }, T);

  it('rolls back files and new directories when the hash step fails after the copy', async () => {
    await lockRules();
    draftEvidence();
    vi.mocked(lockAccept).mockResolvedValueOnce({ exitCode: 2, summary: 'lemmata: boom' });
    const r = await acceptDrafts(evRoot, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(existsSync(join(evRoot, '.lemmata/contracts'))).toBe(false);
    expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
    expect(existsSync(join(evRoot, '.lemmata/drafts/cover-cap.contract.yaml'))).toBe(true);
    expect(existsSync(join(evRoot, '.lemmata/drafts/evidence/cover-cap/helpers/h.ts'))).toBe(true);
  }, T);

  const EV = 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts';
  const lockedEvidence = async () => {
    await lockRules();
    draftEvidence();
    expect((await acceptDrafts(evRoot, { allowChanges: false })).exitCode).toBe(0);
  };
  const draftOther = () => put('.lemmata/drafts/evidence/cover-cap/helpers/other.ts', 'export {};\n');

  it('an edit to locked evidence is not blessed by accepting an unrelated draft', async () => {
    await lockedEvidence();
    put(EV, TEST_001 + '// weakened\n');
    draftOther();
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(`${EV} (modified)`);
    expect(r.summary).not.toContain('helpers/other.ts');
    const ok = await acceptDrafts(evRoot, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toContain('Changes approved:');
    expect(ok.summary).toContain(`edited since lock: ${EV} (modified)`);
  }, T);

  it('a deleted locked evidence file makes a draft for that path a replacement', async () => {
    await lockedEvidence();
    rmSync(join(evRoot, EV));
    draftEvidence(TEST_001 + '// different\n');
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(`evidence: ${EV} (replaced)`);
    expect(existsSync(join(evRoot, EV))).toBe(false);
  }, T);

  it('a draft equal to the locked content still reports an edited disk copy, and restores it on approval', async () => {
    await lockedEvidence();
    put(EV, TEST_001 + '// weakened\n');
    draftEvidence();
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(`${EV} (modified)`);
    expect(r.summary).not.toContain('(replaced)');
    expect((await acceptDrafts(evRoot, { allowChanges: true })).exitCode).toBe(0);
    expect(evRead(EV)).toBe(TEST_001);
  }, T);

  it('a narrowed rules set or changed origin on a locked contract entry needs approval', async () => {
    await lockRules();
    const two = { ...entry(), rules: ['R-cover-cap-001', 'R-cover-cap-002'] };
    put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [two] }));
    expect((await acceptDrafts(evRoot, { allowChanges: false })).exitCode).toBe(0);
    put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [{ ...two, rules: ['R-cover-cap-001'] }] }));
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('contract: src/covers.ts#pickCovers rules R-cover-cap-001,R-cover-cap-002 -> R-cover-cap-001');
    put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [{ ...two, origin: 'proposed' }] }));
    const o = await acceptDrafts(evRoot, { allowChanges: false });
    expect(o.exitCode).toBe(2);
    expect(o.summary).toContain('origin existing -> proposed');
  }, T);

  it('a lockAccept that throws rolls everything back', async () => {
    await lockRules();
    draftEvidence();
    vi.mocked(lockAccept).mockRejectedValueOnce(new Error('kaboom'));
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('kaboom');
    expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
    expect(existsSync(join(evRoot, '.lemmata/contracts'))).toBe(false);
  }, T);

  it('reports rollback incomplete when a restore step fails', async () => {
    await lockRules();
    draftEvidence();
    vi.mocked(lockAccept).mockImplementationOnce(async () => {
      rmSync(join(evRoot, EV));
      mkdirSync(join(evRoot, EV, 'blocker'), { recursive: true });
      return { exitCode: 2, summary: 'lemmata: boom\n' };
    });
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(`rollback incomplete: ${EV}`);
  }, T);

  it('rejects a draft path that differs only in case from a locked evidence path', async () => {
    await lockedEvidence();
    put('.lemmata/drafts/evidence/cover-cap/helpers/H.ts', 'export const h = 2;\n');
    const r = await acceptDrafts(evRoot, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(
      'evidence: tests/lemmata/cover-cap/helpers/H.ts differs only in case from locked tests/lemmata/cover-cap/helpers/h.ts',
    );
    expect(readFileSync(join(evRoot, 'tests/lemmata/cover-cap/helpers/h.ts'), 'utf8')).toBe('export const h = 1;\n');
    expect(existsSync(join(evRoot, '.lemmata/drafts'))).toBe(true);
  }, T);

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('rejects two drafts that collide case-insensitively', async () => {
    await lockRules();
    put('.lemmata/drafts/evidence/cover-cap/helpers/x.ts', 'export const x = 1;\n');
    put('.lemmata/drafts/evidence/cover-cap/helpers/X.ts', 'export const x = 2;\n');
    const r = await acceptDrafts(evRoot, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('differs only in case');
    expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
  }, T);

  it('refuses draft evidence for a rule that is not in the spec, even with --allow-changes', async () => {
    await lockRules();
    for (const foreign of ['R-other-001', 'R-cover-cap-002']) {
      rmSync(join(evRoot, '.lemmata/drafts'), { recursive: true, force: true });
      put(`.lemmata/drafts/evidence/cover-cap/${foreign}.test.ts`, 'export {};\n');
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(`evidence: cover-cap/${foreign}.test.ts names a rule that is not in cover-cap`);
      expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
      expect(existsSync(join(evRoot, `.lemmata/drafts/evidence/cover-cap/${foreign}.test.ts`))).toBe(true);
    }
  }, T);

  it('accepts evidence for a rule that exists only in the draft rule set', async () => {
    await lockRules();
    const set = parse(evRead('.lemmata/rules/cover-cap.rules.yaml')) as RuleSet;
    set.rules.push({ ...set.rules[0]!, id: 'R-cover-cap-002', statement: 'second rule' });
    put('.lemmata/drafts/cover-cap.rules.yaml', stringify(set));
    put('.lemmata/drafts/evidence/cover-cap/R-cover-cap-002.test.ts', 'export {};\n');
    const r = await acceptDrafts(evRoot, { allowChanges: true });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(evRoot, 'tests/lemmata/cover-cap/R-cover-cap-002.test.ts'))).toBe(true);
  }, T);

  it('the accept summary lists every promoted evidence file and contract', async () => {
    await lockRules();
    draftEvidence();
    const r = await acceptDrafts(evRoot, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('  tests/lemmata/cover-cap/R-cover-cap-001.test.ts');
    expect(r.summary).toContain('  tests/lemmata/cover-cap/helpers/h.ts');
    expect(r.summary).toContain('  .lemmata/contracts/cover-cap.contract.yaml');
  }, T);

  it('refuses a contract module under the evidence dir, even with --allow-changes', async () => {
    await lockRules();
    const bad = { ...entry(), module: 'tests/lemmata/cover-cap/helpers/h.ts', export: 'h', signature: 'number' };
    put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [bad] }));
    const r = await acceptDrafts(evRoot, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('contract: cover-cap tests/lemmata/cover-cap/helpers/h.ts#h is under the evidence dir tests/lemmata');
    expect(existsSync(join(evRoot, '.lemmata/contracts'))).toBe(false);
  }, T);

  it('refuses draft evidence paths outside the writer grammar', async () => {
    await lockRules();
    for (const bad of ['helpers/é.ts', 'sub/x.ts', 'notarule.test.ts']) {
      rmSync(join(evRoot, '.lemmata/drafts'), { recursive: true, force: true });
      put(`.lemmata/drafts/evidence/cover-cap/${bad}`, 'export {};\n');
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(`evidence: cover-cap/${bad} is not a valid evidence path`);
      expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
    }
  }, T);

  describe('a web suite', () => {
    const WEB_LINE = 'web suite evidence runs with no runtime import guard: read these files before relying on them';
    const withWebSuite = () => {
      put(
        'angular.json',
        JSON.stringify({
          projects: {
            app: {
              architect: {
                test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json', setupFiles: ['src/test-setup.ts'] } },
              },
            },
          },
        }),
      );
      put('.lemmata/config.yaml', 'suites:\n  web:\n    evidenceDir: test/web/lemmata\n    runner: angular\n    description: browser rules\n');
    };

    it('drafts under evidence-web/<specId>/ land in the web evidence dir; the summary lists them and warns', async () => {
      withWebSuite();
      await lockRules('web');
      put('.lemmata/drafts/evidence-web/cover-cap/R-cover-cap-001.test.ts', '// web evidence\n');
      put('.lemmata/drafts/evidence-web/cover-cap/helpers/w.ts', 'export const w = 1;\n');
      put('.lemmata/drafts/cover-cap@web.evidence-review.md', '# review\n');
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(0);
      expect(evRead('test/web/lemmata/cover-cap/R-cover-cap-001.test.ts')).toBe('// web evidence\n');
      expect(existsSync(join(evRoot, 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts'))).toBe(false);
      expect(r.summary).toContain('  test/web/lemmata/cover-cap/R-cover-cap-001.test.ts');
      expect(r.summary).toContain('  test/web/lemmata/cover-cap/helpers/w.ts');
      expect(r.summary).toContain(WEB_LINE);
      const lock = JSON.parse(evRead('.lemmata/lock.json')).files as Record<string, string>;
      expect(Object.keys(lock)).toContain('test/web/lemmata/cover-cap/R-cover-cap-001.test.ts');
      expect(existsSync(join(evRoot, '.lemmata/drafts'))).toBe(false);
    }, T);

    const dropPackageName = () => {
      const lock = JSON.parse(evRead('.lemmata/lock.json'));
      expect(lock).toHaveProperty('packageName');
      delete lock.packageName;
      put('.lemmata/lock.json', JSON.stringify(lock, null, 2) + '\n');
    };
    const PKG_LINE = 'package.json (name: not recorded in lock.json)';

    it('a first lock records the package name without --allow-changes', async () => {
      withWebSuite();
      await lockRules('web');
      expect(JSON.parse(evRead('.lemmata/lock.json'))).toHaveProperty('packageName');
    }, T);

    it('with drafts, a prior suites lock without a package name record needs --allow-changes; nothing is written without it', async () => {
      withWebSuite();
      await lockRules('web');
      dropPackageName();
      const before = evRead('.lemmata/lock.json');
      put('.lemmata/drafts/evidence-web/cover-cap/R-cover-cap-001.test.ts', '// web evidence\n');
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(PKG_LINE);
      expect(r.summary).toContain(WEB_LINE);
      expect(evRead('.lemmata/lock.json')).toBe(before);
      expect(existsSync(join(evRoot, 'test/web/lemmata/cover-cap/R-cover-cap-001.test.ts'))).toBe(false);
      const ok = await acceptDrafts(evRoot, { allowChanges: true });
      expect(ok.exitCode).toBe(0);
      expect(ok.summary).toContain(PKG_LINE);
      expect(JSON.parse(evRead('.lemmata/lock.json'))).toHaveProperty('packageName');
    }, T);

    it('without drafts (lock --accept), a prior suites lock without a package name record needs --allow-changes', async () => {
      withWebSuite();
      await lockRules('web');
      dropPackageName();
      const before = evRead('.lemmata/lock.json');
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(PKG_LINE);
      expect(r.summary).toContain(WEB_LINE);
      expect(evRead('.lemmata/lock.json')).toBe(before);
      const ok = await acceptDrafts(evRoot, { allowChanges: true });
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(evRead('.lemmata/lock.json'))).toHaveProperty('packageName');
    }, T);

    it('main-only evidence prints no web warning', async () => {
      withWebSuite();
      await lockRules();
      draftEvidence();
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(0);
      expect(r.summary).not.toContain(WEB_LINE);
    }, T);

    it('with a spec filter, only that spec\'s web drafts and web review are removed', async () => {
      withWebSuite();
      await lockRules('web');
      put('.lemmata/drafts/evidence-web/cover-cap/R-cover-cap-001.test.ts', '// web evidence\n');
      put('.lemmata/drafts/cover-cap@web.evidence-review.md', '# review\n');
      put('.lemmata/drafts/evidence-web/other/R-other-001.test.ts', '// other\n');
      const r = await acceptDrafts(evRoot, { allowChanges: false, spec: 'cover-cap' });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(evRoot, '.lemmata/drafts/evidence-web/cover-cap'))).toBe(false);
      expect(existsSync(join(evRoot, '.lemmata/drafts/cover-cap@web.evidence-review.md'))).toBe(false);
      expect(existsSync(join(evRoot, '.lemmata/drafts/evidence-web/other/R-other-001.test.ts'))).toBe(true);
    }, T);

    it('refuses a web draft for a main rule; nothing is moved', async () => {
      withWebSuite();
      await lockRules();
      put('.lemmata/drafts/evidence-web/cover-cap/R-cover-cap-001.test.ts', '// web evidence\n');
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('evidence: evidence-web/cover-cap/R-cover-cap-001.test.ts is for rule R-cover-cap-001 of suite main, not suite web');
      expect(existsSync(join(evRoot, 'test/web/lemmata'))).toBe(false);
      expect(existsSync(join(evRoot, '.lemmata/drafts/evidence-web/cover-cap/R-cover-cap-001.test.ts'))).toBe(true);
    }, T);

    it('refuses a main draft for a web rule; nothing is moved', async () => {
      withWebSuite();
      await lockRules('web');
      put('.lemmata/drafts/evidence/cover-cap/R-cover-cap-001.test.ts', '// main evidence\n');
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('evidence: cover-cap/R-cover-cap-001.test.ts is for rule R-cover-cap-001 of suite web, not suite main');
      expect(existsSync(join(evRoot, 'tests/lemmata'))).toBe(false);
      expect(existsSync(join(evRoot, '.lemmata/drafts/evidence/cover-cap/R-cover-cap-001.test.ts'))).toBe(true);
    }, T);

    it('refuses drafts of a suite that is not configured', async () => {
      await lockRules();
      put('.lemmata/drafts/evidence-nope/cover-cap/R-cover-cap-001.test.ts', '// x\n');
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('evidence-nope');
      expect(r.summary).toContain('unknown suite');
    }, T);

    const WEB_FILE = 'test/web/lemmata/cover-cap/R-cover-cap-001.test.ts';
    const lockText = () => evRead('.lemmata/lock.json');

    it('lock --accept with no drafts: a hand-written web file is refused without --allow-changes, nothing written', async () => {
      withWebSuite();
      await lockRules('web');
      const before = lockText();
      put(WEB_FILE, '// hand-written\n');
      for (const r of [await lockAccept(evRoot), await acceptDrafts(evRoot, { allowChanges: false })]) {
        expect(r.exitCode).toBe(2);
        expect(r.summary).toContain('--allow-changes');
        expect(r.summary).toContain(`  ${WEB_FILE} (added)`);
        expect(r.summary).toContain(WEB_LINE);
        expect(lockText()).toBe(before);
      }
    }, T);

    it('lock --accept --allow-changes: the web file is listed with the reminder and locked', async () => {
      withWebSuite();
      await lockRules('web');
      put(WEB_FILE, '// hand-written\n');
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain(`  ${WEB_FILE} (added)`);
      expect(r.summary).toContain(WEB_LINE);
      expect(r.summary).toMatch(/Locked \d+ files\.\n$/);
      expect(Object.keys(JSON.parse(lockText()).files)).toContain(WEB_FILE);
      // a later edit is "modified" and needs the flag again
      put(WEB_FILE, '// edited\n');
      const again = await lockAccept(evRoot);
      expect(again.exitCode).toBe(2);
      expect(again.summary).toContain(`  ${WEB_FILE} (modified)`);
      const ok = await lockAccept(evRoot, { allowChanges: true });
      expect(ok.exitCode).toBe(0);
      expect(ok.summary).toContain(`  ${WEB_FILE} (modified)`);
      expect(ok.summary).toContain(WEB_LINE);
    }, T);

    const ngJson = (options: object) =>
      JSON.stringify({ projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.spec.json', ...options } } } } } });

    it('R2: a changed web test target record needs --allow-changes and is listed with the reminder', async () => {
      withWebSuite();
      await lockRules('web');
      const before = lockText();
      put('angular.json', ngJson({ setupFiles: ['src/test-setup.ts'], providersFile: 'src/providers.ts' }));
      const r = await lockAccept(evRoot);
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('  angular.json (web test target changed: providersFile)');
      expect(r.summary).toContain(WEB_LINE);
      expect(lockText()).toBe(before);
      const ok = await lockAccept(evRoot, { allowChanges: true });
      expect(ok.exitCode).toBe(0);
      expect(ok.summary).toContain('  angular.json (web test target changed: providersFile)');
      expect(ok.summary).toContain(WEB_LINE);
      expect((await lockAccept(evRoot)).summary).toMatch(/^Locked \d+ files\.\n$/);
    }, T);

    it('R2: an added or modified web setup file needs --allow-changes and is listed with the reminder', async () => {
      withWebSuite();
      await lockRules('web');
      put('src/test-setup.ts', 'export {};\n');
      const added = await lockAccept(evRoot);
      expect(added.exitCode).toBe(2);
      expect(added.summary).toContain('  src/test-setup.ts (added)');
      expect(added.summary).toContain(WEB_LINE);
      expect((await lockAccept(evRoot, { allowChanges: true })).exitCode).toBe(0);
      put('src/test-setup.ts', "import { vi } from 'vitest';\n");
      const modified = await lockAccept(evRoot);
      expect(modified.exitCode).toBe(2);
      expect(modified.summary).toContain('  src/test-setup.ts (modified)');
    }, T);

    it('R2: accepting drafts with a changed web setup file names the reminder', async () => {
      withWebSuite();
      await lockRules('web');
      put('src/test-setup.ts', 'export {};\n');
      expect((await lockAccept(evRoot, { allowChanges: true })).exitCode).toBe(0);
      put('src/test-setup.ts', "import { vi } from 'vitest';\n");
      put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [entry()] }));
      const refused = await acceptDrafts(evRoot, { allowChanges: false });
      expect(refused.exitCode).toBe(2);
      expect(refused.summary).toContain('edited since lock: src/test-setup.ts (modified)');
      expect(refused.summary).toContain(WEB_LINE);
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain(WEB_LINE);
    }, T);

    it('R2: a main protected file keeps today\'s behaviour', async () => {
      withWebSuite();
      await lockRules('web');
      put('vitest.setup.ts', 'export {};\n');
      const r = await lockAccept(evRoot);
      expect(r.exitCode).toBe(0);
      expect(r.summary).toMatch(/^Locked \d+ files\.\n$/);
    }, T);

    it('a root package rename names the angular suites only, never a vitest suite', async () => {
      put('angular.json', ngJson({ setupFiles: ['src/test-setup.ts'] }));
      put('shop/worker/package.json', JSON.stringify({ name: 'booking-worker' }));
      put('shop/worker/vitest.config.ts', 'export default {};\n');
      put('shop/worker/tsconfig.json', '{}\n');
      put(
        '.lemmata/config.yaml',
        [
          'suites:',
          '  web:',
          '    evidenceDir: test/web/lemmata',
          '    runner: angular',
          '    description: browser rules',
          '  worker:',
          '    runner: vitest',
          '    root: shop/worker',
          '    evidenceDir: shop/worker/lemmata',
          '    vitestConfig: shop/worker/vitest.config.ts',
          '    tsconfig: shop/worker/tsconfig.json',
          '    description: worker rules',
          '',
        ].join('\n'),
      );
      await lockRules('web');
      put('package.json', JSON.stringify({ name: 'renamed-root' }));
      put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [entry()] }));
      const refused = await acceptDrafts(evRoot, { allowChanges: false });
      expect(refused.exitCode).toBe(2);
      expect(refused.summary).toContain('edited since lock: package.json (name changed: ev-repo → renamed-root)');
      expect(refused.summary).toContain(WEB_LINE);
      expect(refused.summary).not.toContain('worker suite evidence runs with no runtime import guard');
    }, T);

    it('accepting drafted evidence for a vitest suite prints no runtime import guard reminder', async () => {
      put('shop/worker/package.json', JSON.stringify({ name: 'booking-worker' }));
      put('shop/worker/vitest.config.ts', 'export default {};\n');
      put('shop/worker/tsconfig.json', '{}\n');
      put(
        '.lemmata/config.yaml',
        [
          'suites:',
          '  worker:',
          '    runner: vitest',
          '    root: shop/worker',
          '    evidenceDir: shop/worker/lemmata',
          '    vitestConfig: shop/worker/vitest.config.ts',
          '    tsconfig: shop/worker/tsconfig.json',
          '    description: worker rules',
          '',
        ].join('\n'),
      );
      await lockRules('worker');
      put('.lemmata/drafts/evidence-worker/cover-cap/R-cover-cap-001.test.ts', '// worker evidence\n');
      const r = await acceptDrafts(evRoot, { allowChanges: false });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain('  shop/worker/lemmata/cover-cap/R-cover-cap-001.test.ts');
      expect(r.summary).not.toContain('no runtime import guard');
    }, T);

    it('lock --accept: a main-only change behaves as before', async () => {
      withWebSuite();
      await lockRules();
      put('tests/lemmata/cover-cap/R-cover-cap-001.test.ts', '// main\n');
      const r = await lockAccept(evRoot);
      expect(r.exitCode).toBe(0);
      expect(r.summary).toMatch(/^Locked \d+ files\.\n$/);
      expect(r.summary).not.toContain(WEB_LINE);
    }, T);

    it('accepting drafts with a hand-edited web file lists it with the reminder', async () => {
      withWebSuite();
      await lockRules('web');
      put('.lemmata/drafts/evidence-web/cover-cap/R-cover-cap-001.test.ts', '// web evidence\n');
      expect((await acceptDrafts(evRoot, { allowChanges: false })).exitCode).toBe(0);
      put('test/web/lemmata/cover-cap/helpers/w.ts', 'export const w = 1;\n');
      put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [entry()] }));
      const refused = await acceptDrafts(evRoot, { allowChanges: false });
      expect(refused.exitCode).toBe(2);
      expect(refused.summary).toContain('edited since lock: test/web/lemmata/cover-cap/helpers/w.ts (added)');
      expect(refused.summary).toContain(WEB_LINE);
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain('edited since lock: test/web/lemmata/cover-cap/helpers/w.ts (added)');
      expect(r.summary).toContain(WEB_LINE);
    }, T);

    it('refuses draft rules naming a suite that is not configured, naming the rule and the known suites', async () => {
      withWebSuite();
      await lockRules('nope').catch(() => undefined);
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('R-cover-cap-001');
      expect(r.summary).toContain('"nope"');
      expect(r.summary).toContain('known suites: main, web');
      expect(existsSync(join(evRoot, '.lemmata/rules/cover-cap.rules.yaml'))).toBe(false);
      expect(existsSync(join(evRoot, '.lemmata/drafts/cover-cap.rules.yaml'))).toBe(true);
    }, T);

    it('refuses a contract module under the web evidence dir', async () => {
      withWebSuite();
      await lockRules();
      const bad = { ...entry(), module: 'test/web/lemmata/cover-cap/helpers/w.ts', export: 'w', signature: 'number' };
      put('.lemmata/drafts/cover-cap.contract.yaml', stringify({ specId: 'cover-cap', entries: [bad] }));
      const r = await acceptDrafts(evRoot, { allowChanges: true });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('is under the evidence dir test/web/lemmata');
    }, T);
  });
});

// A reached module (outside the evidence dir) that trips helper-registers-test: the store setup of verify.test.ts.
describe('lockAccept: approved findings in reached modules', () => {
  const T = 120_000;
  const STORE_LINE = 'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});';
  let dir: string;
  beforeEach(() => {
    const fixture = join(__dirname, '../fixtures/sample-app');
    dir = mkdtempSync(join(tmpdir(), 'lemmata-findings-'));
    for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
      cpSync(join(fixture, f), join(dir, f), { recursive: true, filter: skipTempFiles });
    }
    symlinkSync(join(fixture, 'node_modules'), join(dir, 'node_modules'), 'junction');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (rel: string, lines: string[]) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), lines.join('\n') + '\n');
  };
  const store = (lines: string[] = [STORE_LINE]) => {
    write('src/store.ts', ["const STORE = Symbol.for('sample-app.store');", ...lines, 'export const bump = (): number => (s.n = (s.n ?? 0) + 1);']);
    write('tests/lemmata/store.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { bump } from '../../src/store';",
      "it('store [R-demo-002]', () => { expect(bump()).toBeGreaterThan(0); });",
    ]);
  };
  const lockText = () => readFileSync(join(dir, '.lemmata/lock.json'), 'utf8');
  const baseline = () => (JSON.parse(lockText()) as { approvedFindings?: { file: string; code: string; count: number; text: string }[] }).approvedFindings;

  it('first lock records the finding and lists it under "recorded as approved at first lock — read each:"', async () => {
    store();
    const r = await lockAccept(dir);
    expect(r.exitCode).toBe(0);
    const b = baseline();
    expect(b).toEqual([expect.objectContaining({ file: 'src/store.ts', code: 'helper-registers-test', count: 1 })]);
    expect(b![0]!.text).toContain('globalThis');
    expect(r.summary).toContain(`recorded as approved at first lock — read each:\n  finding: src/store.ts:2 helper-registers-test — ${b![0]!.text}\n`);
    expect(r.summary).not.toContain('Changes approved:');
  }, T);

  it('a new finding after the first lock needs --allow-changes and is listed as "finding: <file>:<line> <code> — <text>"', async () => {
    expect((await lockAccept(dir)).exitCode).toBe(0);
    expect(baseline()).toBeUndefined();
    store();
    const before = lockText();
    const refused = await lockAccept(dir);
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('refusing to lock new or changed findings in reached modules; read each, then re-run with --allow-changes:');
    expect(refused.summary).toMatch(/\n {2}finding: src\/store\.ts:2 helper-registers-test — .*globalThis/);
    expect(refused.summary).not.toContain('first lock');
    expect(lockText()).toBe(before);
    // the caller's approved paths never exempt a finding
    expect((await lockAccept(dir, { approved: new Set(['src/store.ts', 'tests/lemmata/store.test.ts']) })).exitCode).toBe(2);
    const ok = await lockAccept(dir, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toMatch(/Changes approved:\n {2}finding: src\/store\.ts:2 helper-registers-test — /);
    expect(baseline()).toEqual([expect.objectContaining({ file: 'src/store.ts', code: 'helper-registers-test', count: 1 })]);
    expect((await lockAccept(dir)).exitCode).toBe(0);
  }, T);

  it('a finding whose line changed is new; one that moved is not', async () => {
    store();
    expect((await lockAccept(dir)).exitCode).toBe(0);
    const recorded = baseline();
    store(['// moved down a line', STORE_LINE]);
    const moved = await lockAccept(dir);
    expect(moved.exitCode).toBe(0);
    expect(baseline()).toEqual(recorded);
    store([STORE_LINE.replace('{ n?: number } =', '{ n?: number; m?: number } =')]);
    const changed = await lockAccept(dir);
    expect(changed.exitCode).toBe(2);
    expect(changed.summary).toMatch(/finding: src\/store\.ts:2 helper-registers-test — .*m\?: number/);
    expect((await lockAccept(dir, { allowChanges: true })).exitCode).toBe(0);
    expect(baseline()).toHaveLength(1);
    expect(baseline()![0]!.text).toContain('m?: number');
  }, T);

  it('a removed finding is dropped from the baseline without the flag', async () => {
    store();
    expect((await lockAccept(dir)).exitCode).toBe(0);
    expect(baseline()).toHaveLength(1);
    rmSync(join(dir, 'tests/lemmata/store.test.ts'));
    const r = await lockAccept(dir);
    expect(r.exitCode).toBe(0);
    expect(baseline()).toBeUndefined();
  }, T);

  it('a lock.json without approvedFindings is not a first lock: the finding needs --allow-changes', async () => {
    store();
    expect((await lockAccept(dir)).exitCode).toBe(0);
    const lock = JSON.parse(lockText()) as Record<string, unknown>;
    delete lock.approvedFindings;
    writeFileSync(join(dir, '.lemmata/lock.json'), JSON.stringify(lock, null, 2) + '\n');
    const r = await lockAccept(dir);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('new or changed findings in reached modules');
    expect(r.summary).toContain('finding: src/store.ts:2 helper-registers-test');
  }, T);
});

describe('acceptDrafts: conformance case sets', () => {
  const CASES = '.lemmata/conformance/R-cover-cap-001.cases.json';
  const DRAFT = '.lemmata/drafts/R-cover-cap-001.cases.json';
  const probes = { seed: 7, count: 6, generators: { count: { type: 'integer', min: 0, max: 100, edge: [36, 37] } } };
  const cases = (o: Record<string, unknown> = {}) => ({
    protocol: 1,
    rule: 'R-cover-cap-001',
    outcomes: ['accept', 'reject'],
    examples: [
      { id: 'ok', input: { count: 36 }, expect: 'accept' },
      { id: 'over', input: { count: 37 }, expect: 'reject' },
    ],
    probes,
    ...o,
  });
  async function setup(map: Record<string, string[]> = { 'R-cover-cap-001': ['api', 'web'] }) {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1), rule(2)] });
    const lines = ['conformance:', '  sites:', '    api:', '      label: API', '      run: node h.mjs', '    web:', '      label: Web', '      report: r-{rule}.json', '  rules:'];
    for (const [id, sites] of Object.entries(map)) lines.push(`    ${id}: [${sites.join(', ')}]`);
    writeFileSync(join(root, '.lemmata/config.yaml'), lines.join('\n') + '\n');
  }
  it('open points written into a locked file by hand become cases, also without a reference', async () => {
    await setup();
    putCases(cases());
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const locked = JSON.parse(readFileSync(join(root, CASES), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(root, CASES), JSON.stringify({ ...locked, openPoints: [{ asks: 'x', input: { count: 0 }, other: 'reject' }] }));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode, r.summary).toBe(0);
    const after = JSON.parse(readFileSync(join(root, CASES), 'utf8')) as { probeInputs: { id: string }[] };
    expect(after.probeInputs.map((p) => p.id)).toEqual([...(locked.probeInputs as { id: string }[]).map((p) => p.id), 'open-1']);
  });
  it('deleting the locked case file first does not get an exemption past the approval', async () => {
    await setup();
    putCases(cases());
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    rmSync(join(root, CASES));
    putCases(cases({ probes: { ...probes, notApplicable: { web: 'two digits' } } }));
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode, r.summary).toBe(2);
    expect(r.summary).toContain('conformance: R-cover-cap-001: web gets no generated inputs: two digits');
  });
  it('locking names each site that gets no generated inputs: the first time, and as a change to approve', async () => {
    await setup();
    const exempt = (web: string) => cases({ probes: { ...probes, notApplicable: { web } } });
    putCases(exempt('two digits'));
    const first = await acceptDrafts(root, { allowChanges: false });
    expect(first.exitCode, first.summary).toBe(0);
    expect(first.summary).toContain('R-cover-cap-001: web gets no generated inputs: two digits');
    putCases(exempt('no field'));
    const changed = await acceptDrafts(root, { allowChanges: false });
    expect(changed.exitCode).toBe(2);
    expect(changed.summary).toContain('conformance: R-cover-cap-001: web gets no generated inputs: no field');
    rmSync(join(root, DRAFT));
    const locked = JSON.parse(readFileSync(join(root, CASES), 'utf8')) as { probes: { notApplicable: Record<string, string> } };
    locked.probes.notApplicable = { api: 'by hand' };
    writeFileSync(join(root, CASES), JSON.stringify(locked));
    const byHand = await acceptDrafts(root, { allowChanges: false });
    expect(byHand.exitCode).toBe(2);
    expect(byHand.summary).toContain('conformance: R-cover-cap-001: api gets no generated inputs: by hand');
  });
  const putCases = (c: unknown, id = 'R-cover-cap-001') => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, `.lemmata/drafts/${id}.cases.json`), JSON.stringify(c, null, 2));
    writeFileSync(join(root, `.lemmata/drafts/${id}.cases.review.md`), '# review\n');
  };

  it('promotes the case set with its probes expanded, deterministically; drafts deleted; locked in lock.json', async () => {
    await setup();
    putCases(cases());
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain(CASES);
    const locked = JSON.parse(read(CASES)) as { probeInputs: unknown; examples: unknown };
    expect(locked.probeInputs).toEqual(expandProbes(probes));
    expect(locked.probeInputs).toHaveLength(6);
    expect(locked.examples).toEqual(cases().examples);
    expect(existsSync(join(root, '.lemmata/drafts'))).toBe(false);
    const lock = JSON.parse(read('.lemmata/lock.json')) as { files: Record<string, string> };
    expect(Object.keys(lock.files)).toContain(CASES);
    // the same draft again gives the same file: no change to approve
    putCases(cases());
    const again = await acceptDrafts(root, { allowChanges: false });
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(read(CASES))).toEqual(locked);
  });

  it('a draft that carries probeInputs is refused, nothing written', async () => {
    await setup();
    putCases(cases({ probeInputs: [{ id: 'p1', input: {} }] }));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/drafts/R-cover-cap-001.cases.json');
    expect(r.summary).toContain('probeInputs');
    expect(existsSync(join(root, CASES))).toBe(false);
    expect(existsSync(join(root, DRAFT))).toBe(true);
  });

  it.each([
    ['a case naming a site the rule does not have', { examples: [{ id: 'ok', input: {}, expect: 'accept', sites: ['ios'] }] }, '"ios"'],
    ['a site no example reaches', { examples: [{ id: 'ok', input: {}, expect: 'accept', sites: ['api'] }] }, 'no example applies to site web'],
    ['a not-applicable key the rule does not have', { examples: [{ id: 'ok', input: {}, expect: 'accept', notApplicable: { ios: 'x' } }] }, '"ios"'],
  ])('%s -> exit 2 naming the file, nothing written', async (_name, over, text) => {
    await setup();
    putCases(cases(over));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/drafts/R-cover-cap-001.cases.json');
    expect(r.summary).toContain(text);
    expect(existsSync(join(root, CASES))).toBe(false);
    expect(existsSync(join(root, '.lemmata/lock.json'))).toBe(false);
  });

  it('a case set for a rule with no sites in conformance.rules -> exit 2', async () => {
    await setup();
    putCases(cases({ rule: 'R-cover-cap-002' }), 'R-cover-cap-002');
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-002 has no sites in conformance.rules');
  });

  it('an invalid case draft -> exit 2 naming the file', async () => {
    await setup();
    putCases(cases({ outcomes: ['accept'] }));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001.cases.json');
    expect(r.summary).toContain('not in outcomes');
  });

  it('changing a locked case set needs --allow-changes and is listed', async () => {
    await setup();
    putCases(cases());
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const before = read(CASES);
    putCases(cases({ examples: [...cases().examples, { id: 'zero', input: { count: 0 }, expect: 'reject' }] }));
    const refused = await acceptDrafts(root, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('conformance: R-cover-cap-001 cases changed');
    expect(read(CASES)).toBe(before);
    expect(existsSync(join(root, DRAFT))).toBe(true);
    const ok = await acceptDrafts(root, { allowChanges: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.summary).toMatch(/Changes approved:[\s\S]*conformance: R-cover-cap-001 cases changed/);
    expect(read(CASES)).toContain('"zero"');
  });

  it('a probe count above 1000 -> exit 2 naming the file, nothing written', async () => {
    await setup();
    putCases(cases({ probes: { ...probes, count: 1001 } }));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001.cases.json');
    expect(r.summary).toContain('at most 1000');
    expect(existsSync(join(root, CASES))).toBe(false);
    expect(existsSync(join(root, '.lemmata/lock.json'))).toBe(false);
  });

  it('a case set for a superseded rule -> exit 2', async () => {
    await setup({ 'R-cover-cap-002': ['api'] });
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1), rule(2, { supersededBy: { rules: ['R-cover-cap-001'], reason: 'r' } })] });
    putCases(cases({ rule: 'R-cover-cap-002' }), 'R-cover-cap-002');
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('.lemmata/drafts/R-cover-cap-002.cases.json: R-cover-cap-002 is superseded');
    expect(existsSync(join(root, '.lemmata/conformance'))).toBe(false);
  });

  it('a case set for a rule the re-drafted rule set of the same accept drops -> exit 2', async () => {
    await setup();
    putDraft([rule(2)]);
    putCases(cases());
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-cover-cap-001 is not a locked rule or a rule being accepted');
    expect(existsSync(join(root, CASES))).toBe(false);
  });

  describe('hand edits to a locked case set need --allow-changes', () => {
    async function lockedOnce() {
      await setup();
      putCases(cases());
      expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    }
    const handEdit = () => writeFileSync(join(root, CASES), read(CASES).replace('"count": 36', '"count": 99'));

    it('edited, with the same draft again', async () => {
      await lockedOnce();
      handEdit();
      putCases(cases());
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(`edited since lock: ${CASES}`);
      expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
      expect(read(CASES)).not.toContain('"count": 99');
    });

    it('deleted, with the same draft again', async () => {
      await lockedOnce();
      rmSync(join(root, CASES));
      putCases(cases());
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(CASES);
      expect(existsSync(join(root, CASES))).toBe(false);
      expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
      expect(existsSync(join(root, CASES))).toBe(true);
    });

    it('edited, with no draft', async () => {
      await lockedOnce();
      handEdit();
      const r = await acceptDrafts(root, { allowChanges: false });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain(CASES);
      expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    });
  });

  it('--spec promotes only the case sets of that spec\'s rules', async () => {
    await setup({ 'R-cover-cap-001': ['api', 'web'], 'R-other-001': ['api'] });
    await saveRuleSet(root, { spec: SPEC2, specId: 'other', rules: [rule(1, { id: 'R-other-001', source: { file: SPEC2, line: 5 } })] });
    putCases(cases());
    putCases(cases({ rule: 'R-other-001' }), 'R-other-001');
    const r = await acceptDrafts(root, { allowChanges: false, spec: 'cover-cap' });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(root, CASES))).toBe(true);
    expect(existsSync(join(root, '.lemmata/conformance/R-other-001.cases.json'))).toBe(false);
    expect(draftFiles()).toEqual(['R-other-001.cases.json', 'R-other-001.cases.review.md']);
  });
});

describe('acceptDrafts: reference functions', () => {
  const ID = 'R-cover-cap-001';
  const CASES = `.lemmata/conformance/${ID}.cases.json`;
  const REF = `.lemmata/conformance/${ID}.reference.ts`;
  const reference = (limit = 36) => `export function reference(input: { count: number }): { outcome: 'accept' } | { outcome: 'reject' } {
  return input.count > ${limit} ? { outcome: 'reject' } : { outcome: 'accept' };
}
`;
  const cases = (o: Record<string, unknown> = {}) => ({
    protocol: 1, rule: ID, outcomes: ['accept', 'reject'],
    examples: [{ id: 'ok', input: { count: 30 }, expect: 'accept' }, { id: 'over', input: { count: 50 }, expect: 'reject' }],
    probes: { seed: 7, count: 6, generators: { count: { type: 'integer', min: 0, max: 100, edge: [36, 37] } } },
    ...o,
  });
  const draft = (name: string, text: string) => {
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts', name), text);
  };
  const putCases = (c: unknown = cases()) => draft(`${ID}.cases.json`, JSON.stringify(c, null, 2));
  const putReference = (text = reference()) => draft(`${ID}.reference.ts`, text);
  type Probe = { input: { count: number }; expect?: string };
  const probes = (): Probe[] => (JSON.parse(read(CASES)) as { probeInputs: Probe[] }).probeInputs;
  const follow = (limit: number) => probes().every((p) => p.expect === (p.input.count > limit ? 'reject' : 'accept'));
  const lockIsClean = async () => expect(await checkLock(root, await loadConfig(root))).toEqual([]);

  beforeEach(async () => {
    await saveRuleSet(root, { spec: SPEC, specId: 'cover-cap', rules: [rule(1), rule(2)] });
    writeFileSync(join(root, '.lemmata/config.yaml'), ['conformance:', '  sites:', '    api:', '      label: API', '      run: node h.mjs', '    web:', '      label: Web', '      run: node w.mjs', '  rules:', `    ${ID}: [api, web]`, ''].join('\n'));
  });
  const lockBoth = async () => {
    putCases();
    putReference();
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.summary).toContain(REF);
    expect(r.exitCode).toBe(0);
    return r;
  };

  it('locking again with nothing changed leaves a case file with open points as it is, byte for byte', async () => {
    putCases(cases({ openPoints: [{ asks: 'what 36 is', input: { count: 36 }, other: 'reject' }] }));
    putReference();
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const before = read(CASES);
    expect((JSON.parse(before) as { probeInputs: unknown[] }).probeInputs.at(-1)).toEqual({ id: 'open-1', input: { count: 36 }, open: true, expect: 'accept' });
    const again = await acceptDrafts(root, { allowChanges: false });
    expect(again.exitCode, again.summary).toBe(0);
    expect(read(CASES)).toBe(before);
    expect(await lockedReference(root, ID, CaseFileSchema.parse(JSON.parse(read(CASES))))).not.toBeNull();
    await lockIsClean();
  });
  it('locks the reference with an outcome on every probe, says how strong the cases are, and clears the drafts', async () => {
    const r = await lockBoth();
    expect(probes()).toHaveLength(6);
    expect(follow(36)).toBe(true);
    expect(read(REF)).toBe(reference());
    expect(r.summary).toMatch(new RegExp(`${ID}: cases catch \\d+/\\d+ planted mistakes`));
    expect(existsSync(join(root, '.lemmata/drafts'))).toBe(false);
    await lockIsClean();
    // nothing to do the second time, with or without the same drafts
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    putCases();
    putReference();
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
  });

  it('shares the probes out by outcome, and leaves them alone when nothing about them changed', async () => {
    // only six counts are accepted: all of them are used, and the rest goes to the other outcome
    putCases(cases({ examples: [{ id: 'ok', input: { count: 1 }, expect: 'accept' }, { id: 'over', input: { count: 50 }, expect: 'reject' }], probes: { ...cases().probes, count: 20 } }));
    putReference(reference(5));
    const r = await acceptDrafts(root, { allowChanges: false });
    expect(r.summary).toContain('probes by outcome: accept 6, reject 14');
    expect(probes().filter((p) => p.expect === 'accept')).toHaveLength(6);
    // as if another version had chosen and locked them: right outcomes are reason enough to keep them
    const file = JSON.parse(read(CASES)) as { probeInputs: Probe[]; probes: { generators: { count: { max: number } } } };
    writeFileSync(join(root, CASES), JSON.stringify({ ...file, probeInputs: file.probeInputs.slice(0, 19) }, null, 2) + '\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    expect(probes()).toHaveLength(19);
    // edited generators are a change to the cases: the probes are drawn again
    file.probes.generators.count.max = 4000;
    writeFileSync(join(root, CASES), JSON.stringify(file, null, 2) + '\n');
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(2);
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(Math.max(...probes().map((p) => p.input.count))).toBeGreaterThan(100);
    await lockIsClean();
  });

  it('a site added to the config does not block the accept; verify reports it as before', async () => {
    putCases(cases({ examples: cases().examples.map((e) => ({ ...e, sites: ['api', 'web'] })) }));
    putReference();
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const config = join(root, '.lemmata/config.yaml');
    writeFileSync(config, readFileSync(config, 'utf8').replace('  rules:', '    ios:\n      label: iOS\n      run: node i.mjs\n  rules:').replace('[api, web]', '[api, web, ios]'));
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
  });

  it('refuses while an example and the reference disagree, whatever the flag; offReference settles it', async () => {
    const examples = [...cases().examples, { id: 'form', input: { count: 20 }, expect: 'reject', sites: ['api'] }];
    putCases(cases({ examples }));
    putReference();
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('form: {"count":20} — example: reject — reference: accept');
    expect(existsSync(join(root, CASES))).toBe(false);
    putCases(cases({ examples: [...examples.slice(0, 2), { ...examples[2], offReference: 'the api stops at 10' }] }));
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
  });

  it('refuses a reference outside the language, one with no case set, and one for a rule without sites', async () => {
    putCases();
    putReference(reference().replace('input.count >', 'Date.now() >'));
    expect((await acceptDrafts(root, { allowChanges: true })).summary).toMatch(/drafts\/R-cover-cap-001\.reference\.ts: line 2: only functions of this file/);
    rmSync(join(root, '.lemmata/drafts', `${ID}.cases.json`));
    putReference();
    expect((await acceptDrafts(root, { allowChanges: true })).summary).toContain('has no case set');
    rmSync(join(root, '.lemmata/drafts'), { recursive: true });
    draft('R-cover-cap-002.reference.ts', reference());
    expect((await acceptDrafts(root, { allowChanges: true })).summary).toContain('R-cover-cap-002 has no sites');
  });

  it('a reference drafted alone needs --allow-changes on a locked case set and fills its probes', async () => {
    putCases();
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    expect(probes().every((p) => p.expect === undefined)).toBe(true);
    putReference();
    const refused = await acceptDrafts(root, { allowChanges: false });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain(`conformance: ${ID} reference added; 6 of 6 probe outcomes change`);
    expect(existsSync(join(root, REF))).toBe(false);
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(follow(36)).toBe(true);
  });

  it('new cases alone use the locked reference', async () => {
    await lockBoth();
    putCases(cases({ probes: { ...cases().probes, seed: 8 } }));
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(follow(36)).toBe(true);
  });

  it.each([[false], [true]])('a hand-edited locked reference never leaves old outcomes behind (--keep-drafts: %s)', async (keepDrafts) => {
    await lockBoth();
    writeFileSync(join(root, REF), reference(35));
    const refused = await acceptDrafts(root, { allowChanges: false, keepDrafts });
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain(`edited since lock: ${REF} (modified)`);
    expect(refused.summary).toContain('reference changed; 1 of 6 probe outcomes change');
    expect(follow(36)).toBe(true);
    const ok = await acceptDrafts(root, { allowChanges: true, keepDrafts });
    expect(ok.exitCode).toBe(0);
    expect(follow(35)).toBe(true);
    await lockIsClean();
  });

  it('a hand-edited reference is also recomputed when other drafts are accepted', async () => {
    await lockBoth();
    writeFileSync(join(root, REF), reference(35));
    putDraft([rule(1), rule(2), rule(3)]);
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(follow(35)).toBe(true);
  });

  it('a hand edit that makes the reference disagree with an example is refused', async () => {
    await lockBoth();
    writeFileSync(join(root, REF), reference(20));
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('1 example(s) and the reference disagree');
    expect(follow(36)).toBe(true);
  });

  it('deleting the locked reference takes the outcomes away', async () => {
    await lockBoth();
    rmSync(join(root, REF));
    const refused = await acceptDrafts(root, { allowChanges: false });
    expect(refused.summary).toContain('reference removed; 6 of 6 probe outcomes change');
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(probes().every((p) => p.expect === undefined)).toBe(true);
    await lockIsClean();
  });

  it('a lock that fails afterwards puts the locked files and the drafts back', async () => {
    await lockBoth();
    const before = [read(CASES), read(REF), read('.lemmata/lock.json')];
    putReference(reference(35));
    vi.mocked(lockAccept).mockResolvedValueOnce({ exitCode: 2, summary: 'boom' });
    const r = await acceptDrafts(root, { allowChanges: true });
    expect(r.summary).toContain('boom');
    expect([read(CASES), read(REF), read('.lemmata/lock.json')]).toEqual(before);
    expect(draftFiles()).toEqual([`${ID}.reference.ts`]);
    // the same without drafts: a hand edit stays, the case file it would have rewritten is put back
    rmSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, REF), reference(35));
    vi.mocked(lockAccept).mockResolvedValueOnce({ exitCode: 2, summary: 'boom' });
    expect((await acceptDrafts(root, { allowChanges: true })).summary).toContain('boom');
    expect(read(CASES)).toBe(before[0]);
  });

  it('--spec takes only the references of that spec', async () => {
    putCases();
    putReference();
    draft('R-other-001.reference.ts', reference());
    expect((await acceptDrafts(root, { allowChanges: false, spec: 'cover-cap' })).exitCode).toBe(0);
    expect(draftFiles()).toEqual(['R-other-001.reference.ts']);
  });
});

describe('acceptDrafts outside a lemmata project', () => {
  it('refuses a folder without .lemmata/ (e.g. run from inside .lemmata/) and writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lemmata-noproj-'));
    try {
      for (const keepDrafts of [false, true]) {
        const r = await acceptDrafts(dir, { allowChanges: true, keepDrafts });
        expect(r.exitCode).toBe(2);
        expect(r.summary).toMatch(/no \.lemmata\/ folder in .*: run from the repository root \(or pass --root\)/);
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
