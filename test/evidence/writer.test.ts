import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as typecheckModule from '../../src/adapters/typecheck.js';
import { AdapterError } from '../../src/adapters/types.js';
import { EVIDENCE_SURVIVORS_SYSTEM, EVIDENCE_SYSTEM } from '../../src/evidence/prompt.js';
import type { SurvivorRecord } from '../../src/evidence/survivors.js';
import { trialSections } from '../../src/evidence/trial.js';
import { isEvidenceFilePath, isTestSetupPath, mutantsFileName, nextMutantsFileName, writeEvidence, type EvidenceInput } from '../../src/evidence/writer.js';
import type { Rule } from '../../src/rules/schema.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

// Calls through to the real typecheck unless a test stubs it.
vi.mock('../../src/adapters/typecheck.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../src/adapters/typecheck.js')>();
  return { ...m, typecheck: vi.fn(m.typecheck) };
});

const fixture = path.resolve(__dirname, '../fixtures/sample-app');
const dirs: string[] = [];

function fixtureCopy(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-ev-'));
  for (const f of ['package.json', 'tsconfig.json', 'src', 'tests']) {
    cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const survivorRecord: SurvivorRecord = {
  file: 'src/cap.ts',
  line: 3,
  column: 10,
  endLine: 3,
  endColumn: 12,
  mutator: 'EqualityOperator',
  replacement: '<',
  original: '<=',
  function: 'pickCovers',
  why: 'survived',
};

const idOf = (n: number) => `R-demo-${String(n).padStart(3, '0')}`;

const rule = (n: number, over: Partial<Rule> = {}): Rule => ({
  id: idOf(n),
  statement: 'A render never uses more than 36 clips',
  source: { file: 'spec.md', line: n },
  kind: 'limit',
  criticality: 'normal',
  pinned: { max: 36 },
  target_level: 'L2',
  witness: 'a request with 50 clips',
  ...over,
});

const goodTest = (id: string, opts: { witness?: boolean; extra?: string } = {}) => `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { pickCovers } from '../../../src/cap';

describe('cap', () => {
  it('never more than 36 [${id}]', () => {
    const input = Array.from({ length: 50 }, (_, i) => \`clip-\${i}\`);
    ${opts.witness === false ? '' : `if (input.length > 36) witness('${id}');`}
    expect(pickCovers(input).length).toBeLessThanOrEqual(36);
  });
});
${opts.extra ?? ''}`;

const capEntry = (rules: string[]) => ({
  module: 'src/cap.ts',
  export: 'pickCovers',
  signature: '(clips: string[]) => string[]',
  rules,
  origin: 'existing' as const,
});

const input = (root: string, rules: Rule[], over: Partial<EvidenceInput> = {}): EvidenceInput => ({
  root,
  specId: 'demo',
  evidenceDir: 'tests/lemmata',
  rules,
  plans: [{ path: 'docs/plan.md', specPath: 'spec.md', lines: ['# Plan', 'Implement pickCovers in src/cap.ts'] }],
  declarations: new Map([['src/cap.ts', 'export declare function pickCovers(clips: string[]): string[];\n']]),
  helpers: new Map(),
  lockedContract: null,
  wiring: [],
  trial: null,
  ...over,
});

const noOverlayLeft = (root: string) => {
  const tmp = path.join(root, '.lemmata', 'tmp');
  expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
};

describe('writeEvidence', () => {
  it('the prompt carries the wiring files in full', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] },
    });
    const wiring = [{ path: 'apps/server/src/container.ts', text: 'export const wire = 1;', truncated: false }];
    await writeEvidence(input(root, [rule(1)], { wiring }), llm);
    expect(llm.calls[0]!.user).toContain('Production wiring (how the application connects its services; build test harnesses the same way)');
    expect(llm.calls[0]!.user).toContain('export const wire = 1;');
  });

  it('the prompt carries the repo testing guides in full, before the wiring', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] },
    });
    const guides = [{ path: 'docs/testing.md', text: 'Call drainAll() after grant().', truncated: false }];
    const wiring = [{ path: 'apps/server/src/container.ts', text: 'export const wire = 1;', truncated: false }];
    await writeEvidence(input(root, [rule(1)], { guides, wiring }), llm);
    const user = llm.calls[0]!.user;
    expect(user).toContain("How to test this repository (written by its maintainers; follow it when you build state):");
    expect(user).toContain('--- docs/testing.md');
    expect(user).toContain('Call drainAll() after grant().');
    expect(user.indexOf('Call drainAll()')).toBeLessThan(user.indexOf('export const wire = 1;'));
  });

  it('for an angular suite the prompt has a Test environment section with the description and how tests run', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const test = goodTest(id).replace("'../../../src/cap'", "'../../../../src/cap'");
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: test }], contract: [capEntry([id])], skipped: [] },
    });
    const suite = {
      name: 'web',
      evidenceDir: 'test/web/lemmata',
      runner: 'angular' as const,
      tsconfig: null,
      witness: 'meta' as const,
      description: 'Browser-side rules: components and services in the Angular app',
      mutation: false,
      trial: false,
      angular: { project: null, target: 'test' },
    };
    const draft = await writeEvidence(
      input(root, [rule(1)], { evidenceDir: 'test/web/lemmata', suite, testSetup: ['src/test-setup.ts'] }),
      llm,
    );
    const user = llm.calls[0]!.user;
    expect(user).toContain('Test environment');
    expect(user).toContain('Browser-side rules: components and services in the Angular app');
    expect(user).toContain(
      'Tests run with ng test (Vitest, jsdom, Angular TestBed); src/test-setup.ts already runs; name files R-<id>.test.ts',
    );
    expect(user).toContain('Test files live in test/web/lemmata/demo/');
    expect(draft.files.map((f) => f.path)).toEqual([`${id}.test.ts`]);
  });

  it('the main suite prompt has no Test environment section', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] },
    });
    await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls[0]!.user).not.toContain('Test environment');
  });

  it('happy path: valid file and contract entry -> kept, origin kept, one call', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id) }],
        contract: [capEntry([id])],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.problems).toEqual([]);
    expect(draft.skipped).toEqual([]);
    expect(draft.files.map((f) => f.path)).toEqual([`${id}.test.ts`]);
    expect(draft.contract).toEqual({ specId: 'demo', entries: [capEntry([id])] });
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    // the prompt carries the conventions and the body-free declarations, never bodies
    expect(llm.calls[0]!.system).toContain('lemmata/witness');
    expect(llm.calls[0]!.system).toContain('checkProperty');
    expect(llm.calls[0]!.user).toContain(id);
    expect(llm.calls[0]!.user).toContain('export declare function pickCovers');
    expect(llm.calls[0]!.user).not.toContain('slice(0, 36)');
    noOverlayLeft(root);
  }, 120_000);

  it('evidenceDir written as ./tests/lemmata/ maps type errors back the same way', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const bad = goodTest(id, { extra: "export const n: number = 'x';\n" });
    const out = { files: [{ path: `${id}.test.ts`, content: bad }], contract: [capEntry([id])], skipped: [] };
    const llm = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
    const draft = await writeEvidence(input(root, [rule(1)], { evidenceDir: './tests/lemmata/' }), llm);
    expect(llm.calls[0]!.user).toContain('Test files live in tests/lemmata/demo/');
    expect(draft.problems.map((p) => p.problem).join('\n')).toMatch(/^R-demo-001\.test\.ts:\d+: .*not assignable/m);
  }, 120_000);

  it('path escaping the spec dir -> dropped, problem names the path, no repair', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': {
        files: [
          { path: `${id}.test.ts`, content: goodTest(id) },
          { path: '../../evil.test.ts', content: goodTest(id) },
        ],
        contract: [capEntry([id])],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.files.map((f) => f.path)).toEqual([`${id}.test.ts`]);
    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.ruleId).toBeNull();
    expect(draft.problems[0]!.problem).toContain('../../evil.test.ts');
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
  }, 120_000);

  it('missing witness fixed by the repair -> kept, two calls; passing files are not replaced', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': {
        files: [
          { path: `${a}.test.ts`, content: goodTest(a, { witness: false }) },
          { path: `${b}.test.ts`, content: goodTest(b) },
        ],
        contract: [capEntry([a, b])],
        skipped: [],
      },
      'evidence-repair:demo': {
        files: [
          { path: `${a}.test.ts`, content: goodTest(a) },
          { path: `${b}.test.ts`, content: goodTest(b, { extra: '// rewritten by repair\n' }) },
        ],
        contract: [capEntry([a, b])],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)]), llm);
    expect(draft.problems).toEqual([]);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(draft.files.map((f) => f.path).sort()).toEqual([`${a}.test.ts`, `${b}.test.ts`]);
    expect(draft.files.find((f) => f.path === `${a}.test.ts`)!.content).toContain(`witness('${a}')`);
    expect(draft.files.find((f) => f.path === `${b}.test.ts`)!.content).not.toContain('rewritten by repair');
    const repair = llm.calls[1]!.user;
    expect(repair).toContain(`witness('${a}')`); // the failure list names what is missing
    expect(repair).toContain(`${a}.test.ts`);
  }, 120_000);

  it('still failing after the repair -> file dropped, problem listed, exactly two calls', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const bad = goodTest(id, { extra: "export const n: number = 'x';\n" });
    const out = { files: [{ path: `${id}.test.ts`, content: bad }], contract: [capEntry([id])], skipped: [] };
    const llm = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.files).toEqual([]);
    expect(llm.calls).toHaveLength(2);
    expect(draft.problems.length).toBeGreaterThan(0);
    expect(draft.problems.every((p) => p.ruleId === id)).toBe(true);
    expect(draft.problems.map((p) => p.problem).join('\n')).toMatch(/R-demo-001\.test\.ts:\d+: .*not assignable/);
    noOverlayLeft(root);
  }, 120_000);

  it('a draft importing a host file through a loader query is rejected as unsafe-import', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const bad = goodTest(id, { extra: "export const leak = () => import('../../../../outside.ts?raw');\n" });
    const out = { files: [{ path: `${id}.test.ts`, content: bad }], contract: [capEntry([id])], skipped: [] };
    const llm = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.files).toEqual([]);
    expect(llm.calls[1]!.user).toContain('cheat "unsafe-import"');
    expect(draft.problems.map((p) => p.problem).join('\n')).toMatch(/R-demo-001\.test\.ts:\d+: cheat "unsafe-import"/);
    noOverlayLeft(root);
  }, 120_000);

  it('a module that exists only in the returned contract typechecks through the overlay', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const content = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { score } from '../../../src/score';

describe('score', () => {
  it('scores [${id}]', () => {
    witness('${id}');
    const s: number = score(['a']);
    expect(s).toBeGreaterThanOrEqual(0);
  });
});
`;
    const entry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [id], origin: 'proposed' as const };
    const llm = fakeLlm({ 'evidence:demo': { files: [{ path: `${id}.test.ts`, content }], contract: [entry], skipped: [] } });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.problems).toEqual([]);
    expect(draft.files).toHaveLength(1);
    expect(draft.contract.entries).toEqual([entry]);
    expect(llm.calls).toHaveLength(1);
    expect(existsSync(path.join(root, 'src/score.ts'))).toBe(false);
    noOverlayLeft(root);

    // Same file without the contract entry: the import cannot resolve, so the rule fails.
    const out = { files: [{ path: `${id}.test.ts`, content }], contract: [], skipped: [] };
    const llm2 = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
    const draft2 = await writeEvidence(input(root, [rule(1)]), llm2);
    expect(draft2.files).toEqual([]);
    expect(draft2.problems.map((p) => p.problem).join('\n')).toMatch(/R-demo-001\.test\.ts:3: .*src\/score/);
  }, 120_000);

  it('a proposed module inside a workspace package resolves that package\'s own node_modules', async () => {
    const root = fixtureCopy();
    // pnpm-style workspace: @demo/core is linked only into apps/web/node_modules, not the root.
    mkdirSync(path.join(root, 'packages/core/src'), { recursive: true });
    writeFileSync(path.join(root, 'packages/core/package.json'), JSON.stringify({ name: '@demo/core', types: 'src/index.ts' }));
    writeFileSync(path.join(root, 'packages/core/src/index.ts'), 'export interface Thing { n: number }\n');
    mkdirSync(path.join(root, 'apps/web/node_modules/@demo'), { recursive: true });
    mkdirSync(path.join(root, 'apps/web/src'), { recursive: true });
    symlinkSync(path.join(root, 'packages/core'), path.join(root, 'apps/web/node_modules/@demo/core'), 'junction');
    const id = idOf(1);
    const content = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { makeThing } from '../../../apps/web/src/kit';

describe('kit', () => {
  it('makes a thing [${id}]', () => {
    witness('${id}');
    expect(makeThing().n).toBeGreaterThanOrEqual(0);
  });
});
`;
    const entry = {
      module: 'apps/web/src/kit.ts',
      export: 'makeThing',
      signature: "() => import('@demo/core').Thing",
      rules: [id],
      origin: 'proposed' as const,
    };
    const llm = fakeLlm({ 'evidence:demo': { files: [{ path: `${id}.test.ts`, content }], contract: [entry], skipped: [] } });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.problems).toEqual([]);
    expect(draft.files).toHaveLength(1);
    noOverlayLeft(root);
    // The real package link is untouched by the overlay cleanup.
    expect(existsSync(path.join(root, 'apps/web/node_modules/@demo/core/src/index.ts'))).toBe(true);
    expect(existsSync(path.join(root, 'packages/core/src/index.ts'))).toBe(true);
  }, 120_000);

  it('a proposed module that is test setup is refused: it belongs in helpers/', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const kit = (module: string, origin: 'proposed' | 'plan') => ({
      module,
      export: 'makeEnv',
      signature: '() => { n: number }',
      rules: [id],
      origin,
    });
    for (const [module, origin] of [
      ['src/testing/env.ts', 'proposed'],
      ['src/testkit.ts', 'proposed'],
      ['src/testing.ts', 'proposed'],
      ['src/test-utils.ts', 'proposed'],
      ['src/finalize-fixture.ts', 'proposed'],
      ['src/__mocks__/llm.ts', 'proposed'],
      ['src/setupTests.ts', 'proposed'],
    ] as const) {
      const out = { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id]), kit(module, origin)], skipped: [] };
      const llm = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
      const draft = await writeEvidence(input(root, [rule(1)]), llm);
      expect(draft.files, module).toEqual([]);
      expect(draft.problems.map((p) => p.problem).join('\n'), module).toContain(`${module}#makeEnv`);
      expect(draft.problems.map((p) => p.problem).join('\n'), module).toContain('helpers/');
    }
  }, 120_000);

  it('product modules with test-like words in their names, and any plan module, are not refused', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    for (const [module, origin] of [
      ['src/latest.ts', 'proposed'],
      ['src/features/ab-test/assign.ts', 'proposed'],
      ['src/api/test-connection.ts', 'proposed'],
      ['src/email/send-test-email.ts', 'proposed'],
      ['src/fixtures/schedule.ts', 'proposed'],
      ['src/testing/env.ts', 'plan'],
    ] as const) {
      const entry = { module, export: 'contest', signature: '() => number', rules: [id], origin };
      const llm = fakeLlm({ 'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id]), entry], skipped: [] } });
      const draft = await writeEvidence(input(root, [rule(1)]), llm);
      expect(draft.problems, module).toEqual([]);
      expect(draft.files, module).toHaveLength(1);
    }
  }, 120_000);

  it('money rule (target L3) without checkProperty -> failing', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const out = { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] };
    const llm = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
    const draft = await writeEvidence(input(root, [rule(1, { criticality: 'money', target_level: 'L3' })]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(draft.files).toEqual([]);
    expect(draft.problems.map((p) => p.problem).join('\n')).toContain(`checkProperty('${id}'`);
  }, 120_000);

  it('external-contract rule -> skipped, never sent to the model', async () => {
    const root = fixtureCopy();
    const [a, ext] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${a}.test.ts`, content: goodTest(a) }], contract: [capEntry([a])], skipped: [] },
    });
    const draft = await writeEvidence(
      input(root, [rule(1), rule(2, { kind: 'external-contract', statement: 'The payment API returns a receipt' })]),
      llm,
    );
    expect(draft.skipped.map((s) => s.ruleId)).toEqual([ext]);
    expect(draft.skipped[0]!.reason.length).toBeGreaterThan(0);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.user).not.toContain(ext);
    expect(draft.problems).toEqual([]);
  }, 120_000);

  it('only global/external rules -> no call at all', async () => {
    const root = fixtureCopy();
    const llm = fakeLlm({});
    const draft = await writeEvidence(input(root, [rule(1, { kind: 'global' })]), llm);
    expect(llm.calls).toHaveLength(0);
    expect(draft.skipped.map((s) => s.ruleId)).toEqual([idOf(1)]);
    expect(draft.files).toEqual([]);
  });

  it('16 rules -> two chunks labeled #1 and #2, contracts merged', async () => {
    const root = fixtureCopy();
    const rules = Array.from({ length: 16 }, (_, i) => rule(i + 1));
    const ids = rules.map((r) => r.id);
    const scoreEntry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [ids[15]!], origin: 'proposed' as const };
    const llm = fakeLlm({
      'evidence:demo#1': {
        files: ids.slice(0, 15).map((id) => ({ path: `${id}.test.ts`, content: goodTest(id) })),
        contract: [capEntry(ids.slice(0, 15))],
        skipped: [],
      },
      'evidence:demo#2': {
        files: [{ path: `${ids[15]}.test.ts`, content: goodTest(ids[15]!) }],
        contract: [scoreEntry],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, rules), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo#1', 'evidence:demo#2']);
    expect(llm.calls[0]!.user).toContain(ids[14]);
    expect(llm.calls[0]!.user).not.toContain(ids[15]);
    expect(draft.problems).toEqual([]);
    expect(draft.files).toHaveLength(16);
    expect(draft.contract.entries).toEqual([capEntry(ids.slice(0, 15)), scoreEntry]);
  }, 180_000);

  it('a later chunk sees the earlier chunk\'s helpers and may not rewrite them; its tests then use the kept copy', async () => {
    const root = fixtureCopy();
    const rules = Array.from({ length: 16 }, (_, i) => rule(i + 1));
    const ids = rules.map((r) => r.id);
    const H1 = 'export const forty = (): string[] => Array.from({ length: 40 }, (_, i) => `c${i}`);\n';
    const H2 = 'export const fifty = (): string[] => Array.from({ length: 50 }, (_, i) => `c${i}`);\n';
    const usesFifty = (id: string) =>
      goodTest(id).replace("from '../../../src/cap';", "from '../../../src/cap';\nimport { fifty } from './helpers/clips';\nvoid fifty;");
    const usesFifty2 = (id: string) =>
      goodTest(id).replace("from '../../../src/cap';", "from '../../../src/cap';\nimport { fifty } from './helpers/more';\nvoid fifty;");
    const llm = fakeLlm({
      'evidence:demo#1': {
        files: [...ids.slice(0, 15).map((id) => ({ path: `${id}.test.ts`, content: goodTest(id) })), { path: 'helpers/clips.ts', content: H1 }],
        contract: [capEntry(ids.slice(0, 15))],
        skipped: [],
      },
      // Rewrites the earlier helper with a different export and imports it.
      'evidence:demo#2': {
        files: [{ path: `${ids[15]}.test.ts`, content: usesFifty(ids[15]!) }, { path: 'helpers/clips.ts', content: H2 }],
        contract: [capEntry([ids[15]!])],
        skipped: [],
      },
      // The repair moves the new code to a new helper.
      'evidence-repair:demo#2': {
        files: [{ path: `${ids[15]}.test.ts`, content: usesFifty2(ids[15]!) }, { path: 'helpers/more.ts', content: H2 }],
        contract: [capEntry([ids[15]!])],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, rules), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo#1', 'evidence:demo#2', 'evidence-repair:demo#2']);
    expect(llm.calls[1]!.user).toContain('export const forty');
    expect(llm.calls[2]!.user).toMatch(/helpers\/clips\.ts.*earlier batch/);
    expect(draft.problems.map((p) => p.problem)).toEqual([
      'helper "helpers/clips.ts" was rewritten by a later batch; the earlier copy was kept',
    ]);
    expect(draft.files.find((f) => f.path === 'helpers/clips.ts')!.content).toBe(H1);
    expect(draft.files.find((f) => f.path === 'helpers/more.ts')!.content).toBe(H2);
    expect(draft.files.find((f) => f.path === `${ids[15]}.test.ts`)!.content).toContain('./helpers/more');
  }, 180_000);

  it('a repair that uses the kept helper as is (without resending it) keeps the rule', async () => {
    const root = fixtureCopy();
    const rules = Array.from({ length: 16 }, (_, i) => rule(i + 1));
    const ids = rules.map((r) => r.id);
    const H1 = 'export const forty = (): string[] => Array.from({ length: 40 }, (_, i) => `c${i}`);\n';
    const H2 = 'export const fifty = (): string[] => Array.from({ length: 50 }, (_, i) => `c${i}`);\n';
    const uses = (name: string) => (id: string) =>
      goodTest(id).replace("from '../../../src/cap';", `from '../../../src/cap';\nimport { ${name} } from './helpers/clips';\nvoid ${name};`);
    const llm = fakeLlm({
      'evidence:demo#1': {
        files: [...ids.slice(0, 15).map((id) => ({ path: `${id}.test.ts`, content: goodTest(id) })), { path: 'helpers/clips.ts', content: H1 }],
        contract: [capEntry(ids.slice(0, 15))],
        skipped: [],
      },
      'evidence:demo#2': {
        files: [{ path: `${ids[15]}.test.ts`, content: uses('fifty')(ids[15]!) }, { path: 'helpers/clips.ts', content: H2 }],
        contract: [capEntry([ids[15]!])],
        skipped: [],
      },
      // Does what it was told: imports the kept helper unchanged and does not resend it.
      'evidence-repair:demo#2': {
        files: [{ path: `${ids[15]}.test.ts`, content: uses('forty')(ids[15]!) }],
        contract: [capEntry([ids[15]!])],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, rules), llm);
    expect(draft.files.find((f) => f.path === `${ids[15]}.test.ts`)?.content).toContain('forty');
    expect(draft.files.find((f) => f.path === 'helpers/clips.ts')!.content).toBe(H1);
    expect(draft.problems.map((p) => p.problem).filter((p) => p.startsWith('R-'))).toEqual([]);
    expect(draft.problems.every((p) => p.ruleId === null)).toBe(true);
  }, 180_000);

  it('invalid contract entry -> dropped and listed', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const badEntry = { module: '../outside.ts', export: 'x', signature: '() => void', rules: [], origin: 'proposed' as const };
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id) }],
        contract: [capEntry([id]), badEntry],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.contract.entries).toEqual([capEntry([id])]);
    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.ruleId).toBeNull();
    expect(draft.problems[0]!.problem).toContain('../outside.ts');
  }, 120_000);

  it('an existing entry with a malformed signature is dropped, but its rule keeps its test without a repair', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const badSig = { module: 'src/cap.ts', export: 'pickCovers', signature: 'const pickCovers = 1, 2', rules: [id], origin: 'existing' as const };
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id) }],
        contract: [badSig],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.files.map((f) => f.path)).toContain(`${id}.test.ts`);
    expect(draft.contract.entries).toEqual([]);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.ruleId).toBeNull();
    expect(draft.problems[0]!.problem).toContain('src/cap.ts#pickCovers dropped');
    expect(draft.problems[0]!.problem).toContain('the test is kept');
  }, 120_000);

  it('a proposed entry with a malformed signature still fails its rule', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const badSig = { module: 'src/new.ts', export: 'make', signature: 'const make = 1, 2', rules: [id], origin: 'proposed' as const };
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [badSig], skipped: [] },
      'evidence-repair:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [badSig], skipped: [] },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(draft.problems.some((p) => p.ruleId === id && p.problem.includes('src/new.ts#make dropped'))).toBe(true);
  }, 120_000);

  it('a contract entry whose module is under the evidence dir is dropped and listed', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const inEvidence = { module: 'tests/lemmata/demo/helpers/h.ts', export: 'h', signature: 'number', rules: [], origin: 'proposed' as const };
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id) }],
        contract: [capEntry([id]), inEvidence],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.contract.entries).toEqual([capEntry([id])]);
    expect(draft.problems.map((x) => x.problem).join(' ')).toContain('tests/lemmata/demo/helpers/h.ts');
  }, 120_000);

  it('helpers: a clean helper is kept; one calling witness() fails the rules that import it', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const usesHelper = goodTest(id).replace(
      "import { pickCovers } from '../../../src/cap';",
      "import { pickCovers } from '../../../src/cap';\nimport { clips } from './helpers/clips';\nexport const c: string[] = clips(2);",
    );
    const okHelper = 'export function clips(n: number): string[] {\n  return Array.from({ length: n }, (_, i) => `c${i}`);\n}\n';
    const badHelper = "import { witness } from 'lemmata/witness';\n" + okHelper.replace('{\n', "{\n  witness('R-demo-001');\n");
    const resp = (helper: string) => ({
      files: [
        { path: `${id}.test.ts`, content: usesHelper },
        { path: 'helpers/clips.ts', content: helper },
      ],
      contract: [capEntry([id])],
      skipped: [],
    });
    const llm = fakeLlm({ 'evidence:demo': resp(badHelper), 'evidence-repair:demo': resp(okHelper) });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(llm.calls[1]!.user).toContain('helpers must not call witness()');
    expect(draft.problems).toEqual([]);
    expect(draft.files.map((f) => f.path).sort()).toEqual([`${id}.test.ts`, 'helpers/clips.ts']);
    expect(draft.files.find((f) => f.path === 'helpers/clips.ts')!.content).toBe(okHelper);
  }, 120_000);

  it('a helper importing the test runtime is repaired like a verify cheat', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const usesHelper = goodTest(id).replace(
      "import { pickCovers } from '../../../src/cap';",
      "import { pickCovers } from '../../../src/cap';\nimport { clips } from './helpers/clips';\nexport const c: string[] = clips(2);",
    );
    const okHelper = 'export function clips(n: number): string[] {\n  return Array.from({ length: n }, (_, i) => `c${i}`);\n}\n';
    const badHelper = "import { expect } from 'vitest';\n" + okHelper.replace('{\n', '{\n  expect(n).toBeGreaterThan(0);\n');
    const resp = (helper: string) => ({
      files: [
        { path: `${id}.test.ts`, content: usesHelper },
        { path: 'helpers/clips.ts', content: helper },
      ],
      contract: [capEntry([id])],
      skipped: [],
    });
    const llm = fakeLlm({ 'evidence:demo': resp(badHelper), 'evidence-repair:demo': resp(okHelper) });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(llm.calls[1]!.user).toContain('helper-imports-test-runtime');
    expect(draft.problems).toEqual([]);
  }, 120_000);

  it('a contract stub never overwrites a draft file in the overlay', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const usesHelper = goodTest(id).replace(
      "import { pickCovers } from '../../../src/cap';",
      "import { pickCovers } from '../../../src/cap';\nimport { clips } from './helpers/clips';\nexport const c: string[] = clips(2);",
    );
    const helper = 'export function clips(n: number): string[] {\n  return Array.from({ length: n }, (_, i) => `c${i}`);\n}\n';
    // A contract locked before modules under the evidence dir were refused.
    const stale = { module: 'tests/lemmata/demo/helpers/clips.ts', export: 'clips', signature: 'number', rules: [], origin: 'proposed' as const };
    const llm = fakeLlm({
      'evidence:demo': {
        files: [
          { path: `${id}.test.ts`, content: usesHelper },
          { path: 'helpers/clips.ts', content: helper },
        ],
        contract: [capEntry([id])],
        skipped: [],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)], { lockedContract: { specId: 'demo', entries: [stale] } }), llm);
    expect(draft.files.find((f) => f.path === 'helpers/clips.ts')!.content).toBe(helper);
    expect(draft.problems.map((x) => x.problem).join(' ')).toContain('contract stub tests/lemmata/demo/helpers/clips.ts collides');
    expect(draft.problems.map((x) => x.problem).join(' ')).not.toMatch(/clips\.ts:\d+:/);
    noOverlayLeft(root);
  }, 120_000);

  it('witness() and the [ruleId] tag only in comments/strings -> failing, repair told so', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const fake = goodTest(id, { witness: false })
      .replace(`never more than 36 [${id}]`, 'never more than 36')
      .concat(`// witness('${id}') [${id}]\nexport const note = "witness('${id}')";\n`);
    const out = { files: [{ path: `${id}.test.ts`, content: fake }], contract: [capEntry([id])], skipped: [] };
    const llm = fakeLlm({ 'evidence:demo': out, 'evidence-repair:demo': out });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(draft.files).toEqual([]);
    const msgs = draft.problems.map((p) => p.problem).join('\n');
    expect(msgs).toContain(`does not call witness('${id}')`);
    expect(msgs).toContain(`no test name contains [${id}]`);
  }, 120_000);

  it('repair that does not resend a failing rule file keeps the previous file and re-checks it', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const usesHelper = goodTest(id).replace(
      "import { pickCovers } from '../../../src/cap';",
      "import { pickCovers } from '../../../src/cap';\nimport { clips } from './helpers/clips';\nexport const c: string[] = clips(2);",
    );
    const okHelper = 'export function clips(n: number): string[] {\n  return Array.from({ length: n }, (_, i) => `c${i}`);\n}\n';
    const badHelper = "import { witness } from 'lemmata/witness';\n" + okHelper.replace('{\n', "{\n  witness('R-demo-001');\n");
    const llm = fakeLlm({
      'evidence:demo': {
        files: [
          { path: `${id}.test.ts`, content: usesHelper },
          { path: 'helpers/clips.ts', content: badHelper },
        ],
        contract: [capEntry([id])],
        skipped: [],
      },
      // Only the helper is resent: the rule's own file was fine.
      'evidence-repair:demo': { files: [{ path: 'helpers/clips.ts', content: okHelper }], contract: [], skipped: [] },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(draft.problems).toEqual([]);
    expect(draft.files.find((f) => f.path === `${id}.test.ts`)?.content).toBe(usesHelper);
    expect(draft.files.find((f) => f.path === 'helpers/clips.ts')?.content).toBe(okHelper);
  }, 120_000);

  it('repair that neither resends nor fixes a failing rule -> dropped with its own failures', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': {
        files: [
          { path: `${a}.test.ts`, content: goodTest(a, { witness: false }) },
          { path: `${b}.test.ts`, content: goodTest(b, { witness: false }) },
        ],
        contract: [capEntry([a, b])],
        skipped: [],
      },
      'evidence-repair:demo': { files: [{ path: `${b}.test.ts`, content: goodTest(b) }], contract: [], skipped: [] },
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)]), llm);
    expect(draft.files.map((f) => f.path)).toEqual([`${b}.test.ts`]);
    expect(draft.problems).toEqual([{ ruleId: a, problem: `${a}.test.ts: does not call witness('${a}') in the test file (imported from 'lemmata/witness')` }]);
  }, 120_000);

  it('repair that skips a failing rule without resending it -> skipped, previous file removed', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id, { witness: false }) }],
        contract: [capEntry([id])],
        skipped: [],
      },
      'evidence-repair:demo': { files: [], contract: [], skipped: [{ ruleId: id, reason: 'not observable' }] },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.files).toEqual([]);
    expect(draft.problems).toEqual([]);
    expect(draft.skipped).toEqual([{ ruleId: id, reason: 'not observable' }]);
  }, 120_000);

  it('typecheck environment error propagates as AdapterError', async () => {
    const root = fixtureCopy();
    rmSync(path.join(root, 'tsconfig.json'));
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] },
    });
    await expect(writeEvidence(input(root, [rule(1)]), llm)).rejects.toBeInstanceOf(AdapterError);
    noOverlayLeft(root);
  });
});

describe('writeEvidence package suite', () => {
  // A repo whose sample app lives in the package shop/worker, with its own node_modules and none at the repo root.
  function packageRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-ev-pkg-'));
    writeFileSync(path.join(dir, 'package.json'), '{"name":"shop","private":true}');
    const pkg = path.join(dir, 'shop', 'worker');
    mkdirSync(pkg, { recursive: true });
    for (const f of ['package.json', 'tsconfig.json', 'src', 'tests']) {
      cpSync(path.join(fixture, f), path.join(pkg, f), { recursive: true, filter: skipTempFiles });
    }
    symlinkSync(path.join(fixture, 'node_modules'), path.join(pkg, 'node_modules'), 'junction');
    dirs.push(dir);
    return dir;
  }
  const suite = {
    name: 'worker',
    evidenceDir: 'shop/worker/tests/lemmata',
    runner: 'vitest' as const,
    tsconfig: 'shop/worker/tsconfig.json',
    witness: 'meta' as const,
    description: '',
    mutation: false,
    trial: false,
    root: 'shop/worker',
    prepare: null,
    vitestConfig: null,
  };
  const pkgInput = (root: string, over: Partial<EvidenceInput> = {}) =>
    input(root, [rule(1)], {
      evidenceDir: suite.evidenceDir,
      suite,
      declarations: new Map([['shop/worker/src/cap.ts', 'export declare function pickCovers(clips: string[]): string[];\n']]),
      ...over,
    });
  const pkgEntry = (rules: string[]) => ({ ...capEntry(rules), module: 'shop/worker/src/cap.ts' });
  // tests/lemmata/demo/ inside the package: three levels up is the package root
  const pkgTest = (id: string) => goodTest(id);

  it('drafts for a package suite are type-checked in the package root', async () => {
    const root = packageRepo();
    const id = idOf(1);
    const reply = { files: [{ path: `${id}.test.ts`, content: pkgTest(id) }], contract: [pkgEntry([id])], skipped: [] };
    const llm = fakeLlm({ 'evidence:demo': reply, 'evidence-repair:demo': reply });
    const calls: { root: string; files: string[]; overlayRoot?: string; tsconfig?: string | null }[] = [];
    const real = vi.mocked(typecheckModule.typecheck).getMockImplementation()!;
    vi.mocked(typecheckModule.typecheck).mockImplementation(async (r, files, opts = {}) => {
      calls.push({ root: r, files, ...opts });
      return [{ file: files[0]!, line: 3, message: 'Cannot find module cloudflare:test' }];
    });
    try {
      const draft = await writeEvidence(pkgInput(root), llm);
      expect(calls.length).toBeGreaterThan(0);
      const c = calls[0]!;
      expect(c.root).toBe(path.join(root, 'shop', 'worker'));
      expect(c.tsconfig).toBe('tsconfig.json');
      expect(c.files).toHaveLength(1);
      expect(c.files[0]).toMatch(/^\.\.\/\.\.\/\.lemmata\/tmp\/overlay-[0-9a-f]+\/shop\/worker\/tests\/lemmata\/demo\/R-demo-001\.test\.ts$/);
      const overlay = path.join(root, ...c.files[0]!.split('/').slice(2, 5));
      expect(c.overlayRoot).toBe(path.join(overlay, 'shop', 'worker'));
      // the package-relative error is reported against the draft
      expect(draft.problems.map((p) => p.problem).join('\n')).toContain(`${id}.test.ts:3: Cannot find module cloudflare:test`);
      expect(draft.files).toEqual([]);
      noOverlayLeft(root);
    } finally {
      vi.mocked(typecheckModule.typecheck).mockImplementation(real);
    }
  }, 120_000);

  it("a package suite's drafts typecheck against the package's own node_modules", async () => {
    const root = packageRepo();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: pkgTest(id) }], contract: [pkgEntry([id])], skipped: [] },
    });
    const draft = await writeEvidence(pkgInput(root), llm);
    expect(draft.problems).toEqual([]);
    expect(draft.files.map((f) => f.path)).toEqual([`${id}.test.ts`]);
    // removing the overlay unlinked the junction only: the package's real dependencies are still there
    expect(existsSync(path.join(root, 'shop', 'worker', 'node_modules', 'typescript', 'package.json'))).toBe(true);
    noOverlayLeft(root);
  }, 120_000);

  it('the prompt says tests run in the package root', async () => {
    const root = packageRepo();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: pkgTest(id) }], contract: [pkgEntry([id])], skipped: [] },
    });
    await writeEvidence(pkgInput(root), llm);
    const user = llm.calls[0]!.user;
    expect(user).toContain('Test environment (suite worker):');
    expect(user).toContain('Tests run with vitest in the package shop/worker');
  }, 120_000);

  it("an interrupt during the type check unlinks the overlay's package node_modules, never the real one", async () => {
    const root = packageRepo();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: pkgTest(id) }], contract: [pkgEntry([id])], skipped: [] },
    });
    const before = new Set(process.listeners('exit'));
    let link = '';
    let linkedDuring = false;
    let linkedAfterInterrupt = true;
    const real = vi.mocked(typecheckModule.typecheck).getMockImplementation()!;
    vi.mocked(typecheckModule.typecheck).mockImplementation(async (_r, _files, opts = {}) => {
      link = path.join(opts.overlayRoot!, 'node_modules');
      linkedDuring = existsSync(path.join(link, 'typescript', 'package.json'));
      // what the process runs on exit / Ctrl+C
      for (const fn of process.listeners('exit').filter((f) => !before.has(f))) (fn as () => void)();
      linkedAfterInterrupt = existsSync(link);
      return [];
    });
    try {
      await writeEvidence(pkgInput(root), llm);
    } finally {
      vi.mocked(typecheckModule.typecheck).mockImplementation(real);
    }
    expect(linkedDuring).toBe(true);
    expect(linkedAfterInterrupt).toBe(false);
    expect(existsSync(path.join(root, 'shop', 'worker', 'node_modules', 'typescript', 'package.json'))).toBe(true);
    // released after the check: no handler left behind
    expect(process.listeners('exit').filter((f) => !before.has(f))).toEqual([]);
    noOverlayLeft(root);
  }, 120_000);
});

describe('writeEvidence verify.tsconfig', () => {
  it('typechecks the drafts against verify.tsconfig', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] },
    });
    const verify = { vitestConfig: null, tsconfig: 'tsconfig.missing.json', prepare: null, witness: 'file' as const };
    await expect(writeEvidence(input(root, [rule(1)], { verify }), llm)).rejects.toThrow(/no tsconfig\.missing\.json/);
    noOverlayLeft(root);
  });
});

describe('writeEvidence trial at HEAD', () => {
  // Outcomes come from file content only (never call order): /*RED*/ fails an assertion, /*NOLOAD*/ does not
  // load, and a test importing a helper that contains /*BROKEN*/ fails.
  const fakeRunner = (opts: { throws?: boolean; plainError?: boolean; throwsFromRun?: number; runErrors?: string[] } = {}) => {
    const runs: string[][] = [];
    return {
      runs,
      typecheck: async () => [],
      runTests: async (root: string, files: string[]) => {
        if (opts.throws) throw new AdapterError('vitest is not installed');
        if (opts.plainError) throw new Error('spawn EPERM');
        if (opts.throwsFromRun !== undefined && runs.length + 1 >= opts.throwsFromRun) throw new AdapterError('vitest timed out after 600000 ms');
        runs.push(files);
        if (opts.runErrors) return { outcomes: [], witnessed: new Map(), runErrors: opts.runErrors, loadFailures: [], properties: new Map() };
        const outcomes: { file: string; name: string; status: 'pass' | 'fail'; ruleIds: string[]; message?: string; assertion?: boolean }[] = [];
        const loadFailures: { file: string; message: string }[] = [];
        // /*REFUSE*/ in a test or helper: the import guard refused an import there; /*REFUSEOUT*/: nobody can be blamed.
        const guardRefusals: { importer: string | null; id: string; why: string }[] = [];
        for (const f of files) {
          const text = readFileSync(path.join(root, f), 'utf8');
          const id = /(R-[a-z]+-\d{3})\.test\.ts$/.exec(f)![1]!;
          const helperNames = [...text.matchAll(/'\.\/helpers\/([\w-]+)'/g)].map((m) => m[1]!);
          const helpers = helperNames.map((n) => readFileSync(path.join(root, path.dirname(f), 'helpers', `${n}.ts`), 'utf8'));
          const refused = text.includes('/*REFUSE*/') || helpers.some((h) => h.includes('/*REFUSE*/'));
          if (text.includes('/*REFUSE*/')) guardRefusals.push({ importer: f, id: '/abs/secret/.env', why: 'secret-name' });
          helperNames.forEach((n, i) => {
            if (helpers[i]!.includes('/*REFUSE*/')) guardRefusals.push({ importer: `${path.dirname(f)}/helpers/${n}.ts`, id: '/abs/secret/.env', why: 'secret-name' });
          });
          if (text.includes('/*REFUSEOUT*/')) guardRefusals.push({ importer: null, id: '/abs/x', why: 'outside' });
          if (refused) loadFailures.push({ file: f, message: 'import refused' });
          else if (text.includes('/*NOLOAD*/')) loadFailures.push({ file: f, message: 'Cannot find module ./gone' });
          else if (text.includes('/*THROWS*/')) {
            outcomes.push({ file: f, name: `cap [${id}]`, status: 'fail', ruleIds: [id], message: 'TypeError: pickCovers is not a function', assertion: false });
          } else if (text.includes('/*RED*/') || helpers.some((h) => h.includes('/*BROKEN*/'))) {
            outcomes.push({
              file: f,
              name: `cap [${id}]`,
              status: 'fail',
              ruleIds: [id],
              message: 'AssertionError: expected 50 to be less than or equal to 36',
              assertion: true,
            });
          } else outcomes.push({ file: f, name: `cap [${id}]`, status: 'pass', ruleIds: [id] });
        }
        return { outcomes, witnessed: new Map(), runErrors: [] as string[], loadFailures, properties: new Map(), guardRefusals };
      },
    };
  };
  const RED = '/*RED*/\n';
  const helper = 'export const clips = (n: number): string[] => Array.from({ length: n }, (_, i) => `c${i}`);\n';
  const usesHelper = (id: string, extra = '') =>
    goodTest(id, { extra }).replace("from '../../../src/cap';", "from '../../../src/cap';\nimport { clips } from './helpers/clips';\nvoid clips;");
  const out = (files: { path: string; content: string }[], ids: string[], more: Record<string, unknown> = {}) => ({
    files,
    contract: [capEntry(ids)],
    skipped: [],
    ...more,
  });
  const content = (draft: { files: { path: string; content: string }[] }, p: string) => draft.files.find((f) => f.path === p)?.content;

  it('a green batch makes no repair call', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const runner = fakeRunner();
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a) }, { path: `${b}.test.ts`, content: goodTest(b) }], [a, b]),
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner } }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(runner.runs).toHaveLength(1);
    expect(draft.trial).toEqual({ green: [a, b], flagged: [], droppedRed: [], droppedRefused: [], repaired: [], notTrialled: [], couldNotRun: [] });
    expect(draft.files.map((f) => f.path).sort()).toEqual([`${a}.test.ts`, `${b}.test.ts`]);
    expect(existsSync(path.join(root, 'tests')) ? readdirSync(path.join(root, 'tests')) : []).toEqual(['lemmata']);
  }, 120_000);

  it('a red test fixed by the repair is kept and listed as repaired', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const runner = fakeRunner();
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: RED }) }, { path: `${b}.test.ts`, content: goodTest(b) }], [a, b]),
      // Also resends the green rule's file: that copy must be ignored.
      'evidence-trial-repair:demo': out(
        [{ path: `${a}.test.ts`, content: goodTest(a) }, { path: `${b}.test.ts`, content: goodTest(b, { extra: '// rewritten\n' }) }],
        [a, b],
      ),
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner } }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-trial-repair:demo']);
    const repairUser = llm.calls[1]!.user;
    expect(repairUser).toContain('expected 50 to be less than or equal to 36');
    expect(repairUser).toContain(`--- ${a}.test.ts`);
    expect(repairUser).not.toContain(`--- ${b}.test.ts`);
    expect(content(draft, `${a}.test.ts`)).toBe(goodTest(a));
    expect(content(draft, `${b}.test.ts`)).toBe(goodTest(b));
    expect(draft.trial!.green.sort()).toEqual([a, b]);
    expect(draft.trial!.repaired).toEqual([{ ruleId: a, failure: expect.stringContaining('expected 50 to be less than or equal to 36') }]);
    expect(draft.trial!.droppedRed).toEqual([]);
    expect(runner.runs).toHaveLength(2);
    expect(runner.runs[1]!.map((f) => f.split('/').pop()).sort()).toEqual([`${a}.test.ts`, `${b}.test.ts`]);
  }, 120_000);

  it('a red test still red after the repair is dropped and listed with its failure', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: RED }) }, { path: `${b}.test.ts`, content: goodTest(b) }], [a, b]),
      'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: `${RED}// tried\n` }) }], [a]),
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
    expect(draft.files.map((f) => f.path)).toEqual([`${b}.test.ts`]);
    expect(draft.trial!.green).toEqual([b]);
    expect(draft.trial!.droppedRed).toEqual([{ ruleId: a, failure: expect.stringContaining('expected 50 to be less than or equal to 36') }]);
    expect(draft.trial!.flagged).toEqual([]);
    // The rule's contract use goes with it.
    expect(draft.contract.entries.flatMap((e) => e.rules)).not.toContain(a);
  }, 120_000);

  it('codeBreaksRule keeps an unchanged red test and flags it', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const red = usesHelper(a, RED);
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: red }, { path: 'helpers/clips.ts', content: helper }], [a]),
      'evidence-trial-repair:demo': out([], [a], { codeBreaksRule: [{ ruleId: a, reason: 'pickCovers returns all 50 clips; the rule says at most 36' }] }),
    });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner() } }), llm);
    expect(content(draft, `${a}.test.ts`)).toBe(red);
    expect(content(draft, 'helpers/clips.ts')).toBe(helper);
    expect(draft.trial!.flagged).toEqual([
      { ruleId: a, reason: 'pickCovers returns all 50 clips; the rule says at most 36', failure: expect.stringContaining('expected 50') },
    ]);
    expect(draft.trial!.droppedRed).toEqual([]);
    expect(draft.trial!.green).toEqual([]);
  }, 120_000);

  it('ignores codeBreaksRule for a test that failed on a thrown error, not an assertion', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const crash = goodTest(a, { extra: '/*THROWS*/\n' });
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: crash }], [a]),
      'evidence-trial-repair:demo': out([], [a], { codeBreaksRule: [{ ruleId: a, reason: 'pickCovers is broken' }] }),
    });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner() } }), llm);
    expect(draft.trial!.flagged).toEqual([]);
    expect(draft.trial!.droppedRed).toEqual([{ ruleId: a, failure: expect.stringContaining('TypeError: pickCovers is not a function') }]);
    expect(content(draft, `${a}.test.ts`)).toBeUndefined();
  }, 120_000);

  it('ignores codeBreaksRule for a load failure or a changed helper', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': out(
        [
          { path: `${a}.test.ts`, content: goodTest(a, { extra: '/*NOLOAD*/\n' }) },
          { path: `${b}.test.ts`, content: usesHelper(b, RED) },
          { path: 'helpers/clips.ts', content: helper },
        ],
        [a, b],
      ),
      'evidence-trial-repair:demo': out([{ path: 'helpers/clips.ts', content: `${helper}// touched\n` }], [a, b], {
        codeBreaksRule: [
          { ruleId: a, reason: 'the code is wrong' },
          { ruleId: b, reason: 'the code is wrong' },
        ],
      }),
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
    expect(draft.trial!.flagged).toEqual([]);
    expect(draft.trial!.droppedRed.map((d) => d.ruleId).sort()).toEqual([a, b]);
    expect(draft.trial!.droppedRed.find((d) => d.ruleId === a)!.failure).toContain('did not load');
    expect(draft.files.filter((f) => f.path.endsWith('.test.ts'))).toEqual([]);
  }, 120_000);

  it('rejects a repaired test with fewer assertions', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const red = goodTest(a, { extra: RED });
    const weak = goodTest(a).replace('expect(pickCovers(input).length).toBeLessThanOrEqual(36);', 'void pickCovers(input);');
    expect(weak).not.toBe(goodTest(a));
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: red }], [a]),
      'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: weak }], [a]),
    });
    const runner = fakeRunner();
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner } }), llm);
    // The old file ran again, so the rule ends red and is dropped.
    expect(runner.runs).toHaveLength(2);
    expect(draft.trial!.green).toEqual([]);
    expect(draft.trial!.repaired).toEqual([]);
    expect(draft.trial!.droppedRed.map((d) => d.ruleId)).toEqual([a]);
    expect(draft.files).toEqual([]);
    expect(draft.problems.map((p) => p.problem).join('\n')).toMatch(/fewer expect\/assert calls/);
  }, 120_000);

  it('rejects a repaired test that drops a pinned value', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const red = goodTest(a, { extra: RED });
    const moved = goodTest(a).replaceAll('36', '40');
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: red }], [a]),
      'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: moved }], [a]),
    });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner() } }), llm);
    expect(draft.trial!.green).toEqual([]);
    expect(draft.trial!.droppedRed.map((d) => d.ruleId)).toEqual([a]);
    expect(draft.files).toEqual([]);
    expect(draft.problems.map((p) => p.problem).join('\n')).toMatch(/pinned value 36/);
  }, 120_000);

  it('keeps the pre-repair batch when the repair leaves fewer rules green', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': out(
        [
          { path: `${a}.test.ts`, content: usesHelper(a) },
          { path: `${b}.test.ts`, content: usesHelper(b, RED) },
          { path: 'helpers/clips.ts', content: helper },
        ],
        [a, b],
      ),
      // Fixes b's test but breaks the helper a also imports: a turns red.
      'evidence-trial-repair:demo': out(
        [
          { path: `${b}.test.ts`, content: usesHelper(b) },
          { path: 'helpers/clips.ts', content: `${helper}/*BROKEN*/\n` },
        ],
        [a, b],
      ),
    });
    const runner = fakeRunner();
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner } }), llm);
    expect(runner.runs).toHaveLength(2);
    expect(content(draft, 'helpers/clips.ts')).toBe(helper);
    expect(content(draft, `${a}.test.ts`)).toBe(usesHelper(a));
    expect(content(draft, `${b}.test.ts`)).toBeUndefined();
    expect(draft.trial!.green).toEqual([a]);
    expect(draft.trial!.repaired).toEqual([]);
    expect(draft.trial!.droppedRed).toEqual([{ ruleId: b, failure: expect.stringContaining('expected 50') }]);
  }, 120_000);

  it('keeps the pre-repair batch when the repair turns a green rule red, even if another turns green', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const llm = fakeLlm({
      'evidence:demo': out(
        [
          { path: `${a}.test.ts`, content: usesHelper(a) },
          { path: `${b}.test.ts`, content: goodTest(b, { extra: RED }) },
          { path: 'helpers/clips.ts', content: helper },
        ],
        [a, b],
      ),
      // Fixes b (red -> green) but breaks the helper only a imports (green -> red): same count, still undone.
      'evidence-trial-repair:demo': out(
        [
          { path: `${b}.test.ts`, content: goodTest(b) },
          { path: 'helpers/clips.ts', content: `${helper}/*BROKEN*/\n` },
        ],
        [a, b],
      ),
    });
    const runner = fakeRunner();
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner } }), llm);
    expect(runner.runs).toHaveLength(2);
    expect(content(draft, 'helpers/clips.ts')).toBe(helper);
    expect(content(draft, `${a}.test.ts`)).toBe(usesHelper(a));
    expect(content(draft, `${b}.test.ts`)).toBeUndefined();
    expect(draft.trial!.green).toEqual([a]);
    expect(draft.trial!.repaired).toEqual([]);
    expect(draft.trial!.droppedRed).toEqual([{ ruleId: b, failure: expect.stringContaining('expected 50') }]);
    expect(draft.problems.map((p) => p.problem).join('\n')).toContain(`green before the trial repair is not green after it: ${a}`);
  }, 120_000);

  it('keeps the batch untested when the trial cannot run', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const red = goodTest(a, { extra: RED });
    const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: red }], [a]) });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner({ throws: true }) } }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(content(draft, `${a}.test.ts`)).toBe(red);
    expect(draft.trial).toEqual({
      green: [],
      flagged: [],
      droppedRed: [],
      droppedRefused: [],
      repaired: [],
      notTrialled: [],
      couldNotRun: [{ batch: 'demo', message: expect.stringContaining('vitest is not installed') }],
    });
  }, 120_000);

  it('a trial run that throws a plain Error keeps the batch and lists it as could not run', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const red = goodTest(a, { extra: RED });
    const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: red }], [a]) });
    const run = async () => {
      throw new Error('EBUSY: resource busy or locked, rmdir');
    };
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner(), run } }), llm);
    expect(content(draft, `${a}.test.ts`)).toBe(red);
    expect(draft.trial!.couldNotRun).toEqual([{ batch: 'demo', message: expect.stringContaining('EBUSY') }]);
  }, 120_000);

  it('a runner that throws a plain Error keeps the batch and lists it as could not run', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a) }], [a]) });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner({ plainError: true }) } }), llm);
    expect(content(draft, `${a}.test.ts`)).toBe(goodTest(a));
    expect(draft.trial!.couldNotRun).toEqual([{ batch: 'demo', message: expect.stringContaining('spawn EPERM') }]);
  }, 120_000);

  it('errors that cannot be pinned on one test: could not run, batch kept', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a) }], [a]) });
    const runner = fakeRunner({ runErrors: ['Unhandled Rejection: boom\n at x'] });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner } }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(content(draft, `${a}.test.ts`)).toBe(goodTest(a));
    expect(draft.trial!.couldNotRun).toEqual([{ batch: 'demo', message: expect.stringContaining('Unhandled Rejection: boom') }]);
    expect(draft.trial!.green).toEqual([]);
  }, 120_000);

  it('a trial dir that could not be removed is listed as a problem; the result still counts', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a) }], [a]) });
    const run = async (_r: string, _e: string, _s: string, files: { path: string }[]) => ({
      kind: 'ran' as const,
      total: 1,
      passed: 1,
      passedFiles: files.filter((f) => f.path.endsWith('.test.ts')).map((f) => f.path),
      failing: [],
      loadFailures: [],
      runErrors: [],
      typeErrors: [],
      refused: [],
      leftover: 'could not remove the trial dir tests/lemmata-trial-abc (it holds unreviewed tests; delete it): EBUSY',
    });
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner: fakeRunner(), run } }), llm);
    expect(draft.trial!.green).toEqual([a]);
    expect(draft.problems.map((p) => p.problem)).toContainEqual(expect.stringContaining('could not remove the trial dir tests/lemmata-trial-abc'));
  }, 120_000);

  it('keeps the pre-repair batch when the run after the repair cannot run', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const red = goodTest(a, { extra: RED });
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: red }, { path: `${b}.test.ts`, content: goodTest(b) }], [a, b]),
      'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: goodTest(a) }], [a]),
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner({ throwsFromRun: 2 }) } }), llm);
    expect(draft.problems.map((p) => p.problem).join('\n')).toContain('the run after the trial repair could not run (vitest timed out');
    expect(content(draft, `${a}.test.ts`)).toBeUndefined();
    expect(content(draft, `${b}.test.ts`)).toBe(goodTest(b));
    expect(draft.trial!.green).toEqual([b]);
    expect(draft.trial!.repaired).toEqual([]);
    expect(draft.trial!.droppedRed).toEqual([{ ruleId: a, failure: expect.stringContaining('expected 50') }]);
  }, 120_000);

  it('keeps the pre-repair batch when the repair breaks the static checks of a rule that was not trialled', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const scoreTest = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { score } from '../../../src/score';
import { clips } from './helpers/clips';

describe('score', () => {
  it('scores [${b}]', () => {
    witness('${b}');
    expect(score(clips(1))).toBeGreaterThanOrEqual(0);
  });
});
`;
    const entry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [b], origin: 'proposed' as const };
    const first = {
      files: [
        { path: `${a}.test.ts`, content: usesHelper(a, RED) },
        { path: `${b}.test.ts`, content: scoreTest },
        { path: 'helpers/clips.ts', content: helper },
      ],
      contract: [capEntry([a]), entry],
      skipped: [],
    };
    const llm = fakeLlm({
      'evidence:demo': first,
      // A helper calling witness() fails the static checks of every rule importing it, b included.
      'evidence-trial-repair:demo': out(
        [{ path: 'helpers/clips.ts', content: `import { witness } from 'lemmata/witness';\n${helper}witness('${a}');\n` }],
        [a],
      ),
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
    expect(draft.problems.map((p) => p.problem).join('\n')).toContain('the trial repair broke the static checks of a rule that was not trialled');
    expect(content(draft, 'helpers/clips.ts')).toBe(helper);
    expect(content(draft, `${b}.test.ts`)).toBe(scoreTest);
    expect(draft.trial!.notTrialled).toEqual([{ ruleId: b, reason: 'interface not built yet' }]);
    expect(draft.trial!.droppedRed.map((d) => d.ruleId)).toEqual([a]);
  }, 120_000);

  it('a helper only a dropped red rule used is dropped too, and never shown to the next batch', async () => {
    const root = fixtureCopy();
    const rules = Array.from({ length: 16 }, (_, i) => rule(i + 1));
    const ids = rules.map((r) => r.id);
    const lonely = 'export const lonelyClips = (n: number): string[] => Array.from({ length: n }, (_, i) => `c${i}`);\n';
    const usesLonely = (id: string) =>
      goodTest(id, { extra: RED }).replace(
        "from '../../../src/cap';",
        "from '../../../src/cap';\nimport { lonelyClips } from './helpers/lonely';\nvoid lonelyClips;",
      );
    const llm = fakeLlm({
      'evidence:demo#1': out(
        [
          { path: `${ids[0]}.test.ts`, content: usesLonely(ids[0]!) },
          ...ids.slice(1, 15).map((id) => ({ path: `${id}.test.ts`, content: goodTest(id) })),
          { path: 'helpers/lonely.ts', content: lonely },
        ],
        ids.slice(0, 15),
      ),
      'evidence-trial-repair:demo#1': out([], [ids[0]!]),
      'evidence:demo#2': out([{ path: `${ids[15]}.test.ts`, content: goodTest(ids[15]!) }], [ids[15]!]),
    });
    const draft = await writeEvidence(input(root, rules, { trial: { runner: fakeRunner() } }), llm);
    expect(draft.trial!.droppedRed.map((d) => d.ruleId)).toEqual([ids[0]]);
    expect(draft.files.map((f) => f.path)).not.toContain('helpers/lonely.ts');
    expect(llm.calls.find((c) => c.label === 'evidence:demo#2')!.user).not.toContain('lonelyClips');
  }, 180_000);

  it('two batches: their trial reports are merged and a batch that cannot run is tagged demo#2', async () => {
    const root = fixtureCopy();
    const rules = Array.from({ length: 16 }, (_, i) => rule(i + 1));
    const ids = rules.map((r) => r.id);
    const llm = fakeLlm({
      'evidence:demo#1': out(ids.slice(0, 15).map((id) => ({ path: `${id}.test.ts`, content: goodTest(id) })), ids.slice(0, 15)),
      'evidence:demo#2': out([{ path: `${ids[15]}.test.ts`, content: goodTest(ids[15]!) }], [ids[15]!]),
    });
    const inner = fakeRunner();
    const runner = {
      ...inner,
      runTests: async (r: string, files: string[]) => {
        if (files.some((f) => f.endsWith(`${ids[15]}.test.ts`))) throw new AdapterError('vitest crashed');
        return inner.runTests(r, files);
      },
    };
    const draft = await writeEvidence(input(root, rules, { trial: { runner } }), llm);
    expect(draft.trial).toEqual({
      green: ids.slice(0, 15),
      flagged: [],
      droppedRed: [],
      droppedRefused: [],
      repaired: [],
      notTrialled: [],
      couldNotRun: [{ batch: 'demo#2', message: expect.stringContaining('vitest crashed') }],
    });
    expect(draft.files).toHaveLength(16);
  }, 180_000);

  it('rules of a proposed interface skip the trial', async () => {
    const root = fixtureCopy();
    const [a, b] = [idOf(1), idOf(2)];
    const scoreTest = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { score } from '../../../src/score';

describe('score', () => {
  it('scores [${b}]', () => {
    witness('${b}');
    expect(score(['a'])).toBeGreaterThanOrEqual(0);
  });
});
/*NOLOAD*/
`;
    const entry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [b], origin: 'proposed' as const };
    const runner = fakeRunner();
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${a}.test.ts`, content: goodTest(a) }, { path: `${b}.test.ts`, content: scoreTest }], contract: [capEntry([a]), entry], skipped: [] },
    });
    const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner } }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(runner.runs[0]!.map((f) => f.split('/').pop())).toEqual([`${a}.test.ts`]);
    expect(content(draft, `${b}.test.ts`)).toBe(scoreTest);
    expect(draft.trial!.notTrialled).toEqual([{ ruleId: b, reason: 'interface not built yet' }]);
    expect(draft.trial!.green).toEqual([a]);
    expect(draft.contract.entries).toContainEqual(entry);
  }, 120_000);

  describe('import guard refusals', () => {
    const REFUSE = '/*REFUSE*/\n';
    it('drops a refused draft at once, without a repair round for it', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const llm = fakeLlm({
        'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: REFUSE }) }, { path: `${b}.test.ts`, content: goodTest(b, { extra: RED }) }], [a, b]),
        'evidence-trial-repair:demo': out([{ path: `${b}.test.ts`, content: goodTest(b) }], [b]),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-trial-repair:demo']);
      const repairUser = llm.calls[1]!.user;
      expect(repairUser).toContain(`--- ${b}.test.ts`);
      expect(repairUser).not.toContain(`--- ${a}.test.ts`);
      expect(repairUser).not.toContain('/abs/secret');
      expect(content(draft, `${a}.test.ts`)).toBeUndefined();
      expect(draft.trial!.droppedRefused).toEqual([{ ruleId: a, why: 'secret-name' }]);
      expect(draft.trial!.repaired.map((r) => r.ruleId)).toEqual([b]);
      expect(draft.trial!.flagged).toEqual([]);
      expect(draft.trial!.droppedRed).toEqual([]);
      expect(draft.trial!.green).toEqual([b]);
      expect(draft.contract.entries.flatMap((e) => e.rules)).not.toContain(a);
    }, 120_000);

    it('a refusal in a helper drops every trialled rule whose test reaches it', async () => {
      const root = fixtureCopy();
      const [a, b, c] = [idOf(1), idOf(2), idOf(3)];
      const llm = fakeLlm({
        'evidence:demo': out(
          [
            { path: `${a}.test.ts`, content: usesHelper(a) },
            { path: `${b}.test.ts`, content: goodTest(b) },
            { path: `${c}.test.ts`, content: usesHelper(c) },
            { path: 'helpers/clips.ts', content: `${helper}/*REFUSE*/\n` },
          ],
          [a, b, c],
        ),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2), rule(3)], { trial: { runner: fakeRunner() } }), llm);
      expect(llm.calls.map((c2) => c2.label)).toEqual(['evidence:demo']);
      expect(draft.trial!.droppedRefused).toEqual([{ ruleId: a, why: 'secret-name' }, { ruleId: c, why: 'secret-name' }]);
      expect(draft.trial!.green).toEqual([b]);
      expect(draft.files.map((f) => f.path)).toEqual([`${b}.test.ts`]);
    }, 120_000);

    it('a refusal nobody can be blamed for drops every trialled draft of the batch, with no repair call', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const ta = goodTest(a, { extra: '/*REFUSEOUT*/\n' });
      const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: ta }, { path: `${b}.test.ts`, content: goodTest(b, { extra: RED }) }], [a, b]) });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
      expect(draft.trial!.couldNotRun).toEqual([
        { batch: 'demo', message: 'a run-time refusal no draft can be blamed for (outside)' },
      ]);
      expect(draft.files).toEqual([]);
      expect(draft.trial!.droppedRefused).toEqual([{ ruleId: a, why: 'outside' }, { ruleId: b, why: 'outside' }]);
      expect(draft.contract.entries.flatMap((e) => e.rules)).toEqual([]);
    }, 120_000);

    it('an unattributable refusal also drops the batch helpers only the dropped rules use; a rule without a trial keeps its own', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const scoreTest = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { score } from '../../../src/score';
import { kept } from './helpers/kept';

describe('score', () => {
  it('scores [${b}]', () => {
    witness('${b}');
    void kept;
    expect(score(['a'])).toBeGreaterThanOrEqual(0);
  });
});
`;
      const entry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [b], origin: 'proposed' as const };
      const llm = fakeLlm({
        'evidence:demo': {
          files: [
            { path: `${a}.test.ts`, content: usesHelper(a, '/*REFUSEOUT*/\n') },
            { path: `${b}.test.ts`, content: scoreTest },
            { path: 'helpers/clips.ts', content: helper },
            { path: 'helpers/kept.ts', content: 'export const kept = 1;\n' },
          ],
          contract: [capEntry([a]), entry],
          skipped: [],
        },
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
      expect(draft.trial!.droppedRefused).toEqual([{ ruleId: a, why: 'outside' }]);
      expect(draft.trial!.notTrialled).toEqual([{ ruleId: b, reason: 'interface not built yet' }]);
      expect(draft.trial!.couldNotRun.map((c) => c.batch)).toEqual(['demo']);
      expect(draft.files.map((f) => f.path).sort()).toEqual([`${b}.test.ts`, 'helpers/kept.ts']);
    }, 120_000);

    it('a refusal that first appears after the repair drops the repaired rule as refused', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const llm = fakeLlm({
        'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: RED }) }, { path: `${b}.test.ts`, content: goodTest(b) }], [a, b]),
        'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: REFUSE }) }], [a]),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(draft.trial!.droppedRefused).toEqual([{ ruleId: a, why: 'secret-name' }]);
      expect(draft.trial!.repaired).toEqual([]);
      expect(draft.trial!.droppedRed).toEqual([]);
      expect(draft.trial!.green).toEqual([b]);
      expect(draft.files.map((f) => f.path)).toEqual([`${b}.test.ts`]);
    }, 120_000);

    it('a refused helper never reaches the repair prompt or the drafts, and its users are dropped as refused', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const llm = fakeLlm({
        'evidence:demo': out(
          [
            { path: `${a}.test.ts`, content: usesHelper(a) },
            { path: `${b}.test.ts`, content: goodTest(b, { extra: RED }) },
            { path: 'helpers/clips.ts', content: `${helper}/*REFUSE*/\n` },
          ],
          [a, b],
        ),
        'evidence-trial-repair:demo': out([{ path: `${b}.test.ts`, content: goodTest(b) }], [b]),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-trial-repair:demo']);
      expect(llm.calls[1]!.user).not.toContain('helpers/clips.ts');
      expect(draft.files.map((f) => f.path)).toEqual([`${b}.test.ts`]);
      expect(draft.trial!.droppedRefused).toEqual([{ ruleId: a, why: 'secret-name' }]);
      expect(draft.trial!.repaired.map((r) => r.ruleId)).toEqual([b]);
    }, 120_000);

    it('a rule without a trial that reaches a refused helper is dropped as refused too', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const scoreTest = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { score } from '../../../src/score';
import { clips } from './helpers/clips';

describe('score', () => {
  it('scores [${b}]', () => {
    witness('${b}');
    void clips;
    expect(score(['a'])).toBeGreaterThanOrEqual(0);
  });
});
`;
      const entry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [b], origin: 'proposed' as const };
      const llm = fakeLlm({
        'evidence:demo': {
          files: [
            { path: `${a}.test.ts`, content: usesHelper(a) },
            { path: `${b}.test.ts`, content: scoreTest },
            { path: 'helpers/clips.ts', content: `${helper}/*REFUSE*/\n` },
          ],
          contract: [capEntry([a]), entry],
          skipped: [],
        },
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(draft.files).toEqual([]);
      expect(draft.trial!.droppedRefused.map((d) => d.ruleId).sort()).toEqual([a, b]);
      expect(draft.trial!.notTrialled).toEqual([]);
    }, 120_000);

    it('a rule green before the repair and refused after it undoes the repair', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const llm = fakeLlm({
        'evidence:demo': out([{ path: `${a}.test.ts`, content: usesHelper(a) }, { path: `${b}.test.ts`, content: goodTest(b, { extra: RED }) }, { path: 'helpers/clips.ts', content: helper }], [a, b]),
        'evidence-trial-repair:demo': out([{ path: `${b}.test.ts`, content: goodTest(b) }, { path: 'helpers/clips.ts', content: `${helper}/*REFUSE*/\n` }], [b]),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(draft.problems.map((p) => p.problem).join('\n')).toContain(`green before the trial repair is not green after it: ${a}`);
      expect(draft.trial!.droppedRefused).toEqual([]);
      expect(content(draft, 'helpers/clips.ts')).toBe(helper);
      expect(draft.trial!.green).toEqual([a]);
    }, 120_000);

    it('a repair that makes a helper refused, reached by a rule without a trial, is undone', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const scoreTest = `import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { score } from '../../../src/score';
import { clips } from './helpers/clips';

describe('score', () => {
  it('scores [${b}]', () => {
    witness('${b}');
    void clips;
    expect(score(['a'])).toBeGreaterThanOrEqual(0);
  });
});
`;
      const entry = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [b], origin: 'proposed' as const };
      const redA = usesHelper(a, RED);
      const llm = fakeLlm({
        'evidence:demo': {
          files: [{ path: `${a}.test.ts`, content: redA }, { path: `${b}.test.ts`, content: scoreTest }, { path: 'helpers/clips.ts', content: helper }],
          contract: [capEntry([a]), entry],
          skipped: [],
        },
        'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: usesHelper(a) }, { path: 'helpers/clips.ts', content: `${helper}/*REFUSE*/\n` }], [a]),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(draft.problems.map((p) => p.problem).join('\n')).toContain('reached by a rule that was not trialled');
      expect(draft.trial!.droppedRefused).toEqual([]);
      expect(draft.trial!.notTrialled).toEqual([{ ruleId: b, reason: 'interface not built yet' }]);
      expect(content(draft, 'helpers/clips.ts')).toBe(helper);
      expect(content(draft, `${b}.test.ts`)).toBe(scoreTest);
    }, 120_000);

    it('an unattributable refusal only in the run after the repair undoes the repair', async () => {
      const root = fixtureCopy();
      const [a, b] = [idOf(1), idOf(2)];
      const llm = fakeLlm({
        'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a) }, { path: `${b}.test.ts`, content: goodTest(b, { extra: RED }) }], [a, b]),
        'evidence-trial-repair:demo': out([{ path: `${b}.test.ts`, content: goodTest(b, { extra: '/*REFUSEOUT*/\n' }) }], [b]),
      });
      const draft = await writeEvidence(input(root, [rule(1), rule(2)], { trial: { runner: fakeRunner() } }), llm);
      expect(draft.problems.map((p) => p.problem).join('\n')).toContain('no draft can be blamed for (outside)');
      expect(draft.trial!.droppedRefused).toEqual([]);
      expect(draft.trial!.green).toEqual([a]);
    }, 120_000);

    it('the review file lists the refused rules with the why only', () => {
      const lines = trialSections({
        green: [], flagged: [], droppedRed: [], repaired: [], notTrialled: [], couldNotRun: [],
        droppedRefused: [{ ruleId: 'R-demo-001', why: 'secret-name' }],
      });
      expect(lines).toContain('## Dropped: refused at run time');
      expect(lines).toContain('- R-demo-001: secret-name');
    });

    it('the review file explains witness-sink refusals in a sentence', () => {
      const lines = trialSections({
        green: [], flagged: [], droppedRed: [], repaired: [], notTrialled: [], couldNotRun: [],
        droppedRefused: [
          { ruleId: 'R-demo-001', why: 'caller' },
          { ruleId: 'R-demo-002', why: 'outside-test' },
          { ruleId: 'R-demo-003', why: 'tampered' },
          { ruleId: 'R-demo-004', why: 'sink-replaced' },
        ],
      });
      expect(lines).toContain('- R-demo-001: witness was called from a module other than the running evidence test (caller)');
      expect(lines).toContain('- R-demo-002: witness was called while no test of the file was running (outside-test)');
      expect(lines).toContain("- R-demo-003: the witness check's built-ins, sink or test state were tampered with (tampered)");
      expect(lines).toContain('- R-demo-004: the witness sink was replaced or could not be set up for the file (sink-replaced)');
    });
  });

  it('trial null: behaviour and calls exactly as before', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const red = goodTest(a, { extra: RED });
    const llm = fakeLlm({ 'evidence:demo': out([{ path: `${a}.test.ts`, content: red }], [a]) });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(draft.trial).toBeNull();
    expect(content(draft, `${a}.test.ts`)).toBe(red);
    expect(draft.problems).toEqual([]);
  }, 120_000);

  it('survivors mode: the trial repair also sends the survivors addendum and its notAboutRule wins', async () => {
    const root = fixtureCopy();
    const a = idOf(1);
    const runner = fakeRunner();
    const llm = fakeLlm({
      'evidence:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: RED }) }], [a], {
        notAboutRule: [{ ruleId: a, survivor: 'S1', reason: 'first answer' }],
      }),
      'evidence-trial-repair:demo': out([{ path: `${a}.test.ts`, content: goodTest(a, { extra: '// fixed\n' }) }], [a], {
        notAboutRule: [{ ruleId: a, survivor: 'S1', reason: 'equivalent mutant' }],
      }),
    });
    const survivors = { ruleId: a, list: [{ id: 'S1', record: survivorRecord }], existing: [] };
    const draft = await writeEvidence(input(root, [rule(1)], { trial: { runner }, survivors }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-trial-repair:demo']);
    for (const c of llm.calls) expect(c.system).toBe(`${EVIDENCE_SYSTEM}\n\n${EVIDENCE_SURVIVORS_SYSTEM}`);
    expect(draft.notAboutRule).toEqual([{ ruleId: a, survivor: 'S1', reason: 'equivalent mutant' }]);
  }, 120_000);
});

describe('writeEvidence survivors mode', () => {
  const survivors = (id: string) => ({
    ruleId: id,
    list: [
      { id: 'S1', record: survivorRecord },
      { id: 'S2', record: { ...survivorRecord, line: 9 } },
    ],
    existing: [{ path: `${id}.test.ts`, content: '// the locked test of the rule\n' }],
  });
  const helperFile = { path: 'helpers/clips.ts', content: 'export const clips = 1;\n' };

  it('survivors mode: a helper file in the answer is dropped as a problem, the rule file kept', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }, helperFile], contract: [capEntry([id])], skipped: [] },
    });
    const draft = await writeEvidence(input(root, [rule(1)], { survivors: survivors(id) }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(draft.files.map((f) => f.path)).toEqual([`${id}.test.ts`]);
    expect(draft.problems).toEqual([
      { ruleId: id, problem: 'dropped file "helpers/clips.ts": survivors mode writes no helpers (import an existing one)' },
    ]);
    expect(draft.contract.entries).toEqual([capEntry([id])]);
  });

  it('survivors mode: a proposed or plan contract entry is dropped as a problem', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const proposed = { module: 'src/score.ts', export: 'score', signature: '(xs: string[]) => number', rules: [id], origin: 'proposed' as const };
    const plan = { ...proposed, module: 'src/plan.ts', export: 'plan', origin: 'plan' as const };
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id]), proposed, plan], skipped: [] },
    });
    const draft = await writeEvidence(input(root, [rule(1)], { survivors: survivors(id) }), llm);
    expect(draft.files.map((f) => f.path)).toEqual([`${id}.test.ts`]);
    expect(draft.contract.entries).toEqual([capEntry([id])]);
    expect(draft.problems).toEqual([
      { ruleId: id, problem: 'contract entry src/score.ts#score dropped: survivors mode adds no new interfaces (proposed); only "existing" entries are kept' },
      { ruleId: id, problem: 'contract entry src/plan.ts#plan dropped: survivors mode adds no new interfaces (plan); only "existing" entries are kept' },
    ]);
  });

  it('survivors mode: notAboutRule comes back on the draft', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id, { witness: false }) }],
        contract: [capEntry([id])],
        skipped: [],
        notAboutRule: [
          { ruleId: id, survivor: 'S1', reason: 'outside the rule' },
          { ruleId: id, survivor: 'S2', reason: 'first answer' },
        ],
      },
      'evidence-repair:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id) }],
        contract: [capEntry([id])],
        skipped: [],
        notAboutRule: [{ ruleId: id, survivor: 'S2', reason: 'equivalent mutant' }],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)], { survivors: survivors(id) }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(llm.calls[1]!.system).toBe(`${EVIDENCE_SYSTEM}\n\n${EVIDENCE_SURVIVORS_SYSTEM}`);
    expect(draft.notAboutRule).toEqual([
      { ruleId: id, survivor: 'S1', reason: 'outside the rule' },
      { ruleId: id, survivor: 'S2', reason: 'equivalent mutant' },
    ]);
  });

  it('notAboutRule is empty outside survivors mode, even when the model sends it', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': {
        files: [{ path: `${id}.test.ts`, content: goodTest(id) }],
        contract: [capEntry([id])],
        skipped: [],
        notAboutRule: [{ ruleId: id, survivor: 'S1', reason: 'x' }],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)]), llm);
    expect(draft.notAboutRule).toEqual([]);
    expect(llm.calls[0]!.system).toBe(EVIDENCE_SYSTEM);
  });

  it('survivors mode: no file with every survivor in notAboutRule is a finished answer, not a failure', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': {
        files: [],
        contract: [],
        skipped: [],
        notAboutRule: [
          { ruleId: id, survivor: 'S1', reason: 'equivalent mutant' },
          { ruleId: id, survivor: 'S2', reason: 'outside the rule' },
        ],
      },
    });
    const draft = await writeEvidence(input(root, [rule(1)], { survivors: survivors(id) }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo']);
    expect(draft.files).toEqual([]);
    expect(draft.problems).toEqual([]);
    expect(draft.notAboutRule.map((n) => n.survivor)).toEqual(['S1', 'S2']);
  });

  it('survivors mode: no file with a survivor left unaccounted still fails', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const answer = { files: [], contract: [], skipped: [], notAboutRule: [{ ruleId: id, survivor: 'S1', reason: 'equivalent mutant' }] };
    const llm = fakeLlm({ 'evidence:demo': answer, 'evidence-repair:demo': answer });
    const draft = await writeEvidence(input(root, [rule(1)], { survivors: survivors(id) }), llm);
    expect(llm.calls.map((c) => c.label)).toEqual(['evidence:demo', 'evidence-repair:demo']);
    expect(draft.files).toEqual([]);
    expect(draft.problems).toEqual([{ ruleId: id, problem: `no file ${id}.test.ts for ${id}` }]);
  });

  it('survivors mode sends one rule and its survivors; the system text includes the survivors addendum', async () => {
    const root = fixtureCopy();
    const id = idOf(1);
    const llm = fakeLlm({
      'evidence:demo': { files: [{ path: `${id}.test.ts`, content: goodTest(id) }], contract: [capEntry([id])], skipped: [] },
    });
    await writeEvidence(input(root, [rule(1)], { survivors: survivors(id) }), llm);
    const call = llm.calls[0]!;
    expect(call.system).toBe(`${EVIDENCE_SYSTEM}\n\n${EVIDENCE_SURVIVORS_SYSTEM}`);
    expect(call.user).toContain(`Surviving mutants of ${id} (write tests that kill them):`);
    expect(call.user).toContain('S2 src/cap.ts:9 in pickCovers [survived]');
    expect(call.user).toContain('// the locked test of the rule');
    await expect(writeEvidence(input(root, [rule(1), rule(2)], { survivors: survivors(id) }), llm)).rejects.toThrow(
      /survivors mode takes exactly one rule/,
    );
    await expect(writeEvidence(input(root, [rule(2)], { survivors: survivors(id) }), llm)).rejects.toThrow(
      /survivors mode takes exactly one rule/,
    );
  });
});

describe('evidence prompt', () => {
  it('asks for tests through the outermost entry point, not internal helpers', async () => {
    const { EVIDENCE_SYSTEM } = await import('../../src/evidence/prompt.js');
    expect(EVIDENCE_SYSTEM).toMatch(/outermost entry point/);
    expect(EVIDENCE_SYSTEM).toMatch(/not an internal helper/);
    expect(EVIDENCE_SYSTEM).toMatch(/edge cases the rule's wording implies/);
    expect(EVIDENCE_SYSTEM).toMatch(/two consumers of one shared resource/);
  });

  it('asks that an edge-case test really creates its condition and that generators keep collisions', async () => {
    const { EVIDENCE_SYSTEM } = await import('../../src/evidence/prompt.js');
    expect(EVIDENCE_SYSTEM).toMatch(/must actually create the condition its name states/);
    expect(EVIDENCE_SYSTEM).toMatch(/waits for background work/);
    expect(EVIDENCE_SYSTEM).toMatch(/must be able to produce collisions/);
    expect(EVIDENCE_SYSTEM).toMatch(/never narrow a generator/i);
  });
});

describe('evidence prompt: test setup', () => {
  it('says test setup goes in helpers/, never in a proposed or plan module', async () => {
    const { EVIDENCE_SYSTEM } = await import('../../src/evidence/prompt.js');
    expect(EVIDENCE_SYSTEM).toMatch(/Test setup .* goes in helpers\//);
  });
});

describe('isTestSetupPath', () => {
  it('recognises harness and fixture modules named plainly or with a test-support suffix', () => {
    for (const p of [
      'templates/story-ad/src/harness.ts',
      'templates/story-ad/src/sell/fixture.ts',
      'apps/web/src/kit/fixtures.ts',
      'templates/dance/src/batch/sell-test-support.ts',
      'src/db/mocks.ts',
      'src/net/fake.ts',
      'templates/dance/src/testing/trend-harness.ts',
      'packages/core/test-support/index.ts',
      'src/covers/cover.fixture.ts',
    ]) expect(isTestSetupPath(p), p).toBe(true);
  });
  it('leaves product modules alone', () => {
    for (const p of ['src/covers/pick.ts', 'src/fixtures-loader.ts', 'src/harnessing.ts', 'src/fakeout.ts', 'src/support.ts'])
      expect(isTestSetupPath(p), p).toBe(false);
  });
});

describe('evidence prompt: existing harnesses', () => {
  it('tells the writer to use the repository test harnesses before skipping a rule', async () => {
    const { EVIDENCE_SYSTEM } = await import('../../src/evidence/prompt.js');
    expect(EVIDENCE_SYSTEM).toMatch(/repository's own test harnesses/);
    expect(EVIDENCE_SYSTEM).toMatch(/before deciding a rule cannot be reached/);
  });
});

describe('evidence prompt: edge cases assert the rule', () => {
  it('an edge-case test must assert what the rule demands in that case, not only set it up', async () => {
    const { EVIDENCE_SYSTEM } = await import('../../src/evidence/prompt.js');
    expect(EVIDENCE_SYSTEM).toMatch(/assert what the rule demands in that case/);
  });
});

describe('evidence prompt: trial repair', () => {
  it('lists failures and files and carries the four points', async () => {
    const { evidenceTrialRepairUser, EvidenceOutputSchema } = await import('../../src/evidence/prompt.js');
    const ctx = {
      specId: 'demo',
      specDir: 'tests/lemmata/demo',
      rules: [],
      plans: [],
      declarations: new Map<string, string>(),
      helpers: new Map<string, string>(),
      contract: null,
      wiring: [],
    };
    const text = evidenceTrialRepairUser(
      ctx,
      [{ path: 'R-demo-001.test.ts', content: 'it("x [R-demo-001]", () => { SENTINEL_BODY })' }],
      [{ ruleId: 'R-demo-001', failure: 'expected 3 to be 4' }],
    );
    expect(text).toContain('R-demo-001');
    expect(text).toContain('expected 3 to be 4');
    expect(text).toContain('SENTINEL_BODY');
    expect(text).toContain('These tests failed when run against the current code.');
    expect(text).toContain('Never weaken an assertion until it passes.');
    expect(text).toContain(
      'If the failure shows the code really breaks the rule, leave that test unchanged and add it to "codeBreaksRule" with a one-sentence reason quoting the rule.',
    );
    expect(text).toContain(
      'You may fix helpers of this batch; helpers of earlier batches are fixed: add a new helper instead.',
    );
    expect(text).toMatch(/wrong setup, a wrong input value, or matching wording the code does not use/);
    expect(text.indexOf('These tests failed')).toBeLessThan(text.indexOf('wrong setup'));
    expect(text.indexOf('wrong setup')).toBeLessThan(text.indexOf('Never weaken'));
    expect(text.indexOf('Never weaken')).toBeLessThan(text.indexOf('You may fix helpers'));
    const base = { files: [], contract: [], skipped: [] };
    expect(EvidenceOutputSchema.safeParse(base).success).toBe(true);
    expect(EvidenceOutputSchema.safeParse({ ...base, codeBreaksRule: [{ ruleId: 'R-1', reason: 'r' }] }).success).toBe(true);
  });
});

describe('mutants file names', () => {
  it('isEvidenceFilePath accepts <id>.mutants[-N].test.ts only', () => {
    expect(isEvidenceFilePath('R-a-001.mutants.test.ts')).toBe(true);
    expect(isEvidenceFilePath('R-a-001.mutants-2.test.ts')).toBe(true);
    expect(isEvidenceFilePath('R-a-001.mutants-12.test.ts')).toBe(true);
    expect(isEvidenceFilePath('R-a-001.mutants-1.test.ts')).toBe(false);
    expect(isEvidenceFilePath('R-a-001.mutants-x.test.ts')).toBe(false);
    expect(isEvidenceFilePath('R-a-001.other.test.ts')).toBe(false);
  });
  it('mutantsFileName and nextMutantsFileName', () => {
    expect(mutantsFileName('R-a-001', 1)).toBe('R-a-001.mutants.test.ts');
    expect(mutantsFileName('R-a-001', 3)).toBe('R-a-001.mutants-3.test.ts');
    expect(nextMutantsFileName('R-a-001', new Set())).toBe('R-a-001.mutants.test.ts');
    expect(nextMutantsFileName('R-a-001', new Set(['R-a-001.mutants.test.ts']))).toBe('R-a-001.mutants-2.test.ts');
  });
});
