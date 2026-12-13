import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LanguageAdapter, Mutant, RunResult } from '../../src/adapters/types.js';
import type { Config } from '../../src/config.js';
import type { RuleStatus } from '../../src/grade/grade.js';
import type { Rule } from '../../src/rules/schema.js';
import { directTargets } from '../../src/evidence/imports.js';
import { mutationCacheFile, openMutationCache, ruleCacheKey } from '../../src/evidence/mutationCache.js';
import { currentSurvivors } from '../../src/evidence/survivorList.js';
import { mutationPhase } from '../../src/verify/phases.js';

const ID = 'R-demo-001';
const STALE = `no current survivor list for ${ID}: run lemmata verify --cache first (code, tests or config changed since, or it was never scored)`;
const config: Config = {
  evidenceDir: 'tests/lemmata',
  suites: {},
  protected: [],
  blockOn: ['money'],
  costCeilingUsd: 5,
  maxPropertySkipRatio: 0.5,
  mutationThreshold: 0.8,
  verify: { vitestConfig: null, tsconfig: null, prepare: null, witness: 'file', buildOutputs: [], mutationTimeoutMinutes: 15, mutationMinMutants: 10, mutationTotalMinutes: null, mutationConcurrency: null, mutationIgnore: [] },
} as Config;

/**
 * A repo with the rule's main test (imports src/a), its mutants file (tests tagged through a describe, imports src/b),
 * a helper that names the rule only in a comment, and another rule's test that names it only in a comment
 * (imports src/c): verify counts the first two files only, so their targets are src/a.ts and src/b.ts.
 */
function repo(): string {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'survivor-list-'));
  const put = (f: string, text: string) => {
    mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
    writeFileSync(path.join(tmp, f), text);
  };
  put('src/a.ts', 'export const a = (n: number): number => n + 1;\n');
  put('src/b.ts', 'export const b = (n: number): number => n * 2;\n');
  put('src/c.ts', 'export const c = 3;\n');
  put('tests/lemmata/demo/helper.ts', `// shared by [${ID}]\nexport const one = 1;\n`);
  put(
    'tests/lemmata/demo/R-demo-001.test.ts',
    `import { it, expect } from 'vitest';\nimport { a } from '../../../src/a';\nimport { one } from './helper';\nit('x [${ID}]', () => { expect(a(one)).toBe(2); });\n`,
  );
  put(
    'tests/lemmata/demo/R-demo-001.mutants.test.ts',
    `import { describe, it, expect } from 'vitest';\nimport { b } from '../../../src/b';\ndescribe('more [${ID}]', () => {\n  it('y', () => { expect(b(2)).toBe(4); });\n});\n`,
  );
  put(
    'tests/lemmata/demo/R-demo-002.test.ts',
    `import { it, expect } from 'vitest';\nimport { c } from '../../../src/c';\n// unlike [${ID}], this one is about c\nit('z [R-demo-002]', () => { expect(c).toBe(3); });\n`,
  );
  return tmp;
}

/** The outcomes vitest reports for that repo: file repo-relative posix, name the full name with its describe. */
const run: RunResult = {
  outcomes: [
    { file: 'tests/lemmata/demo/R-demo-001.mutants.test.ts', name: `more [${ID}] y`, status: 'pass', ruleIds: [ID] },
    { file: 'tests/lemmata/demo/R-demo-001.test.ts', name: `x [${ID}]`, status: 'pass', ruleIds: [ID] },
    { file: 'tests/lemmata/demo/R-demo-002.test.ts', name: 'z [R-demo-002]', status: 'pass', ruleIds: ['R-demo-002'] },
  ],
  witnessed: new Map(),
  runErrors: [],
  loadFailures: [],
  properties: new Map(),
};
const status = (id: string) =>
  ({ rule: { id, target_level: 'L3', criticality: 'money' } as Rule, achieved: 'L2', color: 'red', reasons: [], tests: [], property: null, mutation: null }) as RuleStatus;
const mutants: Mutant[] = [
  { file: 'src/a.ts', line: 1, column: 41, endLine: 1, endColumn: 46, mutator: 'ArithmeticOperator', replacement: 'n - 1', status: 'Survived', coveredBy: [`x [${ID}]`], killedBy: [] },
  { file: 'src/b.ts', line: 1, column: 41, endLine: 1, endColumn: 46, mutator: 'ArithmeticOperator', replacement: 'n / 2', status: 'Killed', coveredBy: [`more [${ID}] y`], killedBy: [`more [${ID}] y`] },
];
const adapter: LanguageAdapter = { name: 'fake', runTests: async () => run, typecheck: async () => [], runMutation: async () => mutants };

/** What `verify --cache` does for the rule: score it through mutationPhase and save the cache. */
async function verifyStores(root: string): Promise<void> {
  const cache = openMutationCache(root);
  await mutationPhase(root, adapter, run, [status(ID)], config, cache);
  await cache.save();
}

describe('currentSurvivors', () => {
  // Keep the cache files these tests write out of the user's real cache dir.
  const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  beforeAll(() => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'survivor-list-cache-'));
    process.env.LOCALAPPDATA = base;
    process.env.XDG_CACHE_HOME = base;
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('finds the list verify stored under the same key', async () => {
    const root = repo();
    await verifyStores(root);
    const stored = (JSON.parse(readFileSync(mutationCacheFile(root), 'utf8')) as { entries: Record<string, { key: string; survivors: unknown[] }> }).entries[ID]!;
    // The key by hand: the files with a test tagged [id] (the comment-only file is not one), their direct targets.
    const files = ['tests/lemmata/demo/R-demo-001.mutants.test.ts', 'tests/lemmata/demo/R-demo-001.test.ts'];
    const targets = new Set([...directTargets(root, files, config.evidenceDir, null).values()].flatMap((s) => [...s]));
    expect([...targets].sort()).toEqual(['src/a.ts', 'src/b.ts']);
    expect(stored.key).toBe(ruleCacheKey(root, files, config, targets));
    const got = await currentSurvivors(root, config, ID);
    expect(got).toEqual({ ok: true, score: { covered: 2, killed: 1 }, survivors: stored.survivors, counts: expect.any(Object), targets });
    expect(got.ok && got.survivors.map((s) => [s.file, s.line, s.original, s.replacement, s.why])).toEqual([['src/a.ts', 1, 'n + 1', 'n - 1', 'survived']]);
  });

  it('a scoped rule: finds the list of a run narrowed to its scope (stored under the scoped key)', async () => {
    const root = repo();
    const scope = ['src/a.ts#a'];
    const cache = openMutationCache(root);
    await mutationPhase(root, adapter, run, [status(ID)], config, cache, { scopes: new Map([[ID, scope]]) });
    await cache.save();
    // Without the scope the lookup uses the whole-target key, which a narrowed run never wrote.
    expect(await currentSurvivors(root, config, ID)).toEqual({ ok: false, reason: STALE });
    const got = await currentSurvivors(root, config, ID, scope);
    expect(got.ok).toBe(true);
    expect(got.ok && got.survivors.map((s) => [s.file, s.replacement])).toEqual([['src/a.ts', 'n - 1']]);
  });

  it('a scoped rule still finds a whole-target list scored before the scope (its counts hold the scope)', async () => {
    const root = repo();
    await verifyStores(root);
    expect((await currentSurvivors(root, config, ID, ['src/a.ts#a'])).ok).toBe(true);
  });

  it('a changed target file makes the list stale', async () => {
    const root = repo();
    await verifyStores(root);
    expect((await currentSurvivors(root, config, ID)).ok).toBe(true);
    writeFileSync(path.join(root, 'src/a.ts'), 'export const a = (n: number): number => 1 + n;\n');
    expect(await currentSurvivors(root, config, ID)).toEqual({ ok: false, reason: STALE });
  });

  it('a changed mutants file makes the list stale (it is one of the rule test files)', async () => {
    const root = repo();
    await verifyStores(root);
    expect((await currentSurvivors(root, config, ID)).ok).toBe(true);
    const f = path.join(root, 'tests/lemmata/demo/R-demo-001.mutants.test.ts');
    writeFileSync(f, readFileSync(f, 'utf8') + '// edited\n');
    expect(await currentSurvivors(root, config, ID)).toEqual({ ok: false, reason: STALE });
  });

  it('no entry, or an entry without survivors', async () => {
    const root = repo();
    expect(await currentSurvivors(root, config, ID)).toEqual({ ok: false, reason: STALE });
    await verifyStores(root);
    const file = mutationCacheFile(root);
    const data = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, { survivors?: unknown }> };
    delete data.entries[ID]!.survivors;
    writeFileSync(file, JSON.stringify(data));
    expect(await currentSurvivors(root, config, ID)).toEqual({ ok: false, reason: STALE });
  });

  it('a cached timeout is not a survivor list', async () => {
    const root = repo();
    await verifyStores(root);
    const file = mutationCacheFile(root);
    const data = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, Record<string, unknown>> };
    data.entries[ID] = { key: data.entries[ID]!.key, covered: 0, killed: 0, unavailable: 'timeout', strikes: 2 };
    writeFileSync(file, JSON.stringify(data));
    expect(await currentSurvivors(root, config, ID)).toEqual({ ok: false, reason: STALE });
  });
});
