import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { loadConfig } from '../../src/config.js';
import { runInit } from '../../src/init/command.js';
import { CostMeter } from '../../src/llm/meter.js';
import { computeLock, writeLock } from '../../src/lock/lock.js';
import type { Rule, RuleSet } from '../../src/rules/schema.js';
import { superpowersAdapter } from '../../src/specs/superpowers.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const SPEC = 'docs/superpowers/specs/2026-02-01-cap-design.md';
const SPEC2 = 'docs/superpowers/specs/2026-02-02-two-design.md';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sp-initcmd-'));
  cpSync(join(__dirname, '../fixtures/init-repo'), root, { recursive: true, filter: skipTempFiles });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rule = (id: string, file = SPEC): Rule => ({
  id,
  statement: 'A call returns at most 36 covers.',
  source: { file, line: 5 },
  kind: 'limit',
  criticality: 'money',
  pinned: { limit: 36 },
  target_level: 'L2',
  witness: null,
});
const setOf = (specId: string, file: string, id: string): RuleSet => ({ spec: file, specId, rules: [rule(id, file)] });
function writeSet(dir: 'rules' | 'drafts', set: RuleSet): void {
  mkdirSync(join(root, '.lemmata', dir), { recursive: true });
  writeFileSync(join(root, '.lemmata', dir, `${set.specId}.rules.yaml`), stringify(set));
}
function listing(dir: string, base = ''): string[] {
  return readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listing(dir, join(base, e.name)) : [join(base, e.name).replaceAll('\\', '/')],
  );
}
const extracted = {
  rules: [
    {
      statement: 'A call returns at most 36 covers.',
      line: 5,
      quote: 'at most 36 covers',
      kind: 'limit',
      criticality: 'money',
      witness: 'x',
      vague: [],
      existingId: null,
    },
  ],
};
const audited = (verdict = 'unclear') => ({
  results: [{ ruleId: 'R-cap-001', verdict, file: null, line: null, quote: null, explanation: 'x' }],
});
const deps = (llm: ReturnType<typeof fakeLlm>, meter?: CostMeter) => ({ adapter: superpowersAdapter, llm, meter });
const REPORT = '.lemmata/reports/init/cap.md';

describe('runInit', () => {
  it('extracts when nothing is locked or drafted, and writes only the report', async () => {
    const before = listing(root);
    const llm = fakeLlm({ 'extract:cap': extracted, 'init-files:cap': { files: [] }, 'init-audit:cap': audited() });
    const r = await runInit(root, deps(llm), {});
    expect(r.exitCode).toBe(0);
    expect(llm.calls.map((c) => c.label)).toEqual(['extract:cap', 'init-files:cap', 'init-audit:cap']);
    expect(readFileSync(join(root, REPORT), 'utf8')).toContain('Rules: extracted');
    expect(r.summary).toContain('rules: extracted');
    expect(listing(root).filter((f) => !before.includes(f))).toEqual([REPORT]);
  });

  it('uses a draft set without extracting', async () => {
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-001'));
    const llm = fakeLlm({ 'init-files:cap': { files: [] }, 'init-audit:cap': audited() });
    const r = await runInit(root, deps(llm), {});
    expect(r.exitCode).toBe(0);
    expect(llm.calls.map((c) => c.label)).not.toContain('extract:cap');
    expect(readFileSync(join(root, REPORT), 'utf8')).toContain('Rules: draft');
  });

  it('prefers a locked set, and flags a lock that is not clean', async () => {
    writeSet('rules', setOf('cap', SPEC, 'R-cap-001'));
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-009'));
    await writeLock(root, await computeLock(root, await loadConfig(root)));
    const llm = fakeLlm({ 'init-files:cap': { files: [] }, 'init-audit:cap': audited() });
    expect((await runInit(root, deps(llm), {})).exitCode).toBe(0);
    const clean = readFileSync(join(root, REPORT), 'utf8');
    expect(clean).toContain('Rules: locked');
    expect(clean).not.toContain('lock not clean');

    writeSet('rules', { ...setOf('cap', SPEC, 'R-cap-001'), rules: [{ ...rule('R-cap-001'), statement: 'changed' }] });
    const r = await runInit(root, deps(fakeLlm({ 'init-files:cap': { files: [] }, 'init-audit:cap': audited() })), {});
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(root, REPORT), 'utf8')).toContain('Rules: locked (lock not clean)');
  });

  it('does not audit a superseded rule', async () => {
    const set = setOf('cap', SPEC, 'R-cap-001');
    set.rules.push({ ...rule('R-cap-002'), supersededBy: { rules: ['R-cap-001'], reason: 'replaced' } });
    writeSet('rules', set);
    await writeLock(root, await computeLock(root, await loadConfig(root)));
    const llm = fakeLlm({ 'init-files:cap': { files: [] }, 'init-audit:cap': audited() });
    expect((await runInit(root, deps(llm), {})).exitCode).toBe(0);
    const audit = llm.calls.filter((c) => c.label === 'init-audit:cap');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.user).toContain('R-cap-001');
    expect(audit[0]!.user).not.toContain('R-cap-002');
  });

  it('--spec unknown -> exit 2 listing known specs', async () => {
    const r = await runInit(root, deps(fakeLlm({})), { spec: 'nope' });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('unknown spec "nope"');
    expect(r.summary).toContain(SPEC);
  });

  it('cost ceiling before the second spec -> exit 2, first report kept', async () => {
    writeFileSync(join(root, SPEC2), '# Two\n\n- Something must hold.\n');
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-001'));
    writeSet('drafts', setOf('two', SPEC2, 'R-two-001'));
    const meter = new CostMeter(root, 0.015);
    const llm = fakeLlm(
      { 'init-files:cap': { files: [] }, 'init-audit:cap': audited(), 'init-files:two': { files: [] }, 'init-audit:two': audited() },
      { meter },
    );
    const r = await runInit(root, deps(llm, meter), {});
    expect(r.exitCode).toBe(2);
    expect(existsSync(join(root, REPORT))).toBe(true);
    expect(existsSync(join(root, '.lemmata/reports/init/two.md'))).toBe(false);
    expect(r.summary).toContain('not done');
    expect(r.summary).toMatch(/not done[^\n]*two/);
    expect(r.summary).toContain('cap:');
  });

  it('--expect reports found X/Y', async () => {
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-001'));
    writeFileSync(
      join(root, 'expect.yaml'),
      stringify({ deviations: [{ id: 'D1', spec: SPEC, file: 'src/cap.ts', lines: [2, 2] }] }),
    );
    const llm = fakeLlm({
      'init-files:cap': { files: [] },
      'init-audit:cap': {
        results: [{ ruleId: 'R-cap-001', verdict: 'violated', file: 'src/cap.ts', line: 2, quote: 'COVER_LIMIT = 40', explanation: 'x' }],
      },
    });
    const r = await runInit(root, deps(llm), { expect: 'expect.yaml' });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('found 1/1');
  });

  it('--expect only scores the specs audited in this run', async () => {
    writeFileSync(join(root, SPEC2), '# Two\n\n- Something must hold.\n');
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-001'));
    writeSet('drafts', setOf('two', SPEC2, 'R-two-001'));
    writeFileSync(
      join(root, 'expect.yaml'),
      stringify({
        deviations: [
          { id: 'D1', spec: SPEC, file: 'src/cap.ts', lines: [2, 2] },
          { id: 'D2', spec: SPEC2, file: 'src/two.ts', lines: [1, 1] },
        ],
      }),
    );
    const llm = fakeLlm({
      'init-files:cap': { files: [] },
      'init-audit:cap': {
        results: [{ ruleId: 'R-cap-001', verdict: 'violated', file: 'src/cap.ts', line: 2, quote: 'COVER_LIMIT = 40', explanation: 'x' }],
      },
    });
    const r = await runInit(root, deps(llm), { spec: SPEC, expect: 'expect.yaml' });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('found 1/1');
    expect(r.summary).not.toContain('D2');
  });

  it('--expect accepts an absolute path outside the root', async () => {
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-001'));
    const outside = mkdtempSync(join(tmpdir(), 'sp-expect-'));
    try {
      const file = join(outside, 'expect.yaml');
      writeFileSync(file, stringify({ deviations: [{ id: 'D1', spec: SPEC, file: 'src/cap.ts', lines: [2, 2] }] }));
      const llm = fakeLlm({ 'init-files:cap': { files: [] }, 'init-audit:cap': audited() });
      const r = await runInit(root, deps(llm), { expect: file });
      expect(r.exitCode).toBe(0);
      expect(r.summary).toContain('found 0/1');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('--spec accepts backslash and ./ forms of the path', async () => {
    writeSet('drafts', setOf('cap', SPEC, 'R-cap-001'));
    for (const form of ['.\\' + SPEC.replaceAll('/', '\\'), './' + SPEC]) {
      const llm = fakeLlm({ 'init-files:cap': { files: [] }, 'init-audit:cap': audited() });
      const r = await runInit(root, deps(llm), { spec: form });
      expect(r.exitCode, form).toBe(0);
    }
  });

  it('a bad --expect file -> exit 2 before any LLM call', async () => {
    const llm = fakeLlm({});
    const r = await runInit(root, deps(llm), { expect: 'missing.yaml' });
    expect(r.exitCode).toBe(2);
    expect(llm.calls).toHaveLength(0);
  });
});
