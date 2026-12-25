import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { AdapterError } from '../../src/adapters/types.js';
import { loadConfig } from '../../src/config.js';
import { runEvidence } from '../../src/evidence/command.js';
import { directTargets } from '../../src/evidence/imports.js';
import { openMutationCache, ruleCacheKey } from '../../src/evidence/mutationCache.js';
import { ruleTestFiles } from '../../src/evidence/survivorList.js';
import type { SurvivorRecord } from '../../src/evidence/survivors.js';
import { CostMeter } from '../../src/llm/meter.js';
import { CostCeilingError } from '../../src/llm/types.js';
import { acceptDrafts } from '../../src/lock/draft.js';
import type { Rule, RuleSet } from '../../src/rules/schema.js';
import { saveRuleSet } from '../../src/rules/store.js';
import { superpowersAdapter } from '../../src/specs/superpowers.js';
import { lockAccept } from '../../src/verify.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';
import { removeDir } from '../helpers/removeDir.js';

const FIXTURE = join(__dirname, '../fixtures/ev-repo');
const SPEC = 'docs/superpowers/specs/2026-01-02-cover-cap-design.md';
const LABEL = 'evidence:cover-cap';
const T = 120_000;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-ev-'));
  cpSync(FIXTURE, root, { recursive: true, filter: (s) => !/node_modules/.test(s) && skipTempFiles(s) });
  symlinkSync(join(FIXTURE, 'node_modules'), join(root, 'node_modules'), 'junction');
});
// The trial runs real vitest by default; on Windows its workers can hold the dir a moment after the run.
afterEach(() => removeDir(root));

const rule = (n: number, o: Partial<Rule>): Rule => ({
  id: `R-cover-cap-00${n}`,
  statement: 's',
  source: { file: SPEC, line: 18 },
  kind: 'limit',
  // Blocking (in the default blockOn): plain `evidence` drafts only blocking rules without evidence.
  criticality: 'money',
  pinned: {},
  target_level: 'L2',
  witness: null,
  ...o,
});
const RULES: Rule[] = [
  rule(1, { statement: 'The covers endpoint must create at most 36 covers per call', pinned: { 'covers per call': 36 } }),
  rule(2, { statement: 'Refund amounts must be stored in integer cents', kind: 'data' }),
  rule(3, { statement: 'A refund must never exceed the amount the customer paid' }),
];

async function lockRules(rules: Rule[] = RULES): Promise<void> {
  const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules };
  // accept refuses a supersededBy marker in a rules draft: a marked set is written as a hand edit of the locked set
  if (rules.some((r) => r.supersededBy !== undefined)) {
    await saveRuleSet(root, set);
    expect((await lockAccept(root)).exitCode).toBe(0);
    return;
  }
  mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
  writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
  expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
}

/** A locked case set, reference and link of a rule. */
async function lockLink(id = 'R-cover-cap-003'): Promise<string> {
  writeFileSync(join(root, 'src/money.ts'), "export const NOTE = 'hidden-value';\nexport function capRefund(paid: number, asked: number): number {\n  const hiddenBody = 1;\n  return Math.min(paid, asked) * hiddenBody;\n}\n");
  const at = (kind: string): string => join(root, `.lemmata/conformance/${id}.${kind}`);
  mkdirSync(join(root, '.lemmata/conformance'), { recursive: true });
  const int = { type: 'integer', min: 0, max: 9 };
  writeFileSync(at('cases.json'), JSON.stringify({ protocol: 1, rule: id, outcomes: ['value'], examples: [{ id: 'a', input: { paid: 1, asked: 2 }, expect: { value: 1 } }], probes: { seed: 1, count: 2, generators: { paid: int, asked: int } } }));
  writeFileSync(at('reference.ts'), "type Input = { asked: number; paid: number };\ntype Outcome = { outcome: 'value'; value: number };\nexport function reference(input: Input): Outcome { return { outcome: 'value', value: Math.min(input.asked, input.paid) }; }\n");
  writeFileSync(at('link.ts'), "import { capRefund } from '../../src/money.js';\nexport function link(input: { paid: number; asked: number }): { outcome: string; value?: number } {\n  return { outcome: 'value', value: capRefund(input.paid, input.asked) };\n}\n");
  const r = await lockAccept(root, { allowChanges: true });
  expect(r.exitCode, r.summary).toBe(0);
  return at('link.ts');
}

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
const good = {
  files: [{ path: 'R-cover-cap-001.test.ts', content: TEST_001 }],
  contract: [
    {
      module: 'src/covers.ts',
      export: 'pickCovers',
      signature: 'function pickCovers(clips: string[]): string[]',
      rules: ['R-cover-cap-001'],
      origin: 'existing',
    },
    {
      module: 'src/refund.ts',
      export: 'clampRefund',
      signature: '(paid: number, asked: number) => number',
      rules: ['R-cover-cap-003'],
      origin: 'proposed',
    },
  ],
  skipped: [
    { ruleId: 'R-cover-cap-002', reason: 'storage format is not observable' },
    { ruleId: 'R-cover-cap-003', reason: 'needs the refund module' },
  ],
};
const run = (llm: ReturnType<typeof fakeLlm>, opts: { spec?: string; rules?: string[] } = {}) =>
  runEvidence(root, { adapter: superpowersAdapter, llm }, opts);
const draft = (p: string) => join(root, '.lemmata/drafts', p);

describe('runEvidence', () => {
  it('drafts the three outputs and writes nothing to the evidence dir', async () => {
    await lockRules();
    const meter = new CostMeter(root, 10);
    const llm = fakeLlm({ [LABEL]: good }, { meter });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm, meter }, {});
    expect(r.exitCode).toBe(0);
    expect(existsSync(draft('evidence/cover-cap/R-cover-cap-001.test.ts'))).toBe(true);
    expect(existsSync(draft('cover-cap.contract.yaml'))).toBe(true);
    const md = readFileSync(draft('cover-cap.evidence-review.md'), 'utf8');
    expect(md).toContain('## Proposed interfaces');
    expect(md).toContain('src/refund.ts');
    expect(md).toContain('## Skipped');
    expect(md).toMatch(/cost \$/);
    expect(existsSync(join(root, 'tests'))).toBe(false);
    expect(existsSync(join(root, '.lemmata/contracts'))).toBe(false);
  }, T);

  it('gives the model declarations of src/covers.ts and no body line', async () => {
    await lockRules();
    const llm = fakeLlm({ [LABEL]: good });
    await run(llm);
    const user = llm.calls[0]!.user;
    expect(user).toContain('export declare function pickCovers(clips: string[]): string[];');
    for (const token of ['secretBodyMarker', '.slice(', 'return ']) expect(user).not.toContain(token);
  }, T);

  it('shows the writer the function a locked link names, without its body or its string values', async () => {
    await lockRules();
    await lockLink();
    const llm = fakeLlm({ [LABEL]: good });
    const r = await run(llm);
    expect(llm.calls, r.summary).toHaveLength(1);
    const user = llm.calls[0]!.user;
    expect(user).toContain('export declare function capRefund(paid: number, asked: number): number;');
    expect(user).toContain('- R-cover-cap-003: src/money.ts#capRefund');
    expect(user).not.toContain('- R-cover-cap-001: src/');
    for (const s of ['hiddenBody', 'hidden-value']) expect(user).not.toContain(s);
  }, T);

  it.each(['changed', 'added', 'removed'])('refuses a link %s after the lock, before any call', async (how) => {
    await lockRules();
    const file = await lockLink();
    const other = file.replace('003', '001');
    if (how === 'changed') appendFileSync(file, '// edited\n');
    else if (how === 'added') writeFileSync(other, readFileSync(file, 'utf8'));
    else await rm(file);
    const llm = fakeLlm({ [LABEL]: good });
    const r = await run(llm);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain(`.lemmata/conformance/R-cover-cap-${how === 'added' ? '001' : '003'}.link.ts`);
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('also gives the model the declarations of existing test harnesses in the repo, not of test files', async () => {
    await lockRules();
    writeFileSync(join(root, 'src/covers.test.ts'), 'export const notThisOne = 1;\n');
    mkdirSync(join(root, 'src/testing'), { recursive: true });
    writeFileSync(join(root, 'src/testing/harness.ts'), 'export function makeCoverHarness(): { clips: string[] } {\n  const hiddenBody = 1;\n  return { clips: [] };\n}\n');
    const llm = fakeLlm({ [LABEL]: good });
    await run(llm);
    const user = llm.calls[0]!.user;
    expect(user).toContain('--- src/testing/harness.ts');
    expect(user).toContain('export declare function makeCoverHarness');
    expect(user).not.toContain('hiddenBody');
    expect(user).not.toContain('notThisOne');
  }, T);

  it('refuses a rules file edited after the lock, before any call', async () => {
    await lockRules();
    const f = join(root, '.lemmata/rules/cover-cap.rules.yaml');
    writeFileSync(f, readFileSync(f, 'utf8') + '# edited\n');
    const llm = fakeLlm({ [LABEL]: good });
    const r = await run(llm);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('cover-cap.rules.yaml');
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('removes leftovers of an interrupted trial first: trial dirs beside the evidence dir, wrapper configs in the root', async () => {
    await lockRules();
    const stale = join(root, 'tests', 'lemmata-trial-0123456789ab', 'cover-cap');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'R-cover-cap-001.test.ts'), TEST_001);
    writeFileSync(join(root, '.lemmata-vitest-lemmata-AbC123.config.mjs'), 'export default {};\n');
    const r = await run(fakeLlm({ [LABEL]: good }), { rules: ['R-cover-cap-001'] });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(root, 'tests', 'lemmata-trial-0123456789ab'))).toBe(false);
    expect(existsSync(join(root, '.lemmata-vitest-lemmata-AbC123.config.mjs'))).toBe(false);
  }, T);

  it('refuses when nothing is locked', async () => {
    const llm = fakeLlm({});
    const r = await run(llm);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('not locked');
    expect(llm.calls).toHaveLength(0);
  });

  it('skips already tagged rules by default; --rule selects them anyway', async () => {
    await lockRules();
    mkdirSync(join(root, 'tests/lemmata/cover-cap'), { recursive: true });
    writeFileSync(join(root, 'tests/lemmata/cover-cap/R-cover-cap-001.test.ts'), TEST_001);
    const llm = fakeLlm({ [LABEL]: good });
    await run(llm);
    expect(llm.calls[0]!.user).not.toMatch(/R-cover-cap-001 \[kind/);
    expect(llm.calls[0]!.user).toMatch(/R-cover-cap-002 \[kind/);
    const llm2 = fakeLlm({ [LABEL]: good });
    await run(llm2, { rules: ['R-cover-cap-001'] });
    expect(llm2.calls[0]!.user).toMatch(/R-cover-cap-001 \[kind/);
    expect(llm2.calls[0]!.user).not.toMatch(/R-cover-cap-002 \[kind/);
  }, T);

  it('drafts only blocking rules by default and says how many others were left out; --all drafts them too', async () => {
    const set: RuleSet = {
      spec: SPEC,
      specId: 'cover-cap',
      rules: [RULES[0]!, { ...RULES[1]!, criticality: 'normal' }, { ...RULES[2]!, criticality: 'normal' }],
    };
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const llm = fakeLlm({ [LABEL]: good });
    const r = await run(llm);
    expect(r.exitCode).toBe(0);
    expect(llm.calls[0]!.user).toMatch(/R-cover-cap-001 \[kind/);
    expect(llm.calls[0]!.user).not.toMatch(/R-cover-cap-002 \[kind/);
    expect(llm.calls[0]!.user).not.toMatch(/R-cover-cap-003 \[kind/);
    expect(r.summary).toContain('2 non-blocking rules without evidence left out (--all drafts them too)');
    const llm2 = fakeLlm({ [LABEL]: good });
    await runEvidence(root, { adapter: superpowersAdapter, llm: llm2 }, { all: true });
    for (const n of [1, 2, 3]) expect(llm2.calls[0]!.user).toMatch(new RegExp(`R-cover-cap-00${n} \\[kind`));
  }, T);

  it('only non-blocking rules left: nothing to write, and the summary points at --all', async () => {
    const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules: [{ ...RULES[1]!, criticality: 'normal' }] };
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const llm = fakeLlm({});
    const r = await run(llm);
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('nothing to write');
    expect(r.summary).toContain('1 non-blocking rule without evidence left out (--all drafts them too)');
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('a finished run records its rule count and cost in costs.jsonl', async () => {
    await lockRules();
    const meter = new CostMeter(root, 10);
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: good }, { meter, costUsd: 0.5 }), meter }, {});
    expect(r.exitCode).toBe(0);
    const lines = readFileSync(join(root, '.lemmata/costs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const runLine = lines.find((l) => l.label === 'evidence-run');
    expect(runLine).toMatchObject({ runId: meter.runId, rules: 3, runCostUsd: 0.5 });
    // Not a call: summing costUsd over the file still gives what was spent.
    expect(runLine.costUsd).toBeUndefined();
  }, T);

  const pastRuns = (runs: { rules: number; runCostUsd: number }[]) => {
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(
      join(root, '.lemmata/costs.jsonl'),
      runs.map((r, i) => JSON.stringify({ ts: `2026-12-0${i + 1}T00:00:00Z`, runId: `r${i}`, label: 'evidence-run', ...r }) + '\n').join(''),
    );
  };

  it('before any call, says how many rules it drafts and estimates the cost from past runs', async () => {
    await lockRules();
    pastRuns([
      { rules: 10, runCostUsd: 4 },
      { rules: 10, runCostUsd: 6 },
    ]);
    const notes: string[] = [];
    const llm = fakeLlm({ [LABEL]: good });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { onPlan: (l) => notes.push(l) });
    expect(r.exitCode).toBe(0);
    expect(notes.join('')).toContain('drafting 3 rules in 1 spec; estimated cost ~$1.50 ($0.50 per rule over the last 2 runs)');
  }, T);

  it('without past runs the plan says there is no estimate yet', async () => {
    await lockRules();
    const notes: string[] = [];
    await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: good }) }, { onPlan: (l) => notes.push(l) });
    expect(notes.join('')).toContain('drafting 3 rules in 1 spec; no cost estimate yet (no earlier evidence run recorded)');
  }, T);

  it('an estimate above costCeilingUsd stops before any call', async () => {
    await lockRules();
    pastRuns([{ rules: 1, runCostUsd: 3 }]);
    writeFileSync(join(root, '.lemmata/config.yaml'), 'costCeilingUsd: 5\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const llm = fakeLlm({ [LABEL]: good });
    const r = await run(llm);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('estimated cost ~$9.00 for 3 rules is above costCeilingUsd $5.00');
    expect(r.summary).toContain('--spec or --rule');
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('nothing selected -> exit 0 nothing to write', async () => {
    await lockRules();
    mkdirSync(join(root, 'tests/lemmata/cover-cap'), { recursive: true });
    writeFileSync(
      join(root, 'tests/lemmata/cover-cap/all.md'),
      'a [R-cover-cap-001] [R-cover-cap-002] [R-cover-cap-003]\n',
    );
    const llm = fakeLlm({});
    const r = await run(llm);
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('nothing to write');
    expect(llm.calls).toHaveLength(0);
  }, T);

  describe('with a superseded rule', () => {
    const SUPERSEDED = [RULES[0]!, RULES[1]!, { ...RULES[2]!, supersededBy: { rules: ['R-cover-cap-001', 'R-cover-cap-002'], reason: 'replaced' } }];

    it('a plain run does not draft it', async () => {
      await lockRules(SUPERSEDED);
      const llm = fakeLlm({ [LABEL]: good });
      expect((await run(llm)).exitCode).toBe(0);
      expect(llm.calls[0]!.user).toContain('R-cover-cap-001');
      expect(llm.calls[0]!.user).not.toContain('R-cover-cap-003');
    }, T);

    it('--rule naming it -> exit 2, no LLM call', async () => {
      await lockRules(SUPERSEDED);
      const llm = fakeLlm({});
      const r = await run(llm, { rules: ['R-cover-cap-003'] });
      expect(r.exitCode).toBe(2);
      expect(r.summary).toContain('R-cover-cap-003 is superseded by R-cover-cap-001, R-cover-cap-002; no evidence drafted');
      expect(llm.calls).toHaveLength(0);
    }, T);

    it('a dangling marker is treated as active', async () => {
      await lockRules([RULES[0]!, RULES[1]!, { ...RULES[2]!, supersededBy: { rules: ['R-nowhere-001'], reason: 'gone' } }]);
      const llm = fakeLlm({ [LABEL]: good });
      expect((await run(llm, { rules: ['R-cover-cap-003'] })).exitCode).toBe(0);
      expect(llm.calls[0]!.user).toContain('R-cover-cap-003');
    }, T);
  });

  it('unknown rule or spec -> exit 2 naming it', async () => {
    await lockRules();
    const a = await run(fakeLlm({}), { rules: ['R-nope-001'] });
    expect(a.exitCode).toBe(2);
    expect(a.summary).toContain('R-nope-001');
    const b = await run(fakeLlm({}), { spec: 'nope' });
    expect(b.exitCode).toBe(2);
    expect(b.summary).toContain('nope');
  }, T);

  it('a cost ceiling error is exit 2 and lists the spec as not done', async () => {
    await lockRules();
    const llm = fakeLlm({ [LABEL]: new CostCeilingError(1, 1, LABEL) });
    const r = await run(llm);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('cost ceiling reached');
    expect(r.summary).toContain('not done');
    expect(r.summary).toContain('cover-cap');
    expect(existsSync(draft('cover-cap.contract.yaml'))).toBe(false);
  }, T);

  it('merges the locked contract with new entries (draft wins)', async () => {
    await lockRules();
    mkdirSync(join(root, '.lemmata/contracts'), { recursive: true });
    writeFileSync(
      join(root, '.lemmata/contracts/cover-cap.contract.yaml'),
      stringify({
        specId: 'cover-cap',
        entries: [
          { module: 'src/old.ts', export: 'old', signature: '() => void', rules: [], origin: 'plan' },
          { module: 'src/refund.ts', export: 'clampRefund', signature: '() => string', rules: [], origin: 'plan' },
        ],
      }),
    );
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0); // contracts are locked content now
    const r = await run(fakeLlm({ [LABEL]: good }));
    expect(r.exitCode).toBe(0);
    const yaml = readFileSync(draft('cover-cap.contract.yaml'), 'utf8');
    expect(yaml).toContain('src/old.ts');
    expect(yaml).toContain('(paid: number, asked: number) => number');
    expect(yaml).not.toContain('() => string');
  }, T);

  it('a write error drops half-written drafts for the spec, including an old review', async () => {
    await lockRules();
    mkdirSync(draft('.'), { recursive: true });
    writeFileSync(draft('cover-cap.evidence-review.md'), 'stale review');
    // A directory where the draft contract goes makes saveContract fail after the test files are written.
    mkdirSync(draft('cover-cap.contract.yaml'));
    const r = await run(fakeLlm({ [LABEL]: good }));
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/not done[^\n]*cover-cap/);
    expect(existsSync(draft('evidence/cover-cap'))).toBe(false);
    expect(existsSync(draft('cover-cap.evidence-review.md'))).toBe(false);
  }, T);

  it('an error inside a later spec stops the run but keeps the summary of finished specs', async () => {
    await lockRules();
    const zeta: RuleSet = { spec: SPEC, specId: 'zeta', rules: [rule(1, { id: 'R-zeta-001' })] };
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/zeta.rules.yaml'), stringify(zeta));
    expect((await acceptDrafts(root, { allowChanges: false })).exitCode).toBe(0);
    const inner = fakeLlm({ [LABEL]: good, 'evidence:zeta': good });
    const llm = {
      ...inner,
      call: async <T,>(c: Parameters<typeof inner.call<T>>[0]) => {
        const r = await inner.call(c);
        writeFileSync(join(root, 'tsconfig.json'), '{ not json');
        return r;
      },
    };
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, {});
    expect(r.exitCode).toBe(2);
    expect(existsSync(draft('cover-cap.contract.yaml'))).toBe(true);
    expect(r.summary).toContain('cover-cap');
    expect(r.summary).toMatch(/not done[^\n]*zeta/);
    expect(r.summary).toContain('tsconfig');
  }, T);
});

describe('runEvidence trial run at HEAD', () => {
  const WRONG_001 = TEST_001.replace('caps at 36 covers', 'caps at 35 covers').replace('toHaveLength(36)', 'toHaveLength(35)');
  const REPAIR = 'evidence-trial-repair:cover-cap';
  const NO_REPAIR = { files: [], contract: [], skipped: [] };
  const trial = (llm: ReturnType<typeof fakeLlm>) => runEvidence(root, { adapter: superpowersAdapter, llm }, { trial: true });
  const withFile = (content: string) => ({ ...good, files: [{ path: 'R-cover-cap-001.test.ts', content }] });
  const review = () => readFileSync(draft('cover-cap.evidence-review.md'), 'utf8');
  // Content-driven runner: a file containing the RED marker fails, any other passes. Records every call's env.
  const MARK = '/' + '*RED*' + '/';
  const fakeRunner = () => {
    const envs: (NodeJS.ProcessEnv | undefined)[] = [];
    return {
      envs,
      typecheck: async () => [],
      runTests: async (r: string, files: string[], o?: { env?: NodeJS.ProcessEnv }) => {
        envs.push(o?.env);
        const outcomes = files.map((f) => {
          const id = /(R-[a-z-]+-\d{3})\.test\.ts$/.exec(f)![1]!;
          const red = readFileSync(join(r, f), 'utf8').includes(MARK);
          return red
            ? {
                file: f,
                name: `cap [${id}]`,
                status: 'fail' as const,
                ruleIds: [id],
                message: 'AssertionError: expected 50 to be less than or equal to 36',
                assertion: true,
              }
            : { file: f, name: `cap [${id}]`, status: 'pass' as const, ruleIds: [id] };
        });
        return { outcomes, witnessed: new Map(), runErrors: [] as string[], loadFailures: [], properties: new Map() };
      },
    };
  };
  const exec = (llm: ReturnType<typeof fakeLlm>, runner: ReturnType<typeof fakeRunner>, opts: { trial?: boolean } = {}) =>
    runEvidence(root, { adapter: superpowersAdapter, llm, runner }, opts);

  it('trial unset: off by default, says why, runs no trial', async () => {
    await lockRules();
    const runner = fakeRunner();
    const r = await exec(fakeLlm({ [LABEL]: good }), runner);
    expect(r.exitCode).toBe(0);
    expect(runner.envs).toEqual([]);
    expect(r.summary).toContain('trial at HEAD: off (default; turn on with evidence.trial: true or --trial)');
    expect(review()).toMatch(/## Trial at HEAD: off\s+Off by default:/);
    expect(review()).not.toContain('## Possible code bugs');
    expect(r.summary).not.toContain('ran against the current code');
  }, T);

  it('trial unset with a .env in the repo: off with the default reason, not a secret-files reason', async () => {
    await lockRules();
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    const runner = fakeRunner();
    const r = await exec(fakeLlm({ [LABEL]: good }), runner);
    expect(runner.envs).toEqual([]);
    expect(r.summary).toContain('trial at HEAD: off (default; turn on with evidence.trial: true or --trial)');
    expect(r.summary).not.toContain('secret files');
    expect(review()).not.toContain('secret files');
  }, T);

  it('evidence.trial: true in config runs the trial', async () => {
    await lockRules();
    writeFileSync(join(root, '.lemmata/config.yaml'), 'evidence:\n  trial: true\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const runner = fakeRunner();
    const r = await exec(fakeLlm({ [LABEL]: good }), runner);
    expect(runner.envs.length).toBeGreaterThan(0);
    expect(r.summary).toContain('trial at HEAD: 1/1 rules green');
  }, T);

  it('--trial runs even with a .env', async () => {
    await lockRules();
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    const runner = fakeRunner();
    const r = await exec(fakeLlm({ [LABEL]: good }), runner, { trial: true });
    expect(runner.envs.length).toBeGreaterThan(0);
    expect(r.summary).toMatch(/trial at HEAD: 1\/1 rules green, 0 kept as possible code bugs, 0 dropped as red/);
    expect(r.summary).not.toContain('secret files');
  }, T);

  it('trial turned on runs with the allowlist env', async () => {
    await lockRules();
    const runner = fakeRunner();
    const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'x';
    try {
      const r = await exec(fakeLlm({ [LABEL]: good }), runner, { trial: true });
      expect(r.summary).toContain('trial at HEAD: 1/1 rules green');
      expect(runner.envs.length).toBeGreaterThan(0);
      for (const e of runner.envs) expect(e).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = before;
    }
  }, T);

  const withPrepare = (prepare: string) => {
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(join(root, '.lemmata/config.yaml'), 'verify:' + String.fromCharCode(10) + '  prepare: ' + JSON.stringify(prepare) + String.fromCharCode(10));
  };

  const nodeCmd = (code: string) => `"${process.execPath}" -e "${code}"`;

  it('a prepare failure ends the run with exit 1 before any model call or trial', async () => {
    withPrepare(nodeCmd("console.error('no build'); process.exit(2)"));
    await lockRules();
    const runner = fakeRunner();
    const llm = fakeLlm({ [LABEL]: good });
    const r = await exec(llm, runner, { trial: true });
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/^lemmata: prepare failed: exit 2: /);
    expect(r.summary).toContain('no build');
    expect(r.summary.split('prepare failed')).toHaveLength(2);
    expect(runner.envs).toEqual([]);
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('prepare runs once before the trial; with the trial off it does not run', async () => {
    withPrepare(nodeCmd("require('fs').appendFileSync('prepared.txt','x')"));
    await lockRules();
    const r = await exec(fakeLlm({ [LABEL]: good }), fakeRunner(), { trial: false });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(root, 'prepared.txt'))).toBe(false);
    const r2 = await exec(fakeLlm({ [LABEL]: good }), fakeRunner(), { trial: true });
    expect(r2.exitCode).toBe(0);
    expect(readFileSync(join(root, 'prepared.txt'), 'utf8')).toBe('x');
  }, T);

  it('--no-trial (opts.trial false) runs no tests and says trial off', async () => {
    await lockRules();
    const runner = fakeRunner();
    const r = await exec(fakeLlm({ [LABEL]: good }), runner, { trial: false });
    expect(r.exitCode).toBe(0);
    expect(runner.envs).toEqual([]);
    expect(r.summary).toContain('trial at HEAD: off (--no-trial)');
    expect(r.summary).not.toContain('secret files');
    expect(r.summary).not.toContain('ran against the current code');
    expect(review()).toContain('## Trial at HEAD: off');
    expect(review()).toMatch(/## Trial at HEAD: off\s+Turned off for this run with --no-trial\./);
  }, T);

  it('the footer says what the trial env is, never that secrets were stripped, and only when a batch ran', async () => {
    await lockRules();
    const r = await exec(fakeLlm({ [LABEL]: good }), fakeRunner(), { trial: true });
    expect(r.summary).toContain(
      'The drafted tests ran against the current code with only basic system environment variables. This is not isolation: the tests can read any file your account can read.',
    );
    expect(r.summary).not.toMatch(/strip/i);
    const broken = {
      typecheck: async () => [],
      runTests: async () => {
        throw new AdapterError('vitest not found');
      },
    };
    const r2 = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: good }), runner: broken }, { trial: true });
    expect(r2.summary).toContain('could not run');
    expect(r2.summary).not.toContain('ran against the current code');
  }, T);

  it('config evidence.trial false turns it off; opts.trial true turns it back on', async () => {
    await lockRules();
    writeFileSync(join(root, '.lemmata/config.yaml'), 'evidence:\n  trial: false\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const off = fakeRunner();
    const r1 = await exec(fakeLlm({ [LABEL]: good }), off);
    expect(off.envs).toEqual([]);
    expect(r1.summary).toContain('trial at HEAD: off (evidence.trial is false)');
    expect(review()).toMatch(/## Trial at HEAD: off\s+Turned off in \.lemmata\/config\.yaml \(evidence: \{ trial: false \}\)\./);
    const on = fakeRunner();
    const r2 = await exec(fakeLlm({ [LABEL]: good }), on, { trial: true });
    expect(on.envs.length).toBeGreaterThan(0);
    expect(r2.summary).toContain('trial at HEAD: 1/1 rules green');
  }, T);

  it('a configured wiring file that does not exist is listed under Problems', async () => {
    await lockRules();
    writeFileSync(join(root, '.lemmata/config.yaml'), 'evidence:\n  wiring: [src/nope.ts]\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const r = await exec(fakeLlm({ [LABEL]: good }), fakeRunner(), { trial: false });
    expect(r.summary).toContain('1 problems');
    expect(review()).toMatch(/## Problems\s+- src\/nope\.ts: wiring file from evidence\.wiring not found; it was not sent to the writer/);
  }, T);

  it('evidence.guides: a guide file reaches the writer and the review; a missing one is a problem', async () => {
    await lockRules();
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs/testing.md'), 'To reach review: grant, then drain.\n');
    writeFileSync(join(root, '.lemmata/config.yaml'), 'evidence:\n  guides: [docs/testing.md, docs/nope.md]\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const llm = fakeLlm({ [LABEL]: good });
    const r = await exec(llm, fakeRunner(), { trial: false });
    expect(llm.calls[0]!.user).toContain('To reach review: grant, then drain.');
    expect(r.summary).toContain('1 problems');
    expect(review()).toMatch(/- docs\/nope\.md: guide file from evidence\.guides not found; it was not sent to the writer/);
    expect(review()).toMatch(/## Testing guides sent to the writer\s+- docs\/testing\.md/);
  }, T);

  it('modules imported by declared files reach the writer as declarations and are listed in the review', async () => {
    await lockRules();
    writeFileSync(join(root, 'src/clip.ts'), 'export interface Clip { id: string; lengthMs: number }\n');
    writeFileSync(
      join(root, 'src/covers.ts'),
      readFileSync(join(root, 'src/covers.ts'), 'utf8') +
        "import type { Clip } from './clip.js';\nexport function longest(clips: Clip[]): Clip | undefined { return clips[0]; }\n",
    );
    const llm = fakeLlm({ [LABEL]: good });
    await exec(llm, fakeRunner(), { trial: false });
    expect(llm.calls[0]!.user).toContain('lengthMs: number');
    expect(review()).toMatch(/## Imported modules added to the declarations\s+- src\/clip\.ts/);
  }, T);

  it("the locked contract's modules keep their string values; plan-only files, imported files and harnesses stay redacted", async () => {
    await lockRules();
    writeFileSync(join(root, 'src/secrets.ts'), 'export const API_KEY = "sk-imported-do-not-send";\n');
    mkdirSync(join(root, 'test-support'), { recursive: true });
    writeFileSync(join(root, 'test-support/harness.ts'), 'export const HARNESS_TOKEN = "harness-do-not-send";\n');
    writeFileSync(
      join(root, 'src/covers.ts'),
      readFileSync(join(root, 'src/covers.ts'), 'utf8') +
        "import { API_KEY } from './secrets.js';\nexport const KIT = ['kit-hat', 'kit-glasses'] as const;\nexport const key = API_KEY;\n" +
        'export const SESSION_SECRET = "own-secret-do-not-send";\n',
    );
    // Named in the plan text only: not a target.
    writeFileSync(join(root, 'src/settings.ts'), 'export const MODE = "plan-only-do-not-send";\n');
    appendFileSync(join(root, 'docs/superpowers/plans/2026-01-03-cover-cap.md'), '\nSettings live in `src/settings.ts`.\n');
    mkdirSync(join(root, '.lemmata/contracts'), { recursive: true });
    writeFileSync(
      join(root, '.lemmata/contracts/cover-cap.contract.yaml'),
      stringify({
        specId: 'cover-cap',
        entries: [{ module: 'src/covers.ts', export: 'pickCovers', signature: '(ids: string[]) => string[]', rules: [], origin: 'plan' }],
      }),
    );
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const llm = fakeLlm({ [LABEL]: good });
    await exec(llm, fakeRunner(), { trial: false });
    const user = llm.calls[0]!.user;
    expect(user).toContain('"kit-hat"');
    expect(user).toContain('export declare const API_KEY: string;');
    expect(user).toContain('export declare const HARNESS_TOKEN: string;');
    expect(user).toContain('export declare const SESSION_SECRET: string;');
    expect(user).toContain('export declare const MODE: string;');
    expect(user).not.toContain('do-not-send');
    expect(review()).toMatch(/## Declarations sent with their string values\s+- src\/covers\.ts\n\n/);
  }, T);

  it('imported modules beyond 30 are listed as not sent', async () => {
    await lockRules();
    const names = Array.from({ length: 31 }, (_, i) => `m${String(i).padStart(2, '0')}`);
    for (const n of names) writeFileSync(join(root, `src/${n}.ts`), `export type ${n.toUpperCase()} = 1;\n`);
    writeFileSync(
      join(root, 'src/covers.ts'),
      readFileSync(join(root, 'src/covers.ts'), 'utf8') + names.map((n) => `import type {} from './${n}.js';`).join('\n') + '\n',
    );
    const llm = fakeLlm({ [LABEL]: good });
    await exec(llm, fakeRunner(), { trial: false });
    expect(llm.calls[0]!.user).toContain('M29');
    expect(llm.calls[0]!.user).not.toContain('M30');
    expect(review()).toMatch(/## Imported modules not sent \(limit of 30\)\s+- src\/m30\.ts/);
  }, T);

  it("the spec's evidence helpers reach the writer with their comments; product function comments do not", async () => {
    await lockRules();
    mkdirSync(join(root, 'tests/lemmata/cover-cap/helpers'), { recursive: true });
    writeFileSync(
      join(root, 'tests/lemmata/cover-cap/helpers/clips.ts'),
      '/** Takes bare clip names, not paths. */\nexport function clips(n: number): string[] { return []; }\n',
    );
    writeFileSync(
      join(root, 'src/covers.ts'),
      '/** Claims to keep input order. */\n' + readFileSync(join(root, 'src/covers.ts'), 'utf8'),
    );
    const llm = fakeLlm({ [LABEL]: good });
    await exec(llm, fakeRunner(), { trial: false });
    expect(llm.calls[0]!.user).toContain('Takes bare clip names, not paths.');
    expect(llm.calls[0]!.user).not.toContain('Claims to keep input order.');
  }, T);

  it('a secret-looking file listed as a guide is refused, listed under Problems, and never reaches the model', async () => {
    await lockRules();
    writeFileSync(join(root, '.env'), 'API_KEY=do-not-send\n');
    writeFileSync(join(root, '.lemmata/config.yaml'), 'evidence:\n  trial: false\n  guides: [.env]\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0);
    const llm = fakeLlm({ [LABEL]: good });
    const r = await exec(llm, fakeRunner());
    expect(llm.calls.map((c) => c.user).join('')).not.toContain('do-not-send');
    expect(r.summary).toContain('1 problems');
    expect(review()).toMatch(/- \.env: not sent to the writer: looks like a secret file/);
  }, T);

  it('summary says how to turn the trial off, and no longer how to turn it on', async () => {
    await lockRules();
    const r = await exec(fakeLlm({ [LABEL]: good }), fakeRunner(), { trial: true });
    expect(r.summary).toContain('--no-trial');
    expect(r.summary).not.toContain('Pass --trial');
  }, T);

  it('runs the drafts against the current code and says how many rules are green; leaves no trial files', async () => {
    await lockRules();
    const r = await trial(fakeLlm({ [LABEL]: good }));
    expect(r.exitCode).toBe(0);
    expect(r.summary).toMatch(/trial at HEAD: 1\/1 rules green, 0 kept as possible code bugs, 0 dropped as red/);
    const md = review();
    expect(md).not.toContain('## Dropped');
    expect(md).not.toContain('## Possible code bugs');
    expect(existsSync(join(root, 'tests'))).toBe(false);
  }, T);

  it('drops a draft test that is still red at HEAD after the repair, and lists its failure', async () => {
    await lockRules();
    const r = await trial(fakeLlm({ [LABEL]: withFile(WRONG_001), [REPAIR]: NO_REPAIR }));
    expect(r.exitCode).toBe(0);
    expect(r.summary).toMatch(/trial at HEAD: 0\/1 rules green, 0 kept as possible code bugs, 1 dropped as red/);
    const md = review();
    expect(md).toContain('## Dropped: red at HEAD after repair');
    expect(md).toContain('R-cover-cap-001');
    expect(md).toContain('caps at 35 covers [R-cover-cap-001]');
    expect(existsSync(draft('evidence/cover-cap/R-cover-cap-001.test.ts'))).toBe(false);
    expect(existsSync(join(root, 'tests'))).toBe(false);
  }, T);

  it('keeps existing helpers reachable for the drafts and leaves the evidence dir as it was', async () => {
    await lockRules();
    const helperDir = join(root, 'tests/lemmata/cover-cap/helpers');
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, 'clips.ts'), 'export const forty = (): string[] => Array.from({ length: 40 }, (_, i) => String(i));\n');
    const usesHelper = TEST_001.replace(
      "import { pickCovers } from '../../../src/covers.js';",
      "import { pickCovers } from '../../../src/covers.js';\nimport { forty } from './helpers/clips.js';",
    ).replace('const clips = Array.from({ length: 40 }, (_, i) => String(i));', 'const clips = forty();');
    const r = await trial(fakeLlm({ [LABEL]: withFile(usesHelper) }));
    expect(r.exitCode).toBe(0);
    expect(r.summary).toMatch(/trial at HEAD: 1\/1 rules green/);
    expect(readdirSync(join(root, 'tests/lemmata')).sort()).toEqual(['cover-cap']);
  }, T);

  it('a runner error is reported in the summary and the review, not a failed command', async () => {
    await lockRules();
    const runner = {
      typecheck: async () => [],
      runTests: async () => {
        throw new AdapterError('vitest not found');
      },
    };
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: good }), runner }, { trial: true });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('could not run');
    expect(r.summary).toContain('vitest not found');
    const md = review();
    expect(md).toContain('## Trial could not run');
    expect(md).toContain('vitest not found');
    expect(existsSync(join(root, 'tests'))).toBe(false);
  }, T);

  it('review lists possible code bugs, repaired, dropped and wiring files', async () => {
    await lockRules();
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/container.ts'), 'export const container = {};\n');
    const red = (id: string) => TEST_001.split('R-cover-cap-001').join(id).replace('const clips', MARK + '\n    const clips');
    const [a, b, c] = ['R-cover-cap-001', 'R-cover-cap-002', 'R-cover-cap-003'] as [string, string, string];
    const entry = {
      module: 'src/covers.ts',
      export: 'pickCovers',
      signature: 'function pickCovers(clips: string[]): string[]',
      rules: [a, b, c],
      origin: 'existing',
    };
    const first = { files: [a, b, c].map((id) => ({ path: `${id}.test.ts`, content: red(id) })), contract: [entry], skipped: [] };
    const repair = {
      files: [{ path: `${b}.test.ts`, content: TEST_001.split('R-cover-cap-001').join(b) }],
      contract: [entry],
      skipped: [],
      codeBreaksRule: [{ ruleId: a, reason: 'pickCovers returns all 40 clips; the rule says at most 36' }],
    };
    const r = await exec(fakeLlm({ [LABEL]: first, [REPAIR]: repair }), fakeRunner(), { trial: true });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toMatch(/trial at HEAD: 1\/3 rules green, 1 kept as possible code bugs, 1 dropped as red/);
    const md = review();
    const at = (h: string) => {
      const i = md.indexOf(h);
      expect(i, h).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at('## Possible code bugs'),
      at('## Repaired at HEAD: check the assertion still says what the rule says'),
      at('## Dropped: red at HEAD after repair'),
      at('## Wiring files sent to the writer'),
    ];
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(md).toContain('pickCovers returns all 40 clips; the rule says at most 36');
    expect(md).toContain('- src/container.ts');
    expect(md).toMatch(/Dropped[\s\S]*R-cover-cap-003[\s\S]*expected 50 to be less than or equal to 36/);
    expect(md).not.toContain('## Not trialled');
  }, T);
});

describe('runEvidence per suite', () => {
  const WEB_TEST = TEST_001.split('R-cover-cap-001').join('R-cover-cap-003').replace("'../../../src/covers.js'", "'../../../../src/covers.js'");
  const webGood = {
    files: [{ path: 'R-cover-cap-003.test.ts', content: WEB_TEST }],
    contract: [{ ...good.contract[0]!, rules: ['R-cover-cap-003'] }],
    skipped: [],
  };
  const NG = JSON.stringify({
    projects: {
      app: {
        architect: {
          test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.json', setupFiles: ['src/test-setup.ts'] } },
        },
      },
    },
  });
  const CONFIG = 'suites:\n  web:\n    evidenceDir: test/web/lemmata\n    runner: angular\n    description: Browser-side rules of the Angular app\n';
  async function lockWebRules(extraConfig = ''): Promise<void> {
    writeFileSync(join(root, 'angular.json'), NG);
    writeFileSync(join(root, 'src/test-setup.ts'), 'export {};\n');
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(join(root, '.lemmata/config.yaml'), CONFIG + extraConfig);
    const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules: [RULES[0]!, RULES[1]!, { ...RULES[2]!, suite: 'web' }] };
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
    // the first lock lists the web setup file (no runtime import guard): it needs the flag
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
  }
  const countingRunner = () => {
    const calls: string[][] = [];
    return {
      calls,
      typecheck: async () => [],
      runTests: async (_r: string, files: string[]) => {
        calls.push(files);
        return { outcomes: [], witnessed: new Map(), runErrors: [] as string[], loadFailures: [], properties: new Map() };
      },
    };
  };

  it('without --suite only main rules are written; the summary points at the web suite', async () => {
    await lockWebRules();
    const llm = fakeLlm({ [LABEL]: good });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { trial: false });
    expect(r.exitCode).toBe(0);
    const user = llm.calls[0]!.user;
    expect(user).toMatch(/R-cover-cap-001 \[kind/);
    expect(user).not.toMatch(/R-cover-cap-003 \[kind/);
    expect(user).not.toContain('Test environment');
    expect(r.summary).toContain('1 rule(s) in suite web: run lemmata evidence --suite web');
    expect(existsSync(draft('evidence-web'))).toBe(false);
  }, T);

  it('--suite web writes only web rules to evidence-web, never runs the trial, and says why in the review', async () => {
    await lockWebRules('evidence:\n  trial: true\n');
    const runner = countingRunner();
    const llm = fakeLlm({ [LABEL]: webGood });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm, runner }, { suite: 'web', trial: true });
    expect(r.exitCode).toBe(0);
    expect(runner.calls).toEqual([]);
    const user = llm.calls[0]!.user;
    expect(user).toMatch(/R-cover-cap-003 \[kind/);
    expect(user).not.toMatch(/R-cover-cap-001 \[kind/);
    expect(user).toContain('Test environment');
    expect(user).toContain('Browser-side rules of the Angular app');
    expect(user).toContain('Tests run with ng test (Vitest, jsdom, Angular TestBed); src/test-setup.ts already runs; name files R-<id>.test.ts');
    expect(user).toContain('Test files live in test/web/lemmata/cover-cap/');
    expect(existsSync(draft('evidence-web/cover-cap/R-cover-cap-003.test.ts'))).toBe(true);
    expect(existsSync(draft('evidence'))).toBe(false);
    expect(existsSync(draft('cover-cap.evidence-review.md'))).toBe(false);
    const md = readFileSync(draft('cover-cap@web.evidence-review.md'), 'utf8');
    expect(md).toContain('Trial at HEAD: off (web suite: no runtime import guard)');
    expect(r.summary).toContain('trial at HEAD: off (web suite: no runtime import guard)');
    expect(r.summary).toContain('.lemmata/drafts/evidence-web/cover-cap/');
    expect(r.summary).not.toContain('in suite web');
    // the drafts are accepted into the web evidence dir
    const acc = await acceptDrafts(root, { allowChanges: false });
    expect(acc.exitCode).toBe(0);
    expect(existsSync(join(root, 'test/web/lemmata/cover-cap/R-cover-cap-003.test.ts'))).toBe(true);
  }, T);

  it('unknown --suite is exit 2 naming the known suites', async () => {
    await lockWebRules();
    const llm = fakeLlm({});
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { suite: 'nope' });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('unknown suite "nope"');
    expect(r.summary).toContain('main, web');
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('a rule tagged in any suite dir counts as having evidence', async () => {
    await lockWebRules();
    mkdirSync(join(root, 'test/web/lemmata/cover-cap'), { recursive: true });
    writeFileSync(join(root, 'test/web/lemmata/cover-cap/notes.md'), 'a [R-cover-cap-003]\n');
    expect((await lockAccept(root, { allowChanges: true })).exitCode).toBe(0); // a hand-written web file needs the flag
    const llm = fakeLlm({});
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { suite: 'web' });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('nothing to write');
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('a tag in another suite dir does not count: the rule is written for its own suite', async () => {
    await lockWebRules();
    mkdirSync(join(root, 'tests/lemmata/cover-cap'), { recursive: true });
    writeFileSync(join(root, 'tests/lemmata/cover-cap/notes.md'), 'a [R-cover-cap-003]\n');
    expect((await lockAccept(root)).exitCode).toBe(0);
    const llm = fakeLlm({ [LABEL]: webGood });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { suite: 'web' });
    expect(r.exitCode).toBe(0);
    expect(llm.calls[0]!.user).toMatch(/R-cover-cap-003 \[kind/);
  }, T);

  it('specs foo and foo.web: the web review of foo never touches the main review of foo.web', async () => {
    writeFileSync(join(root, 'angular.json'), NG);
    writeFileSync(join(root, 'src/test-setup.ts'), 'export {};\n');
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/config.yaml'), CONFIG);
    const foo: RuleSet = { spec: SPEC, specId: 'foo', rules: [rule(1, { id: 'R-foo-001', suite: 'web' })] };
    const fooWeb: RuleSet = { spec: SPEC, specId: 'foo.web', rules: [rule(1, { id: 'R-foo-web-001' })] };
    writeFileSync(join(root, '.lemmata/drafts/foo.rules.yaml'), stringify(foo));
    writeFileSync(join(root, '.lemmata/drafts/foo.web.rules.yaml'), stringify(fooWeb));
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0); // first lock: the web setup file needs the flag
    const skip = (id: string) => ({ files: [], contract: [], skipped: [{ ruleId: id, reason: 'not reachable' }] });

    const main = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ 'evidence:foo.web': skip('R-foo-web-001') }) }, { spec: 'foo.web', trial: false });
    expect(main.exitCode).toBe(0);
    const mainReview = readFileSync(draft('foo.web.evidence-review.md'), 'utf8');
    expect(mainReview).toContain('# Evidence review: foo.web');

    const web = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ 'evidence:foo': skip('R-foo-001') }) }, { spec: 'foo', suite: 'web' });
    expect(web.exitCode).toBe(0);
    expect(readFileSync(draft('foo@web.evidence-review.md'), 'utf8')).toContain('# Evidence review: foo');
    expect(readFileSync(draft('foo.web.evidence-review.md'), 'utf8')).toBe(mainReview);

    expect((await acceptDrafts(root, { allowChanges: false, spec: 'foo' })).exitCode).toBe(0);
    expect(existsSync(draft('foo@web.evidence-review.md'))).toBe(false);
    expect(readFileSync(draft('foo.web.evidence-review.md'), 'utf8')).toBe(mainReview);
  }, T);

  it('a rule in a non-main suite is refused', async () => {
    await lockWebRules();
    const llm = fakeLlm({});
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { rules: ['R-cover-cap-001', 'R-cover-cap-003'], survivors: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('--survivors is for main-suite rules only');
    expect(r.summary).toContain('R-cover-cap-003 is in suite web');
    expect(r.summary).not.toContain('R-cover-cap-001 is in suite');
    expect(llm.calls).toHaveLength(0);
    const r2 = await runEvidence(root, { adapter: superpowersAdapter, llm }, { rules: ['R-cover-cap-003'], survivors: true, suite: 'web' });
    expect(r2.exitCode).toBe(2);
    expect(r2.summary).toContain('--survivors is for main-suite rules only');
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('a web run keeps the contract entries the main run drafted for main rules', async () => {
    await lockWebRules();
    const extra = { module: 'src/extra.ts', export: 'extra', signature: '() => number', rules: ['R-cover-cap-001'], origin: 'proposed' };
    const mainGood = { ...good, contract: [...good.contract, extra] };
    expect((await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: mainGood }) }, { trial: false })).exitCode).toBe(0);
    expect(readFileSync(draft('cover-cap.contract.yaml'), 'utf8')).toContain('src/extra.ts');
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: webGood }) }, { suite: 'web' });
    expect(r.exitCode).toBe(0);
    const yaml = readFileSync(draft('cover-cap.contract.yaml'), 'utf8');
    expect(yaml).toContain('src/extra.ts');
    expect(yaml).toContain('R-cover-cap-001');
    expect(yaml).toContain('R-cover-cap-003');
  }, T);
  it("a web run keeps the draft's and the locked scopes of main rules", async () => {
    await lockWebRules();
    mkdirSync(draft(''), { recursive: true });
    writeFileSync(draft('cover-cap.contract.yaml'), stringify({ specId: 'cover-cap', entries: [], scopes: { 'R-cover-cap-002': ['src/covers.ts#pickCovers'] } }));
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect((await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: good }) }, { trial: false })).exitCode).toBe(0);
    // what an earlier main run proposed for a main rule
    const yamlPath = draft('cover-cap.contract.yaml');
    const prior = parse(readFileSync(yamlPath, 'utf8'));
    writeFileSync(yamlPath, stringify({ ...prior, scopes: { ...prior.scopes, 'R-cover-cap-001': ['src/covers.ts#pickCovers'] } }));
    expect((await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: webGood }) }, { suite: 'web' })).exitCode).toBe(0);
    expect(parse(readFileSync(yamlPath, 'utf8')).scopes).toEqual({
      'R-cover-cap-001': ['src/covers.ts#pickCovers'],
      'R-cover-cap-002': ['src/covers.ts#pickCovers'],
    });
  }, T);
});

describe('runEvidence vitest package suite', () => {
  const PKG = 'shop/worker';
  const WORKER_TEST = TEST_001.split('R-cover-cap-001').join('R-cover-cap-003');
  const workerGood = {
    files: [{ path: 'R-cover-cap-003.test.ts', content: WORKER_TEST }],
    contract: [{ ...good.contract[0]!, module: `${PKG}/src/covers.ts`, rules: ['R-cover-cap-003'] }],
    skipped: [],
  };
  async function lockWorkerRules(): Promise<void> {
    mkdirSync(join(root, PKG, 'src'), { recursive: true });
    writeFileSync(join(root, PKG, 'package.json'), '{"name":"worker","private":true,"type":"module"}');
    cpSync(join(FIXTURE, 'tsconfig.json'), join(root, PKG, 'tsconfig.json'));
    cpSync(join(FIXTURE, 'src/covers.ts'), join(root, PKG, 'src/covers.ts'));
    mkdirSync(join(root, '.lemmata'), { recursive: true });
    writeFileSync(
      join(root, '.lemmata/config.yaml'),
      ['suites:', '  worker:', '    runner: vitest', `    root: ${PKG}`, `    evidenceDir: ${PKG}/tests/lemmata`, '    description: Cloudflare Worker rules', ''].join('\n'),
    );
    const set: RuleSet = { spec: SPEC, specId: 'cover-cap', rules: [RULES[0]!, RULES[1]!, { ...RULES[2]!, suite: 'worker' }] };
    mkdirSync(join(root, '.lemmata/drafts'), { recursive: true });
    writeFileSync(join(root, '.lemmata/drafts/cover-cap.rules.yaml'), stringify(set));
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
  }

  it("evidence --suite worker drafts into the suite's evidence dir with trial off", async () => {
    await lockWorkerRules();
    // a helper from an earlier batch: its declarations are read with the package's tsconfig
    mkdirSync(join(root, PKG, 'tests/lemmata/cover-cap/helpers'), { recursive: true });
    writeFileSync(join(root, PKG, 'tests/lemmata/cover-cap/helpers/clips.ts'), 'export function clips(n: number): string[] { return []; }\n');
    // the repo root's tsconfig does not parse: the drafts and declarations never read it
    writeFileSync(join(root, 'tsconfig.json'), '{ "compilerOptions": { "strict": ');
    const runner = { calls: [] as string[][], typecheck: async () => [], runTests: async () => { throw new Error('no trial for a vitest suite'); } };
    const llm = fakeLlm({ [LABEL]: workerGood });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm, runner }, { suite: 'worker', trial: true });
    expect(r.summary).toContain('1 files, 0 problems');
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('trial at HEAD: off (worker suite: trial at HEAD not available for package-root suites)');
    expect(r.summary).not.toContain('no runtime import guard');
    const md = readFileSync(draft('cover-cap@worker.evidence-review.md'), 'utf8');
    expect(md).toContain('## Trial at HEAD: off (worker suite: trial at HEAD not available for package-root suites)');
    expect(md).toContain('The worker suite runs its tests in the package shop/worker; lemmata does not run its drafted tests at HEAD, so they are never run before review. Read them before accepting.');
    expect(md).not.toContain('no runtime import guard');
    expect(r.summary).toContain('.lemmata/drafts/evidence-worker/cover-cap/');
    expect(llm.calls[0]!.user).toContain('export declare function clips(n: number): string[];');
    expect(existsSync(draft('evidence-worker/cover-cap/R-cover-cap-003.test.ts'))).toBe(true);
    const acc = await acceptDrafts(root, { allowChanges: true });
    expect(acc.exitCode).toBe(0);
    expect(existsSync(join(root, PKG, 'tests/lemmata/cover-cap/R-cover-cap-003.test.ts'))).toBe(true);
  }, T);

  it('the prompt says tests run in the package root', async () => {
    await lockWorkerRules();
    const llm = fakeLlm({ [LABEL]: workerGood });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { suite: 'worker' });
    expect(r.exitCode).toBe(0);
    const user = llm.calls[0]!.user;
    expect(user).toContain('Test environment (suite worker):');
    expect(user).toContain('Cloudflare Worker rules');
    expect(user).toContain(`Tests run with vitest in the package ${PKG}`);
    expect(user).toContain(`Test files live in ${PKG}/tests/lemmata/cover-cap/`);
    expect(user).not.toContain('ng test');
  }, T);
});

describe('runEvidence --survivors', () => {
  // Keep the cache files these tests write out of the user's real cache dir.
  const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  beforeAll(() => {
    const base = mkdtempSync(join(tmpdir(), 'lemmata-ev-cache-'));
    process.env.LOCALAPPDATA = base;
    process.env.XDG_CACHE_HOME = base;
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const ID = 'R-cover-cap-001';
  const EV = 'tests/lemmata/cover-cap';
  const STALE = (id: string) =>
    `no current survivor list for ${id}: run lemmata verify --cache first (code, tests or config changed since, or it was never scored)`;
  const rec = (line: number): SurvivorRecord => ({
    file: 'src/covers.ts',
    line,
    column: 3,
    endLine: line,
    endColumn: 9,
    mutator: 'ArithmeticOperator',
    original: `36 + ${line}`,
    replacement: `36 - ${line}`,
    function: 'pickCovers',
    chain: ['pickCovers'],
    why: 'survived',
  });
  const MUTANTS_TEST = TEST_001.replace('caps at 36 covers', 'keeps the first 36 clips');
  const answer = (extra: Record<string, unknown> = {}) => ({
    files: [{ path: `${ID}.test.ts`, content: MUTANTS_TEST }],
    contract: [good.contract[0]!],
    skipped: [],
    ...extra,
  });
  const put = (rel: string, text: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  /** What `verify --cache` leaves behind for the rule: an entry under its current key with a survivor list. */
  async function store(
    id: string,
    survivors: SurvivorRecord[],
    score = { covered: 100, killed: 10 },
    counts: Record<string, { covered: number; killed: number }> = {},
  ): Promise<void> {
    const config = await loadConfig(root);
    const files = await ruleTestFiles(root, config, id);
    const targets = new Set([...directTargets(root, files, config.evidenceDir, config.verify.tsconfig).values()].flatMap((s) => [...s]));
    const key = ruleCacheKey(root, files, config, targets);
    expect(key).not.toBeNull();
    const cache = openMutationCache(root);
    cache.set(id, key!, { ...score, survivors, counts });
    await cache.save();
  }
  async function setup(): Promise<void> {
    put(`${EV}/${ID}.test.ts`, TEST_001);
    await lockRules();
  }
  /** setup(), then lock a contract for the spec that gives the rule `scope`. */
  async function setupScoped(scope: string[]): Promise<void> {
    await setup();
    mkdirSync(draft(''), { recursive: true });
    writeFileSync(draft('cover-cap.contract.yaml'), stringify({ specId: 'cover-cap', entries: [], scopes: { [ID]: scope } }));
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
  }
  const lockedScopes = () => parse(readFileSync(join(root, '.lemmata/contracts/cover-cap.contract.yaml'), 'utf8')).scopes;
  const draftScopes = () => parse(readFileSync(draft('cover-cap.contract.yaml'), 'utf8')).scopes;
  const fn = (line: number, name: string): SurvivorRecord => ({ ...rec(line), function: name, chain: [name] });
  const exec = (llm: ReturnType<typeof fakeLlm>, rules: string[] = [ID]) =>
    runEvidence(root, { adapter: superpowersAdapter, llm }, { rules, survivors: true, trial: false });
  const surv = (user: string) => user.split(String.fromCharCode(10)).filter((l) => /^S\d+ src\//.test(l));
  const review = () => readFileSync(draft('cover-cap.evidence-review.md'), 'utf8');

  it('--survivors without --rule is refused before any LLM call', async () => {
    await setup();
    const llm = fakeLlm({ [LABEL]: answer() });
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { survivors: true });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('--survivors needs --rule');
    expect(llm.calls).toHaveLength(0);
    const r2 = await runEvidence(root, { adapter: superpowersAdapter, llm }, { survivors: true, rules: [] });
    expect(r2.exitCode).toBe(2);
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('stale or missing list: that rule reports the message, others still run', async () => {
    await setup();
    put(`${EV}/R-cover-cap-003.test.ts`, TEST_001.split(ID).join('R-cover-cap-003'));
    await store(ID, [rec(2)]);
    const llm = fakeLlm({ [LABEL]: answer() });
    const r = await exec(llm, [ID, 'R-cover-cap-002', 'R-cover-cap-003']);
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain(STALE('R-cover-cap-002'));
    expect(r.summary).toContain(STALE('R-cover-cap-003'));
    expect(r.summary).not.toContain(STALE(ID));
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.user).toContain(`Surviving mutants of ${ID}`);
    expect(existsSync(draft(`evidence/cover-cap/${ID}.mutants.test.ts`))).toBe(true);
  }, T);

  it('a linked rule with too few mutants is drafted for above the threshold too: killing the last survivor lets its proof count', async () => {
    await setup();
    await lockLink(ID);
    await store(ID, [rec(2)], { covered: 9, killed: 8 });
    const llm = fakeLlm({ [LABEL]: answer() });
    const r = await exec(llm);
    expect(llm.calls, r.summary).toHaveLength(1);
    expect(llm.calls[0]!.user).toContain(`Surviving mutants of ${ID}`);
  }, T);

  it('a rule at or above threshold, or with no survivors, is skipped without a call', async () => {
    await setup();
    await store(ID, [rec(2)], { covered: 10, killed: 8 });
    const llm = fakeLlm({ [LABEL]: answer() });
    const r = await exec(llm);
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain(`${ID}: mutation score 0.80 is at or above the threshold 0.80; nothing to draft`);
    expect(llm.calls).toHaveLength(0);
    await store(ID, [], { covered: 10, killed: 2 });
    const r2 = await exec(llm);
    expect(r2.exitCode).toBe(0);
    expect(r2.summary).toContain(`${ID}: no surviving mutants recorded; nothing to draft`);
    expect(llm.calls).toHaveLength(0);
    expect(existsSync(draft('evidence/cover-cap'))).toBe(false);
  }, T);

  it('85 survivors: three calls of 40, 40, 5; files R-x-001.mutants.test.ts, -2, -3', async () => {
    await setup();
    // stored out of order: the batches go by file, then line
    const list = Array.from({ length: 85 }, (_, i) => rec(85 - i));
    await store(ID, list);
    const llm = fakeLlm({ [LABEL]: answer() });
    const r = await exec(llm);
    expect(r.exitCode).toBe(0);
    expect(llm.calls).toHaveLength(3);
    const batches = llm.calls.map((c) => surv(c.user));
    expect(batches.map((b) => b.length)).toEqual([40, 40, 5]);
    expect(batches[0]![0]).toMatch(/^S1 src\/covers\.ts:1 in pickCovers \[survived\]/);
    expect(batches[1]![0]).toMatch(/^S41 src\/covers\.ts:41 /);
    expect(batches[2]![4]).toMatch(/^S85 src\/covers\.ts:85 /);
    const names = (ns: string[]) => ns.map((n) => `${ID}.${n}.test.ts`);
    expect(readdirSync(draft('evidence/cover-cap')).sort()).toEqual(names(['mutants', 'mutants-2', 'mutants-3']).sort());
    expect(readFileSync(draft(`evidence/cover-cap/${ID}.mutants-2.test.ts`), 'utf8')).toBe(MUTANTS_TEST);
    expect(r.summary).toContain(`${ID}: 85 survivors in 3 batches -> ${names(['mutants', 'mutants-2', 'mutants-3']).join(', ')}`);
    expect(review()).toContain('3 batches');

    // With the first mutants file already in the evidence dir, the next run takes -2, -3, -4.
    put(`${EV}/${ID}.mutants.test.ts`, MUTANTS_TEST);
    expect((await lockAccept(root)).exitCode).toBe(0);
    await store(ID, list);
    const r2 = await exec(fakeLlm({ [LABEL]: answer() }));
    expect(r2.exitCode).toBe(0);
    expect(readdirSync(draft('evidence/cover-cap')).sort()).toEqual(names(['mutants-2', 'mutants-3', 'mutants-4']).sort());
  }, T);

  it("each call sees the rule's existing evidence and the earlier calls' files read-only", async () => {
    await setup();
    await store(ID, Array.from({ length: 45 }, (_, i) => rec(i + 1)));
    const llm = fakeLlm({ [LABEL]: answer() });
    expect((await exec(llm)).exitCode).toBe(0);
    const [first, second] = llm.calls.map((c) => c.user) as [string, string];
    expect(first).toContain(`Existing tests of ${ID} (read-only; they stay as they are, do not repeat them):`);
    expect(first).toContain(`--- ${EV}/${ID}.test.ts`);
    expect(first).toContain("it('caps at 36 covers [R-cover-cap-001]'");
    expect(first).not.toContain(`${ID}.mutants.test.ts`);
    expect(second).toContain(`--- ${EV}/${ID}.test.ts`);
    expect(second).toContain(`--- ${EV}/${ID}.mutants.test.ts`);
    expect(second).toContain("it('keeps the first 36 clips [R-cover-cap-001]'");
    // the evidence dir itself is never written
    expect(readdirSync(join(root, EV))).toEqual([`${ID}.test.ts`]);
  }, T);

  /** Answers the n-th call of every label with `answers[n]` (the last one repeats); a thrown Error is the call's failure. */
  const seqLlm = (answers: unknown[]) => {
    const inner = fakeLlm({});
    let n = 0;
    return {
      ...inner,
      async call<T>(c: Parameters<typeof inner.call<T>>[0]) {
        const a = answers[Math.min(n++, answers.length - 1)];
        return fakeLlm({ [c.label]: a }).call(c).finally(() => inner.calls.push(c as never));
      },
    };
  };
  /** A trial runner where every test passes; records the content of every file it runs. */
  const passRunner = () => {
    const ran: { file: string; content: string }[] = [];
    return {
      ran,
      typecheck: async () => [],
      runTests: async (r: string, files: string[]) => {
        const outcomes = files.map((f) => {
          ran.push({ file: f, content: readFileSync(join(r, f), 'utf8') });
          return { file: f, name: `t [${ID}]`, status: 'pass' as const, ruleIds: [ID] };
        });
        return { outcomes, witnessed: new Map(), runErrors: [] as string[], loadFailures: [], properties: new Map() };
      },
    };
  };

  it('trial on: each batch is trialled as <id>.test.ts, then renamed; the trial counts are per batch', async () => {
    await setup();
    await store(ID, Array.from({ length: 45 }, (_, i) => rec(i + 1)));
    const second = MUTANTS_TEST.replace('keeps the first 36 clips', 'drops clip 37');
    const llm = seqLlm([answer(), answer({ files: [{ path: `${ID}.test.ts`, content: second }] })]);
    const runner = passRunner();
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm, runner }, { rules: [ID], survivors: true, trial: true });
    expect(r.exitCode).toBe(0);
    expect(llm.calls.map((c) => c.label)).toEqual([LABEL, LABEL]);
    // the trial ran each batch's file under the rule's usual name
    expect(runner.ran.map((x) => x.file.split('/').pop())).toEqual([`${ID}.test.ts`, `${ID}.test.ts`]);
    expect(runner.ran.map((x) => x.content)).toEqual([MUTANTS_TEST, second]);
    expect(readdirSync(draft('evidence/cover-cap')).sort()).toEqual([`${ID}.mutants-2.test.ts`, `${ID}.mutants.test.ts`]);
    expect(readFileSync(draft(`evidence/cover-cap/${ID}.mutants.test.ts`), 'utf8')).toBe(MUTANTS_TEST);
    expect(readFileSync(draft(`evidence/cover-cap/${ID}.mutants-2.test.ts`), 'utf8')).toBe(second);
    expect(r.summary).toContain('trial at HEAD: 2/2 batches green, 0 kept as possible code bugs, 0 dropped as red');
    expect(r.summary).toContain(`${ID}: 45 survivors in 2 batches -> ${ID}.mutants.test.ts, ${ID}.mutants-2.test.ts`);
  }, T);

  it('trial on: a batch dropped as red is named by its batch in the review; the other batch is kept', async () => {
    await setup();
    await store(ID, Array.from({ length: 45 }, (_, i) => rec(i + 1)));
    const red = { files: [{ path: `${ID}.test.ts`, content: MUTANTS_TEST.replace('keeps the first 36 clips', 'RED') }], contract: [good.contract[0]!], skipped: [] };
    const llm = seqLlm([answer(), red, red]);
    const runner = {
      typecheck: async () => [],
      runTests: async (r: string, files: string[]) => {
        const outcomes = files.map((f) => {
          const isRed = readFileSync(join(r, f), 'utf8').includes("'RED");
          return isRed
            ? { file: f, name: `RED [${ID}]`, status: 'fail' as const, ruleIds: [ID], message: 'AssertionError: expected 1 to be 2', assertion: true }
            : { file: f, name: `t [${ID}]`, status: 'pass' as const, ruleIds: [ID] };
        });
        return { outcomes, witnessed: new Map(), runErrors: [] as string[], loadFailures: [], properties: new Map() };
      },
    };
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm, runner }, { rules: [ID], survivors: true, trial: true });
    expect(r.exitCode).toBe(0);
    expect(readdirSync(draft('evidence/cover-cap'))).toEqual([`${ID}.mutants.test.ts`]);
    expect(r.summary).toContain('trial at HEAD: 1/2 batches green, 0 kept as possible code bugs, 1 dropped as red');
    expect(review()).toMatch(new RegExp(`## Dropped: red at HEAD after repair\\s+.*\\s+- ${ID} \\(batch 2 of 2\\): `));
  }, T);

  it('a failed batch keeps the earlier batches: their files and the review are written, the failure is a problem, exit 1', async () => {
    await setup();
    await store(ID, Array.from({ length: 85 }, (_, i) => rec(i + 1)));
    const llm = seqLlm([answer(), new Error('rate limited'), answer()]);
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { rules: [ID], survivors: true, trial: false });
    expect(r.exitCode).toBe(1);
    // the run stops at the failed batch: batch 3 is not attempted
    expect(llm.calls).toHaveLength(2);
    expect(readdirSync(draft('evidence/cover-cap'))).toEqual([`${ID}.mutants.test.ts`]);
    expect(readFileSync(draft(`evidence/cover-cap/${ID}.mutants.test.ts`), 'utf8')).toBe(MUTANTS_TEST);
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `S${from + i}`).join(', ');
    const md = review();
    expect(md).toContain(`- ${ID}: batch 2 of 3 failed (rate limited); its survivors were not drafted: ${ids(41, 80)}`);
    expect(md).toContain(`- ${ID}: batch 3 of 3 not attempted after the failed batch; its survivors were not drafted: ${ids(81, 85)}`);
    expect(md).toMatch(/## Survivors\s+- R-cover-cap-001: 85 survivors \(score 10\/100\), 3 batches -> R-cover-cap-001\.mutants\.test\.ts/);
    expect(r.summary).toContain(`cover-cap: 1 files, 2 problems`);
    expect(r.summary).toContain('lemmata: survivors mode stopped at a failed batch (rate limited); the batches before it were written, the rest is listed as problems in the review');
    // no verdict came back, so there is no scope proposal to explain
    expect(md).not.toContain('## Proposed scope');
  }, T);

  it('the review file lists notAboutRule per survivor and the problems', async () => {
    await setup();
    await store(ID, [rec(2), rec(7)]);
    const llm = fakeLlm({
      [LABEL]: answer({
        files: [
          { path: `${ID}.test.ts`, content: MUTANTS_TEST },
          { path: 'helpers/clips.ts', content: 'export const clips = 1;\n' },
        ],
        notAboutRule: [{ ruleId: ID, survivor: 'S2', reason: 'equivalent: the slice end is clamped anyway' }],
      }),
    });
    const r = await exec(llm);
    expect(r.exitCode).toBe(0);
    const md = review();
    expect(md).toMatch(/## Not about the rule\s+### R-cover-cap-001\s+- S2 src\/covers\.ts:7 — equivalent: the slice end is clamped anyway/);
    expect(md).not.toMatch(/- S1 src/);
    expect(md).toMatch(/## Problems\s+- R-cover-cap-001: dropped file "helpers\/clips\.ts": survivors mode writes no helpers/);
    expect(md).toMatch(/## Survivors\s+- R-cover-cap-001: 2 survivors \(score 10\/100\), 1 batch -> R-cover-cap-001\.mutants\.test\.ts/);
    expect(existsSync(draft('evidence/cover-cap/helpers'))).toBe(false);
  }, T);
  it('threshold uses the scoped score', async () => {
    await setupScoped(['src/covers.ts#pickCovers']);
    const counts = { 'src/covers.ts#pickCovers': { covered: 10, killed: 9 }, 'src/covers.ts#other': { covered: 20, killed: 0 } };
    await store(ID, [rec(2), fn(5, 'other')], { covered: 30, killed: 9 }, counts);
    const llm = fakeLlm({ [LABEL]: answer() });
    const r = await exec(llm);
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain(`${ID}: mutation score 0.90 is at or above the threshold 0.80; nothing to draft`);
    expect(llm.calls).toHaveLength(0);
  }, T);

  it('only in-scope survivors are sent', async () => {
    await setupScoped(['src/covers.ts#pickCovers']);
    const counts = { 'src/covers.ts#pickCovers': { covered: 10, killed: 2 }, 'src/covers.ts#other': { covered: 2, killed: 0 } };
    await store(ID, [fn(1, 'other'), rec(3), fn(5, 'other')], { covered: 12, killed: 2 }, counts);
    const llm = fakeLlm({ [LABEL]: answer() });
    expect((await exec(llm)).exitCode).toBe(0);
    expect(llm.calls).toHaveLength(1);
    const sent = surv(llm.calls[0]!.user);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^S1 src\/covers\.ts:3 in pickCovers \[survived\]/);
    expect(llm.calls[0]!.user).not.toContain('36 - 5');
    expect(llm.calls[0]!.user).not.toContain('36 - 1');
    expect(review()).toMatch(/## Survivors\s+- R-cover-cap-001: 1 survivor \(score 2\/10\), 1 batch/);
  }, T);

  const notAbout = [
    { ruleId: ID, survivor: 'S2', reason: 'other only formats the label' },
    { ruleId: ID, survivor: 'S3', reason: 'other is logging' },
  ];
  const proposalCounts = { 'src/covers.ts#pickCovers': { covered: 5, killed: 4 }, 'src/covers.ts#other': { covered: 2, killed: 0 } };

  it('proposal lands in the draft contract and the review', async () => {
    await setup();
    await store(ID, [rec(2), fn(5, 'other'), fn(6, 'other')], { covered: 7, killed: 4 }, proposalCounts);
    const r = await exec(fakeLlm({ [LABEL]: answer({ notAboutRule: notAbout }) }));
    expect(r.exitCode).toBe(0);
    expect(draftScopes()).toEqual({ [ID]: ['src/covers.ts#pickCovers'] });
    expect(r.summary).toMatch(new RegExp(`^  ${ID}: 3 survivors in 1 batch -> [^\\n]*, scope proposed \\(1 entry\\)$`, 'm'));
    const md = review();
    expect(md).toMatch(/## Proposed scope\s+### R-cover-cap-001\s+[^\n]*\s+- src\/covers\.ts#pickCovers\s+[^\n]*\s+- src\/covers\.ts#other: 2 survivors, e\.g\. S2 — other only formats the label\n/);
    expect(md).toContain(
      'To decline a proposed scope, delete the rule\'s entry under `scopes:` in the draft contract `.lemmata/drafts/cover-cap.contract.yaml` before `lock --accept`; accepting it needs `lock --accept --allow-changes`.',
    );
    // lock --accept shows the first scope and needs --allow-changes for it
    const refused = await acceptDrafts(root, { allowChanges: false });
    expect(refused.summary).toContain(`contract: scope ${ID}`);
    expect((await acceptDrafts(root, { allowChanges: true })).exitCode).toBe(0);
    expect(lockedScopes()).toEqual({ [ID]: ['src/covers.ts#pickCovers'] });
  }, T);

  it('no proposal when the rule already has a scope', async () => {
    const scope = ['src/covers.ts#other', 'src/covers.ts#pickCovers'];
    await setupScoped(scope);
    await store(ID, [rec(2), fn(5, 'other'), fn(6, 'other')], { covered: 7, killed: 4 }, proposalCounts);
    const r = await exec(fakeLlm({ [LABEL]: answer({ notAboutRule: notAbout }) }));
    expect(r.exitCode).toBe(0);
    expect(r.summary).not.toContain('scope proposed');
    expect(draftScopes()).toEqual({ [ID]: scope });
    expect(review()).not.toContain('## Proposed scope');
  }, T);

  it('no proposal for a rule whose batches did not all run', async () => {
    await setup();
    // batch 1 (S1..S40) holds both survivors of other and gets verdicts for them; batch 2 fails
    const list = [fn(1, 'other'), fn(2, 'other'), ...Array.from({ length: 40 }, (_, i) => rec(i + 3))];
    const counts = { 'src/covers.ts#pickCovers': { covered: 44, killed: 4 }, 'src/covers.ts#other': { covered: 2, killed: 0 } };
    await store(ID, list, { covered: 46, killed: 4 }, counts);
    const llm = seqLlm([answer({ notAboutRule: notAbout.map((n, i) => ({ ...n, survivor: `S${i + 1}` })) }), new Error('rate limited')]);
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm }, { rules: [ID], survivors: true, trial: false });
    expect(r.exitCode).toBe(1);
    expect(draftScopes()).toBeUndefined();
    expect(review()).toMatch(/## Proposed scope\s+### R-cover-cap-001\s+No scope proposed: the run stopped at a failed batch/);
  }, T);

  it('plain evidence keeps locked scopes', async () => {
    await setupScoped(['src/covers.ts#pickCovers']);
    const r = await runEvidence(root, { adapter: superpowersAdapter, llm: fakeLlm({ [LABEL]: good }) }, { rules: ['R-cover-cap-002', 'R-cover-cap-003'], trial: false });
    expect(r.exitCode).toBe(0);
    expect(draftScopes()).toEqual({ [ID]: ['src/covers.ts#pickCovers'] });
  }, T);
  it('review names class-body code left out and excluded functions a kept entry re-includes', async () => {
    await setup();
    const at = (line: number, chain: string[]): SurvivorRecord => ({ ...rec(line), function: chain[chain.length - 1]!, chain });
    const counts = {
      'src/covers.ts#pickCovers': { covered: 5, killed: 4 },
      'src/covers.ts#outer/pickCovers': { covered: 1, killed: 0 },
      'src/covers.ts#Cart': { covered: 2, killed: 1 },
      'src/covers.ts#Cart/Cart.x': { covered: 1, killed: 1 },
    };
    await store(ID, [rec(2), at(5, ['outer', 'pickCovers']), at(6, ['Cart'])], { covered: 9, killed: 6 }, counts);
    const notAboutS2 = [{ ruleId: ID, survivor: 'S2', reason: 'outer is a debug path' }];
    expect((await exec(fakeLlm({ [LABEL]: answer({ notAboutRule: notAboutS2 }) }))).exitCode).toBe(0);
    expect(draftScopes()).toEqual({ [ID]: ['src/covers.ts#Cart.x', 'src/covers.ts#pickCovers'] });
    const md = review();
    expect(md).toContain('- src/covers.ts#outer: 1 survivor, e.g. S2 — outer is a debug path');
    expect(md).toContain('- class-body code outside any member in src/covers.ts#Cart: 2 mutants, left out (add src/covers.ts#Cart by hand to count the whole class)');
    expect(md).toContain('- src/covers.ts#outer is re-included by src/covers.ts#pickCovers (same name)');
  }, T);

  it('a locked scope with stale entries is named in the summary', async () => {
    await setupScoped(['src/covers.ts#gone', 'src/covers.ts#pickCovers']);
    await store(ID, [rec(2)], { covered: 10, killed: 2 }, { 'src/covers.ts#pickCovers': { covered: 10, killed: 2 } });
    const r = await exec(fakeLlm({ [LABEL]: answer() }));
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain(
      `${ID}: scope entries that match no function now: src/covers.ts#gone; verify does not count the rule's mutation score until the contract's scope is fixed`,
    );
  }, T);
});
