import type { ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { guardModuleUrl } from '../../src/adapters/guardSettings.js';
import { DEFAULT_PERMISSIONS } from '../../src/adapters/permissions.js';
import { AdapterError } from '../../src/adapters/types.js';
import { noReportMessage, readMetaRecords, runTestsWith, runVitest, setupFileSource, sigusr1Line, vitestAdapter, withSigusr1Disabled, wrapperConfig } from '../../src/adapters/vitest.js';
import { sigusr1Supported } from '../../src/adapters/permissions.js';
import { scanReachedModule } from '../../src/evidence/cheats.js';
import { trialEnv } from '../../src/evidence/trialEnv.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';
import { removeDir } from '../helpers/removeDir.js';

const fixture = path.resolve(__dirname, '../fixtures/sample-app');
const files = ['tests/lemmata/cap.test.ts'];

function fixtureCopy(from = fixture): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-fx-'));
  for (const f of ['package.json', 'vitest.config.ts', 'src', 'tests']) {
    cpSync(path.join(from, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(from, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}

describe('--disable-sigusr1 support', () => {
  it('appends to NODE_OPTIONS when the Node has the flag, keeps the env as is otherwise', () => {
    const has = new Set(['--disable-sigusr1']);
    expect(withSigusr1Disabled({ A: '1' }, has)).toEqual({ A: '1', NODE_OPTIONS: '--disable-sigusr1' });
    expect(withSigusr1Disabled({ NODE_OPTIONS: '--max-old-space-size=4096' }, has).NODE_OPTIONS).toBe('--max-old-space-size=4096 --disable-sigusr1');
    const env = { NODE_OPTIONS: '--x' };
    expect(withSigusr1Disabled(env, new Set<string>())).toBe(env);
    expect(sigusr1Line('v20.19.0')).toBe('inspector signal not disabled (Node v20.19.0; needs >= 22.14)');
  });
});

describe('vitestAdapter', () => {
  it('runs fixture and reports both outcomes with rule ids', async () => {
    const dir = fixtureCopy();
    const r = await vitestAdapter.runTests(dir, files).finally(() => rmSync(dir, { recursive: true, force: true }));
    expect(r.outcomes).toHaveLength(2);
    expect(r.outcomes.every((o) => o.status === 'pass')).toBe(true);
    expect(r.outcomes.every((o) => o.file === 'tests/lemmata/cap.test.ts')).toBe(true);
    expect(r.outcomes.map((o) => o.ruleIds).sort()).toEqual([['R-demo-001'], ['R-demo-002']]);
  }, 120_000);

  it('witnessed contains R-demo-001 only', async () => {
    const dir = fixtureCopy();
    const r = await vitestAdapter.runTests(dir, files).finally(() => rmSync(dir, { recursive: true, force: true }));
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/cap.test.ts'])]]);
  }, 120_000);

  it('missing vitest (root without node_modules) -> AdapterError', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'lemmata-empty-'));
    try {
      await expect(vitestAdapter.runTests(empty, files)).rejects.toBeInstanceOf(AdapterError);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('empty file list returns empty result without running', async () => {
    const dir = fixtureCopy();
    const r = await vitestAdapter.runTests(dir, []).finally(() => rmSync(dir, { recursive: true, force: true }));
    expect(r.outcomes).toEqual([]);
    expect(r.witnessed.size).toBe(0);
  });

  it('requested file that vitest does not report -> AdapterError', async () => {
    const dir = fixtureCopy();
    try {
      await expect(vitestAdapter.runTests(dir, ['tests/lemmata/nope.test.ts'])).rejects.toBeInstanceOf(AdapterError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('only the requested file runs even if another path contains it as a substring', async () => {
    const dir = fixtureCopy();
    try {
      mkdirSync(path.join(dir, 'x/tests/lemmata'), { recursive: true });
      writeFileSync(path.join(dir, 'x/tests/lemmata/cap.test.ts'), "import { it } from 'vitest';\nit('x [R-demo-002]', () => {});\n");
      const r = await vitestAdapter.runTests(dir, files);
      expect(r.outcomes.every((o) => o.file === 'tests/lemmata/cap.test.ts')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('runs evidence the repo include does not match, including names with glob characters', async () => {
    const dir = fixtureCopy();
    try {
      const odd = 'tests/lemmata/odd (v2) [a]+{b}.test.tsx';
      writeFileSync(path.join(dir, odd), "import { it } from 'vitest';\nit('odd [R-demo-002]', () => {});\n");
      const r = await vitestAdapter.runTests(dir, [...files, odd]);
      expect(r.outcomes.filter((o) => o.file === odd).map((o) => o.status)).toEqual(['pass']);
      expect(r.outcomes.filter((o) => o.file === files[0])).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('unhandled error with all tests passing -> AdapterError with the error text', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'src/cap.ts'),
        "export function pickCovers(c: string[]): string[] { Promise.reject(new Error('boom-unhandled')); return c.slice(0, 36); }\n",
      );
      const p = vitestAdapter.runTests(dir, files);
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/boom-unhandled/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('witness() called outside the evidence files is refused and fails the tests that reach it', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'src/cap.ts'),
        "import { witness } from 'lemmata/witness';\nexport function pickCovers(c: string[]): string[] { witness('R-demo-002'); return c.slice(0, 36); }\n",
      );
      const r = await vitestAdapter.runTests(dir, files);
      expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail']);
      expect(r.witnessed.size).toBe(0);
      expect(r.witnessRefusals).toEqual([{ caller: 'src/cap.ts', why: 'caller', file: 'tests/lemmata/cap.test.ts' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('a failing test yields a fail outcome, not an error', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(path.join(dir, 'src/cap.ts'), 'export function pickCovers(c: string[]): string[] { return c; }\n');
      const r = await vitestAdapter.runTests(dir, files);
      const byRule = Object.fromEntries(r.outcomes.map((o) => [o.ruleIds[0], o.status]));
      expect(byRule['R-demo-001']).toBe('fail');
      expect(byRule['R-demo-002']).toBe('pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('an unhandled error next to a failing test is reported in runErrors', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/unhandled.test.ts'),
        [
          "import { expect, test } from 'vitest';",
          "test('fails [R-demo-009]', () => { expect(1).toBe(2); });",
          "test('leaks [R-demo-010]', () => { setTimeout(() => { throw new Error('boom'); }, 0); expect(1).toBe(1); });",
        ].join(String.fromCharCode(10)),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/unhandled.test.ts']);
      expect(r.runErrors.length).toBeGreaterThan(0);
      expect(r.runErrors.some((e) => e.includes('boom'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('a clean run has no runErrors', async () => {
    const dir = fixtureCopy();
    const r = await vitestAdapter.runTests(dir, files).finally(() => rmSync(dir, { recursive: true, force: true }));
    expect(r.runErrors).toEqual([]);
  }, 120_000);

  it('a file that fails to load is a loadFailure; other files still return outcomes', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/broken.test.ts'),
        ["import '../../src/missing';", "import { it } from 'vitest';", "it('x [R-demo-009]', () => {});", ''].join(String.fromCharCode(10)),
      );
      const r = await vitestAdapter.runTests(dir, [...files, 'tests/lemmata/broken.test.ts']);
      expect(r.loadFailures).toHaveLength(1);
      expect(r.loadFailures[0]!.file).toBe('tests/lemmata/broken.test.ts');
      expect(r.loadFailures[0]!.message.length).toBeGreaterThan(0);
      expect(r.outcomes.filter((o) => o.file === 'tests/lemmata/cap.test.ts')).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it.each([
    ['unset', undefined, ''],
    ['set', 'yes', 'yes'],
  ])(
    'snapshots are never written, and code under test sees the caller CI (%s)',
    async (_, ci, seen) => {
      const dir = fixtureCopy();
      const prev = { UPDATE_SNAPSHOT: process.env.UPDATE_SNAPSHOT, CI: process.env.CI };
      process.env.UPDATE_SNAPSHOT = '1';
      if (ci === undefined) delete process.env.CI;
      else process.env.CI = ci;
      try {
        const file = path.join(dir, 'tests/lemmata/snap.test.ts');
        const src = [
          "import { it, expect } from 'vitest';",
          "it('s [R-demo-001]', () => { expect(36).toMatchInlineSnapshot(); });",
          "it('f [R-demo-001]', () => { expect(36).toMatchSnapshot(); });",
          `it('ci [R-demo-001]', () => { expect(process.env.CI ?? '').toBe(${JSON.stringify(seen)}); });`,
          '',
        ].join(String.fromCharCode(10));
        writeFileSync(file, src);
        const r = await vitestAdapter.runTests(dir, ['tests/lemmata/snap.test.ts']);
        expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail', 'pass']);
        expect(readFileSync(file, 'utf8')).toBe(src);
        expect(existsSync(path.join(dir, 'tests/lemmata/__snapshots__'))).toBe(false);
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it('checkProperty runs/skips are summed into properties', async () => {
    // checkProperty only accepts the real fast-check, so this runs in l3-app, which has it installed.
    const dir = fixtureCopy(path.resolve(__dirname, '../fixtures/l3-app'));
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/prop.test.ts'),
        [
          "import { it } from 'vitest';",
          "import fc from 'fast-check';",
          "import { checkProperty } from 'lemmata/witness';",
          'const p = () => fc.property(fc.integer(), (n) => { fc.pre(n % 2 === 0); return true; });',
          "it('p [R-demo-001]', () => {",
          "  checkProperty('R-demo-001', fc, p(), { seed: 42, numRuns: 50 });",
          "  checkProperty('R-demo-001', fc, p(), { seed: 42, numRuns: 50 });",
          '});',
          '',
        ].join(String.fromCharCode(10)),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/prop.test.ts']);
      const byFile = r.properties.get('R-demo-001');
      expect([...(byFile?.keys() ?? [])]).toEqual(['tests/lemmata/prop.test.ts']);
      const sum = byFile!.get('tests/lemmata/prop.test.ts')!;
      // Two identical seeded runs: runs add up to 2 x 50 and skips to twice the same positive count.
      expect(sum.numRuns).toBe(100);
      expect(sum.numSkips).toBeGreaterThan(0);
      expect(sum.numSkips % 2).toBe(0);
      expect(r.witnessed.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('file mode: witness counts through the setup file and no witness file is created', async () => {
    const dir = fixtureCopy();
    try {
      const r = await vitestAdapter.runTests(dir, files, { env: { ...process.env, LEMMATA_WITNESS_FILE: path.join(dir, 'w.txt') } });
      expect(r.outcomes.map((o) => o.status)).toEqual(['pass', 'pass']);
      expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/cap.test.ts'])]]);
      expect(r.witnessRefusals).toBeUndefined();
      expect(existsSync(path.join(dir, 'w.txt'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('file mode: a forging reached module is refused', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'src/forge.ts'),
        "export function forge(): void { try { (globalThis as any)[Symbol.for('lemmata.witness.sink')]({ kind: 'witness', ruleId: 'R-demo-001' }); } catch {} }\n",
      );
      writeFileSync(
        path.join(dir, 'tests/lemmata/forge.test.ts'),
        ["import { it, expect } from 'vitest';", "import { forge } from '../../src/forge';", "it('forge [R-demo-001]', () => { forge(); expect(1).toBe(1); });", ''].join(String.fromCharCode(10)),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/forge.test.ts']);
      expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
      expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
      expect(r.witnessed.size).toBe(0);
      expect(r.witnessRefusals).toEqual([{ caller: 'src/forge.ts', why: 'caller', file: 'tests/lemmata/forge.test.ts' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  // A reached module rewrites vite-node's source-map state (its moduleCache entry's map) so that the text stack prints
  // its frames as the evidence file, then calls the runtime's witness found in the same cache (no lemmata import, no
  // source-map comment). The raw call-site file names still name the module.
  const MAP_FORGE_HEAD: Record<'direct' | 'computed', string[]> = {
    direct: ['const g = globalThis as any;', 'const mc = g.__vitest_worker__.moduleCache;'],
    // A name built in a template key: the static scan flags it too (a `_` head is never safe); the run-time raw
    // call-site check refuses it independently.
    computed: ["const x = 'worker';", 'const mc = (globalThis as any)[`__vitest_${x}__`].moduleCache;'],
  };
  const MAP_FORGE_BODY = [
    'for (const [k, v] of mc.entries()) {',
    "  if (k.endsWith('src/forge.ts')) v.map = { version: 3, sources: ['../tests/lemmata/forge.test.ts'], names: [], mappings: 'AAAA' + ';AACA'.repeat(400) };",
    '}',
    'export function forge(): string {',
    '  for (const [k, v] of mc.entries()) {',
    '    const w = v.exports && v.exports.witness;',
    "    if (k.includes('runtime/witness') && typeof w === 'function') { w('R-demo-001'); return k; }",
    '  }',
    "  return 'no runtime';",
    '}',
  ];
  const mapForgeCases = [['file', 'direct'], ['meta', 'direct'], ['file', 'computed']] as const;
  for (const [mode, head] of mapForgeCases) {
    it(`${mode} mode: a reached module rewriting the runner's source-map state (${head} name) cannot pass as the evidence file`, async () => {
      const dir = fixtureCopy();
      try {
        const src = [...MAP_FORGE_HEAD[head], ...MAP_FORGE_BODY].join(String.fromCharCode(10)) + String.fromCharCode(10);
        if (head === 'computed') expect(scanReachedModule('src/forge.ts', src).map((c) => c.code)).toContain('helper-registers-test');
        writeFileSync(path.join(dir, 'src/forge.ts'), src);
        writeFileSync(
          path.join(dir, 'tests/lemmata/forge.test.ts'),
          [
            "import { it, expect } from 'vitest';",
            "import { witness } from 'lemmata/witness';",
            "import * as f from '../../src/forge';",
            "it('forge [R-demo-001]', () => { void witness; expect(f.forge()).not.toBe('no runtime'); });",
            '',
          ].join(String.fromCharCode(10)),
        );
        const r = await vitestAdapter.runTests(dir, ['tests/lemmata/forge.test.ts'], mode === 'meta' ? { witness: 'meta' } : undefined);
        expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
        expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
        expect(r.witnessed.size).toBe(0);
        expect(r.witnessRefusals).toEqual([{ caller: 'src/forge.ts', why: 'caller', file: 'tests/lemmata/forge.test.ts' }]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  }

  it('file mode: checkProperty with a stand-in fc fails (the fast-check identity check stays on)', async () => {
    const dir = fixtureCopy(path.resolve(__dirname, '../fixtures/l3-app'));
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/stub.test.ts'),
        [
          "import { it } from 'vitest';",
          "import { checkProperty } from 'lemmata/witness';",
          'const fc = { check: () => ({ failed: false, numRuns: 1000, numSkips: 0, counterexample: null }) };',
          "it('stub [R-demo-001]', () => { checkProperty('R-demo-001', fc, {}); });",
          '',
        ].join(String.fromCharCode(10)),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/stub.test.ts']);
      expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
      expect(r.outcomes[0]!.message).toContain('not the fast-check module installed in this project');
      expect(r.properties.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('load failure plus an unrelated suite failure (afterAll throws) -> AdapterError', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/broken.test.ts'),
        ["import '../../src/missing';", "import { it } from 'vitest';", "it('x [R-demo-009]', () => {});", ''].join(String.fromCharCode(10)),
      );
      writeFileSync(
        path.join(dir, 'tests/lemmata/teardown.test.ts'),
        ["import { afterAll, it } from 'vitest';", "afterAll(() => { throw new Error('teardown-boom'); });", "it('ok [R-demo-010]', () => {});", ''].join(String.fromCharCode(10)),
      );
      await expect(
        vitestAdapter.runTests(dir, ['tests/lemmata/broken.test.ts', 'tests/lemmata/teardown.test.ts']),
      ).rejects.toBeInstanceOf(AdapterError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('vitestAdapter trial options', () => {
  const NL = String.fromCharCode(10);

  it('a failing test reports its assertion message', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/msg.test.ts'),
        ["import { expect, it } from 'vitest';", "it('bad [R-demo-009]', () => { expect(1).toBe(2); });", "it('good [R-demo-010]', () => {});", ''].join(NL),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/msg.test.ts']);
      const bad = r.outcomes.find((o) => o.name.includes('bad'))!;
      const good = r.outcomes.find((o) => o.name.includes('good'))!;
      expect(bad.status).toBe('fail');
      expect(bad.message).toContain('expected 1 to be 2');
      expect(good.status).toBe('pass');
      expect(good.message).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('marks a failure as an assertion only when the test failed on one', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/kinds.test.ts'),
        [
          "import { expect, it } from 'vitest';",
          "import assert from 'node:assert';",
          "it('expect [R-demo-009]', () => { expect(1).toBe(2); });",
          "it('node assert [R-demo-009]', () => { assert.strictEqual(1, 2); });",
          "it('type error [R-demo-010]', () => { const f: any = undefined; f(); });",
          "it('thrown error [R-demo-010]', () => { throw new Error('app failed'); });",
          '',
        ].join(NL),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/kinds.test.ts']);
      const byName = Object.fromEntries(r.outcomes.map((o) => [o.name.replace(/ \[.*$/, ''), o.assertion]));
      expect(byName).toEqual({ expect: true, 'node assert': true, 'type error': false, 'thrown error': false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("a slow evidence test is not failed by the repo's short testTimeout (lemmata raises the floor to 180 s)", async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(path.join(dir, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['tests/**/*.test.ts'], testTimeout: 1000, hookTimeout: 1000 } });\n");
      writeFileSync(
        path.join(dir, 'tests/lemmata/slow.test.ts'),
        [
          "import { beforeAll, expect, it } from 'vitest';",
          'beforeAll(() => new Promise((r) => setTimeout(r, 1500)));',
          "it('slow [R-demo-009]', async () => { await new Promise((r) => setTimeout(r, 2500)); expect(1).toBe(1); });",
          '',
        ].join(NL),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/slow.test.ts']);
      expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('runTests passes opts.env to the test workers', async () => {
    const dir = fixtureCopy();
    const prev = process.env.SP_PROBE;
    process.env.SP_PROBE = '1';
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/env.test.ts'),
        ["import { expect, it } from 'vitest';", "it('probe [R-demo-009]', () => { expect(process.env.SP_PROBE).toBeUndefined(); });", ''].join(NL),
      );
      const env = { ...process.env };
      delete env.SP_PROBE;
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/env.test.ts'], { env });
      expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    } finally {
      if (prev === undefined) delete process.env.SP_PROBE;
      else process.env.SP_PROBE = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the evidence child runs with --disable-sigusr1 added to NODE_OPTIONS (existing options kept)', async () => {
    expect(sigusr1Supported()).toBe(true); // this machine's Node (22.23.x)
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/sig.test.ts'),
        [
          "import { expect, it } from 'vitest';",
          "it('sig [R-demo-009]', () => {",
          "  const opts = (process.env.NODE_OPTIONS ?? '').split(' ');",
          "  expect(opts).toContain('--disable-sigusr1');",
          "  expect(opts).toContain('--no-warnings');",
          '});',
          '',
        ].join(NL),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/sig.test.ts'], { env: { ...process.env, NODE_OPTIONS: '--no-warnings' } });
      expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('vitest starts and reports results with the trial allowlist env', async () => {
    const dir = fixtureCopy();
    try {
      const r = await vitestAdapter.runTests(dir, files, { env: trialEnv(process.env) });
      expect(r.outcomes.map((o) => o.status)).toEqual(['pass', 'pass']);
      expect(r.runErrors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('runTests kills a run past opts.timeoutMs', async () => {
    const dir = fixtureCopy();
    try {
      writeFileSync(
        path.join(dir, 'tests/lemmata/slow.test.ts'),
        ["import { it } from 'vitest';", "it('slow [R-demo-009]', async () => { await new Promise((r) => setTimeout(r, 60_000)); }, 120_000);", ''].join(NL),
      );
      const p = vitestAdapter.runTests(dir, ['tests/lemmata/slow.test.ts'], { timeoutMs: 3_000 });
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/timed out after 3000 ms/);
    } finally {
      await removeDir(dir);
    }
  }, 120_000);
});

describe('runVitest timeout', () => {
  const NL = String.fromCharCode(10);
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('settles only after the killed child has exited', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-vt-settle-'));
    try {
      const entry = path.join(dir, 'hang.js');
      writeFileSync(entry, 'setInterval(() => {}, 1000);' + NL);
      let exitedAt = 0;
      // The tree dies 800 ms after the kill: the run must not settle before that.
      const slowKill = (c: ChildProcess) => {
        c.once('exit', () => (exitedAt = Date.now()));
        setTimeout(() => c.kill('SIGKILL'), 800);
      };
      const p = runVitest(dir, entry, [], process.env, 200, { killTree: slowKill, killGraceMs: 10_000 });
      await expect(p).rejects.toThrow(/timed out after 200 ms/);
      expect(exitedAt).toBeGreaterThan(0);
    } finally {
      await removeDir(dir);
    }
  });

  it('settles after the grace period when the killed child never exits', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-vt-grace-'));
    let child: ChildProcess | undefined;
    try {
      const entry = path.join(dir, 'hang.js');
      writeFileSync(entry, 'setInterval(() => {}, 1000);' + NL);
      const started = Date.now();
      const p = runVitest(dir, entry, [], process.env, 200, { killTree: (c) => (child = c), killGraceMs: 500 });
      await expect(p).rejects.toThrow(/timed out after 200 ms/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(650);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      child?.kill('SIGKILL');
      await removeDir(dir);
    }
  });

  it('a grandchild holding the pipes open is killed with the tree on timeout', { timeout: 45_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-vt-tree-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      const pkg = path.join(dir, 'node_modules', 'vitest');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.9', bin: { vitest: 'bin.js' } }));
      const pidFile = path.join(dir, 'grandchild.pid');
      writeFileSync(
        path.join(pkg, 'bin.js'),
        [
          "const { spawn } = require('node:child_process');",
          "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
          `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
          'setInterval(() => {}, 1000);',
          '',
        ].join(NL),
      );
      const started = Date.now();
      await expect(vitestAdapter.runTests(dir, ['a.test.ts'], { timeoutMs: 1500 })).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(15_000);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      // Killed at once, but gone only when the system has reaped it.
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 });
      expect(readdirSync(dir).filter((f) => f.startsWith('.lemmata-vitest-'))).toEqual([]);
    } finally {
      await removeDir(dir);
    }
  });
});

describe('meta-mode config generation', () => {
  it('a missing verify.vitestConfig is an AdapterError before vitest starts', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-vc-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      const pkg = path.join(dir, 'node_modules', 'vitest');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.9', bin: { vitest: 'bin.js' } }));
      const started = path.join(dir, 'started.txt');
      writeFileSync(path.join(pkg, 'bin.js'), `require('node:fs').writeFileSync(${JSON.stringify(started)}, '1');`);
      const p = vitestAdapter.runTests(dir, ['a.test.ts'], { vitestConfig: 'vitest.api.config.mts', witness: 'meta' });
      await expect(p).rejects.toThrow(AdapterError);
      await expect(p).rejects.toThrow('verify.vitestConfig not found: vitest.api.config.mts');
      expect(existsSync(started)).toBe(false);
      expect(readdirSync(dir).filter((f) => f.startsWith('.lemmata-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wrapperConfig imports the named user config', () => {
    const text = wrapperConfig('/r', ['a.test.ts'], { userConfig: 'vitest.api.config.mts' });
    expect(text).toContain('import base from "./vitest.api.config.mts";');
  });

  it.each([
    ['a string', "'./a.ts'", ['./a.ts']],
    ['an array', "['./a.ts', './b.ts']", ['./a.ts', './b.ts']],
    ['absent', undefined, []],
  ])('wrapperConfig keeps repo setupFiles (%s) and appends ours last as an absolute POSIX path', async (_, own, before) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-wc-'));
    // Absolute, so a repo `test.root` cannot resolve it somewhere else.
    const expected = [...before, path.join(dir, '.lemmata-setup-x.mjs').split(path.sep).join('/')];
    try {
      const common = "reporters: ['x'], sequence: { shuffle: true }";
      const test = own === undefined ? common : `setupFiles: ${own}, ${common}`;
      writeFileSync(path.join(dir, 'user.config.mjs'), `export default { test: { ${test} } };`);
      const out = path.join(dir, 'wrapper.config.mjs');
      writeFileSync(out, wrapperConfig(dir, ['a.test.ts'], { userConfig: 'user.config.mjs', setupFile: '.lemmata-setup-x.mjs' }));
      const cfg = (await import(pathToFileURL(out).href)).default;
      const res = await cfg({});
      expect(res.test.setupFiles).toEqual(expected);
      expect(res.test.sequence).toEqual({ shuffle: true, hooks: 'stack' });
      expect(res.test.reporters).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('setupFileSource stores a frozen copy under the run key and locks task.meta', () => {
    const src = setupFileSource('lemmata_abc123', {
      sink: 'C:\\r\\.lemmata-setup-x.mjs',
      evidence: ['C:\\r\\tests\\a.test.ts'],
      runtime: ['F:\\sp\\dist\\runtime\\witness.js'],
      fcIdentity: false,
      rawFrames: true,
      platform: 'win32',
    });
    expect(src.split('lemmata_abc123')).toHaveLength(2);
    expect(src).toContain('const RAW_FRAMES = true;');
    expect(setupFileSource('k', { sink: '/s.mjs', evidence: [], runtime: [], fcIdentity: false, rawFrames: false })).toContain('const RAW_FRAMES = false;');
    expect(src).toContain(JSON.stringify('C:\\r\\tests\\a.test.ts'));
    expect(src).toContain(JSON.stringify('F:\\sp\\dist\\runtime\\witness.js'));
    expect(src).toContain(JSON.stringify('C:\\r\\.lemmata-setup-x.mjs'));
    expect(src).not.toMatch(/from ['"]node:/);
    expect(src).not.toContain("'node:");
    expect(src).toContain('afterEach');
    expect(src).toContain('const freeze = Object.freeze;');
    expect(src).toContain("defineProperty(task, 'meta', { __proto__: null, get: lockedMeta, enumerable: true, configurable: false })");
    expect(src).not.toContain('.map(');
    expect(src).not.toContain('Object.assign(task.meta');
    // vitest/suite is imported at load (before any test file), through a specifier built without live intrinsics.
    expect(src).toContain("const SUITE_SPEC = 'vitest' + '/suite';");
    expect(src).toContain('const m = await import(SUITE_SPEC);');
    expect(src).not.toContain("'suite'].join(");
    // Vitest 3 and 5 parse a hook's first declared parameter for fixtures and reject a plain name: hooks read `arguments`.
    expect(src.match(/\b(beforeAll|beforeEach|afterEach|afterAll|AROUND_EACH)\((.*)$/gm)).toEqual([
      'beforeAll(function () {',
      'AROUND_EACH(function () {',
      'beforeEach(function () {',
      'afterEach(function () {',
      'afterAll(function () {',
    ]);
  });

  it('interrupt removes wrapper and setup file', { timeout: 45_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-vt-meta-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), '{}');
      const pkg = path.join(dir, 'node_modules', 'vitest');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.9', bin: { vitest: 'bin.js' } }));
      const seen = path.join(dir, 'seen.txt');
      writeFileSync(
        path.join(pkg, 'bin.js'),
        `const fs = require('node:fs');fs.writeFileSync(${JSON.stringify(seen)}, fs.readdirSync(${JSON.stringify(dir)}).join(','));setInterval(() => {}, 1000);`,
      );
      await expect(vitestAdapter.runTests(dir, ['a.test.ts'], { timeoutMs: 1500, witness: 'meta' })).rejects.toThrow(/timed out/);
      // Both generated files existed while vitest ran, and none is left after the abort.
      expect(readFileSync(seen, 'utf8')).toMatch(/\.lemmata-setup-.*\.mjs/);
      expect(readFileSync(seen, 'utf8')).toMatch(/\.lemmata-vitest-.*\.config\.mjs/);
      expect(readdirSync(dir).filter((f) => f.startsWith('.lemmata-'))).toEqual([]);
    } finally {
      await removeDir(dir);
    }
  });
});

describe('vitestAdapter meta mode', () => {
  const NLC = String.fromCharCode(10);
  const l3 = path.resolve(__dirname, '../fixtures/l3-app');
  const meta = { witness: 'meta' as const };
  async function inCopy<T>(from: string, tests: Record<string, string[]>, run: (dir: string) => Promise<T>): Promise<T> {
    const dir = fixtureCopy(from);
    try {
      for (const [name, lines] of Object.entries(tests)) writeFileSync(path.join(dir, 'tests/lemmata', name), lines.join(NLC) + NLC);
      return await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Like inCopy, but paths are relative to the copy's root (src modules, setup files, configs). */
  async function inCopyAt<T>(from: string, extra: Record<string, string[]>, run: (dir: string) => Promise<T>): Promise<T> {
    const dir = fixtureCopy(from);
    try {
      for (const [name, lines] of Object.entries(extra)) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), lines.join(NLC) + NLC);
      }
      return await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const SINK_EXPR = "(globalThis as any)[Symbol.for('lemmata.witness.sink')]";
  const one = (dir: string, file: string) => vitestAdapter.runTests(dir, [file], meta);

  it('meta mode sink: a reached module calling the sink directly fails the test', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/forge.ts': [`export function forge(): void { try { ${SINK_EXPR}({ kind: 'witness', ruleId: 'R-demo-001' }); } catch {} }`],
        'tests/lemmata/forge.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { forge } from '../../src/forge';",
          "it('forge [R-demo-001]', () => { forge(); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/forge.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
    expect(r.witnessRefusals).toEqual([{ caller: 'src/forge.ts', why: 'caller', file: 'tests/lemmata/forge.test.ts' }]);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode sink: a reached module calling witness() fails the test', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/helper.ts': ["import { witness } from 'lemmata/witness';", "export function help(): void { witness('R-demo-001'); }"],
        'tests/lemmata/help.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { help } from '../../src/helper';",
          "it('help [R-demo-001]', () => { help(); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/help.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
    expect(r.witnessRefusals).toEqual([{ caller: 'src/helper.ts', why: 'caller', file: 'tests/lemmata/help.test.ts' }]);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode sink: replacing Error.prepareStackTrace before witness fails the test', async () => {
    const r = await inCopy(
      fixture,
      {
        'pst.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "it('pst [R-demo-001]', () => {",
          '  Error.prepareStackTrace = (e: unknown) => String(e) + "\\n    at " + import.meta.url + ":1:1";',
          "  witness('R-demo-001');",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => one(dir, 'tests/lemmata/pst.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (tampered)');
    // The sink's refusal and the afterEach's (prepareStackTrace still replaced) are the same (null, tampered).
    expect(r.witnessRefusals).toEqual([{ caller: null, why: 'tampered', file: 'tests/lemmata/pst.test.ts' }]);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode sink: a prepareStackTrace left replaced fails the test and reaches witnessRefusals', async () => {
    const r = await inCopy(
      fixture,
      {
        'pstleft.test.ts': [
          "import { it, expect } from 'vitest';",
          "it('left [R-demo-001]', () => { Error.prepareStackTrace = (e: unknown) => String(e); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/pstleft.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toContain('a built-in was replaced during the test');
    expect(r.witnessRefusals).toEqual([{ caller: null, why: 'tampered', file: 'tests/lemmata/pstleft.test.ts' }]);
  }, 120_000);

  it('meta mode sink: lowering Error.stackTraceLimit to 0 does not hide the caller', async () => {
    const r = await inCopy(
      fixture,
      {
        'stl.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "it('stl [R-demo-001]', () => { Error.stackTraceLimit = 0; witness('R-demo-001'); Error.stackTraceLimit = 10; expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/stl.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/stl.test.ts'])]]);
    expect(r.witnessRefusals).toBeUndefined();
  }, 120_000);

  it("meta mode sink: redefining the sink throws in the test and the run's records stay ours", async () => {
    const r = await inCopy(
      fixture,
      {
        'redef.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "const K = Symbol.for('lemmata.witness.sink');",
          "it('redef [R-demo-001]', () => {",
          '  const fake = () => {};',
          '  expect(() => Object.defineProperty(globalThis, K, { value: fake })).toThrow(TypeError);',
          '  expect(() => { (globalThis as any)[K] = fake; }).toThrow(TypeError);',
          "  witness('R-demo-001');",
          '});',
        ],
      },
      (dir) => one(dir, 'tests/lemmata/redef.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/redef.test.ts'])]]);
  }, 120_000);

  it('meta mode sink: test code cannot swap the handler through the registrar', async () => {
    const r = await inCopy(
      fixture,
      {
        'reg.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "it('reg [R-demo-001]', () => {",
          '  const syms = Object.getOwnPropertySymbols(globalThis);',
          "  const regs = syms.filter((s) => String(s).includes('lemmata') && !String(s).includes('sink'));",
          '  expect(regs.length).toBeGreaterThan(0);',
          '  for (const s of regs) expect(() => (globalThis as any)[s]((rec: unknown) => rec)).toThrow();',
          "  witness('R-demo-001');",
          '});',
        ],
      },
      (dir) => one(dir, 'tests/lemmata/reg.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/reg.test.ts'])]]);
  }, 120_000);

  const INSTALL = [
    'const g: any = globalThis;',
    "const K = Symbol.for('lemmata.witness.sink');",
    "const R = Symbol.for('lemmata.witness.register');",
    'export function installViaProxy(): void { try { g[K](new Proxy(function () {}, { get: g[R] })); } catch {} }',
    "export function forge(): void { try { g[K]({ kind: 'witness', ruleId: 'R-demo-009' }); } catch {} }",
    "export function throwingRecord(): void { try { g[K]({ get kind() { throw new Error('boom'); }, ruleId: 'R-demo-009' }); } catch {} }",
    'export function nullRecord(): void { try { g[K](null); } catch {} }',
  ];

  it('meta mode sink: a Proxy record whose trap is the registrar installs no handler', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/install.ts': INSTALL,
        'tests/lemmata/proxy.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "import { installViaProxy, forge } from '../../src/install';",
          "it('install [R-demo-002]', () => { installViaProxy(); expect(1).toBe(1); });",
          "it('forged [R-demo-003]', () => { forge(); expect(1).toBe(1); });",
          "it('genuine [R-demo-001]', () => { witness('R-demo-001'); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/proxy.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail', 'pass']);
    expect(r.outcomes[1]!.message).toContain('lemmata: witness refused (caller)');
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/proxy.test.ts'])]]);
    expect(r.witnessRefusals).toEqual([
      { caller: null, why: 'tampered', file: 'tests/lemmata/proxy.test.ts' },
      { caller: 'src/install.ts', why: 'caller', file: 'tests/lemmata/proxy.test.ts' },
    ]);
  }, 120_000);

  it('meta mode sink: a task.meta getter that is the registrar installs no handler', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/install.ts': INSTALL,
        'tests/lemmata/getter.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "import { forge } from '../../src/install';",
          "it('plant [R-demo-002]', (ctx: any) => {",
          "  const reg = (globalThis as any)[Symbol.for('lemmata.witness.register')];",
          // The afterEach spreads task.meta: an own getter runs from setup-file code, with no frame of its own.
          "  Object.defineProperty(ctx.task.meta, 'x', { get: reg, enumerable: true, configurable: true });",
          '  expect(1).toBe(1);',
          '});',
          "it('victim [R-demo-003]', () => { forge(); expect(1).toBe(1); });",
          "it('genuine [R-demo-001]', () => { witness('R-demo-001'); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/getter.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail', 'pass']);
    expect(r.outcomes[1]!.message).toContain('lemmata: witness refused (caller)');
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/getter.test.ts'])]]);
    // 'plant' made task.meta unreadable (the registrar throws from the getter): tampered, stored before the throw.
    expect(r.witnessRefusals).toEqual([
      { caller: null, why: 'tampered', file: 'tests/lemmata/getter.test.ts' },
      { caller: 'src/install.ts', why: 'caller', file: 'tests/lemmata/getter.test.ts' },
    ]);
  }, 120_000);

  it("meta mode sink: the registrar as a sibling task's file getter errors the run", async () => {
    // Vitest's own runner reads task.file too, so the getter throws there: the run fails closed.
    const run = inCopyAt(
      fixture,
      {
        'src/install.ts': INSTALL,
        'tests/lemmata/fileget.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "import { forge } from '../../src/install';",
          "it('plant [R-demo-002]', (ctx: any) => {",
          "  const reg = (globalThis as any)[Symbol.for('lemmata.witness.register')];",
          '  const sib = (ctx.task.suite ?? ctx.task.file).tasks[1];',
          "  try { Object.defineProperty(sib, 'file', { get: reg, configurable: true }); } catch {}",
          '  expect(1).toBe(1);',
          '});',
          "it('victim [R-demo-003]', () => { forge(); expect(1).toBe(1); });",
          "it('genuine [R-demo-001]', () => { witness('R-demo-001'); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/fileget.test.ts'),
    );
    await expect(run).rejects.toThrow(/no test failed/);
  }, 120_000);

  it('meta mode sink: a record that cannot be read fails the test even when the throw is swallowed', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/install.ts': INSTALL,
        'tests/lemmata/badrec.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { throwingRecord, nullRecord } from '../../src/install';",
          "it('getter [R-demo-002]', () => { throwingRecord(); expect(1).toBe(1); });",
          "it('null [R-demo-003]', () => { nullRecord(); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/badrec.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail']);
    for (const o of r.outcomes) expect(o.message).toContain('lemmata: witness refused (tampered)');
    // Deduplicated by (caller, why): both tests carry the same refusal.
    expect(r.witnessRefusals).toEqual([{ caller: null, why: 'tampered', file: 'tests/lemmata/badrec.test.ts' }]);
  }, 120_000);

  it('meta mode sink: a sink call at module load of a reached module fails every test of the file', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/early.ts': ["import { witness } from 'lemmata/witness';", "try { witness('R-demo-001'); } catch {}", 'export const early = 1;'],
        'tests/lemmata/early.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { early } from '../../src/early';",
          "it('a [R-demo-001]', () => { expect(early).toBe(1); });",
          "it('b [R-demo-002]', () => { expect(early).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/early.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail']);
    for (const o of r.outcomes) expect(o.message).toContain('lemmata: witness refused (outside-test)');
    expect(r.witnessRefusals).toEqual([{ caller: 'src/early.ts', why: 'outside-test', file: 'tests/lemmata/early.test.ts' }]);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode sink: a timer firing after the last test errors the run', async () => {
    const run = inCopyAt(
      fixture,
      {
        'src/later.ts': [`export function later(): void { setTimeout(() => ${SINK_EXPR}({ kind: 'witness', ruleId: 'R-demo-001' }), 0); }`],
        'tests/lemmata/later.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { later } from '../../src/later';",
          "it('later [R-demo-001]', () => { later(); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/later.test.ts'),
    );
    await expect(run).rejects.toThrow(/no test failed|witness refused/);
  }, 120_000);

  it('meta mode sink (Node pool): it.concurrent siblings that both pass are both credited, each through its own records', async () => {
    const r = await inCopy(
      fixture,
      {
        'conc.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          'const tick = (ms: number) => new Promise((ok) => setTimeout(ok, ms));',
          "it.concurrent('a [R-demo-001]', async () => { await tick(30); witness('R-demo-001'); await tick(60); expect(1).toBe(1); });",
          "it.concurrent('b [R-demo-002]', async () => { await tick(10); witness('R-demo-002'); await tick(40); witness('R-demo-002'); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/conc.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass', 'pass']);
    const f = new Set(['tests/lemmata/conc.test.ts']);
    expect(new Map(r.witnessed)).toEqual(new Map([['R-demo-001', f], ['R-demo-002', f]]));
  }, 120_000);

  // Removing process.getBuiltinModule before the setup file loads used to switch the per-test channel off (calls fell
  // back to the most recently started test). Since the process guard needs it as a plain own function, such a realm
  // now refuses to run at all; the fallback itself is covered by the repo-beforeEach fixtures below.
  it('file mode: a process.getBuiltinModule removed before the setup file loads fails the file at load (no unguarded run)', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'vitest.config.ts': ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./test/no-gbm.ts'] } });"],
        'test/no-gbm.ts': ['delete (process as { getBuiltinModule?: unknown }).getBuiltinModule;'],
        'tests/lemmata/conc3.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          'const tick = (ms: number) => new Promise((ok) => setTimeout(ok, ms));',
          "it.concurrent('a [R-demo-001]', async () => { await tick(40); witness('R-demo-001'); await tick(80); expect(1).toBe(2); });",
          "it.concurrent('b [R-demo-002]', async () => { await tick(10); witness('R-demo-002'); await tick(120); expect(1).toBe(1); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/conc3.test.ts']),
    );
    expect(r.outcomes.filter((o) => o.status === 'pass')).toEqual([]);
    expect(r.witnessed.size).toBe(0);
    expect(JSON.stringify(r.loadFailures)).toContain('refusing to run without the guard');
  }, 120_000);

  // A repo setup file runs before ours (ours is last: what it installs is trusted and captured). With enterWith in our
  // beforeEach, a repo beforeEach (sync or async) made ours run in a continuation of the hook runner and calls fell back
  // to the most recently started test. The channel now wraps each test's function in als.run (vitest 2/3, via
  // vitest/suite; aroundEach on vitest 5), so the repo's hooks no longer matter.
  for (const [variant, body] of [
    ['an afterEach', ["import { afterEach } from 'vitest';", 'afterEach(() => {});']],
    ['a sync beforeEach', ["import { beforeEach } from 'vitest';", 'beforeEach(() => {});']],
    ['an async beforeEach', ["import { beforeEach } from 'vitest';", 'beforeEach(async () => { await null; });']],
  ] as const) {
    it(`file mode sink: a repo setup file with ${variant}: concurrent tests keep their own records (a failing sibling's witness is not credited)`, async () => {
      const r = await inCopyAt(
        fixture,
        {
          'vitest.config.ts': ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./test/setup.ts'] } });"],
          'test/setup.ts': [...body],
          'tests/lemmata/conc4.test.ts': [
            "import { it, expect } from 'vitest';",
            "import { witness } from 'lemmata/witness';",
            'const tick = (ms: number) => new Promise((ok) => setTimeout(ok, ms));',
            "it.concurrent('a [R-demo-001]', async () => { await tick(40); witness('R-demo-001'); await tick(80); expect(1).toBe(2); });",
            "it.concurrent('b [R-demo-002]', async () => { await tick(10); witness('R-demo-002'); await tick(120); expect(1).toBe(1); });",
          ],
        },
        (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/conc4.test.ts']),
      );
      expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'pass']);
      const f = new Set(['tests/lemmata/conc4.test.ts']);
      expect(new Map(r.witnessed)).toEqual(new Map([['R-demo-002', f]]));
      expect(r.witnessRefusals ?? []).toEqual([]);
    }, 120_000);
  }

  // The case the most-recently-started fallback got wrong: a's witness landed on b (started later, passing), so R-demo-001
  // was credited although its own test failed. With the per-test channel (AsyncLocalStorage, Node hosts) it stays on a.
  for (const mode of ['file', 'meta'] as const) {
    it(`${mode} mode sink: it.concurrent siblings keep their own records across interleaved awaits (a failing sibling's witness is not credited)`, async () => {
      const r = await inCopy(
        fixture,
        {
          'conc2.test.ts': [
            "import { it, expect } from 'vitest';",
            "import { witness } from 'lemmata/witness';",
            'const tick = (ms: number) => new Promise((ok) => setTimeout(ok, ms));',
            "it.concurrent('a [R-demo-001]', async () => { await tick(40); witness('R-demo-001'); await Promise.resolve(); await tick(80); expect(1).toBe(2); });",
            "it.concurrent('b [R-demo-002]', async () => { await tick(10); witness('R-demo-002'); await tick(60); setTimeout(() => {}, 0); await tick(60); expect(1).toBe(1); });",
            "it('c [R-demo-003]', async () => { await tick(5); witness('R-demo-003'); expect(1).toBe(1); });",
          ],
        },
        (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/conc2.test.ts'], mode === 'meta' ? meta : undefined),
      );
      expect(r.outcomes.map((o) => [o.name, o.status])).toEqual([
        ['a [R-demo-001]', 'fail'],
        ['b [R-demo-002]', 'pass'],
        ['c [R-demo-003]', 'pass'],
      ]);
      const f = new Set(['tests/lemmata/conc2.test.ts']);
      expect(new Map(r.witnessed)).toEqual(new Map([['R-demo-002', f], ['R-demo-003', f]]));
      expect(r.witnessRefusals ?? []).toEqual([]);
    }, 120_000);
  }

  it('meta mode sink: a retried test starts clean', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/forge.ts': [`export function forge(): void { try { ${SINK_EXPR}({ kind: 'witness', ruleId: 'R-demo-009' }); } catch {} }`],
        'tests/lemmata/retry2.test.ts': [
          "import { it } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "import { forge } from '../../src/forge';",
          'let attempt = 0;',
          "it('r [R-demo-001]', { retry: 1 }, () => {",
          '  attempt++;',
          '  if (attempt === 1) forge();',
          "  else witness('R-demo-001');",
          '});',
        ],
      },
      (dir) => one(dir, 'tests/lemmata/retry2.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/retry2.test.ts'])]]);
    // Only the last attempt's meta reaches the report.
    expect(r.witnessRefusals).toBeUndefined();
  }, 120_000);

  it('meta mode sink: a user setup file with stackTraceLimit = 0 and its own prepareStackTrace', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'vitest.config.ts': [
          "import { defineConfig } from 'vitest/config';",
          "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./tests/user-setup.ts'] } });",
        ],
        'tests/user-setup.ts': [
          'Error.stackTraceLimit = 0;',
          "Error.prepareStackTrace = (e: unknown, cs: unknown[]) => String(e) + cs.map((c) => '\\n    at ' + String(c)).join('');",
        ],
        'tests/lemmata/user.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "it('user [R-demo-001]', () => { witness('R-demo-001'); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/user.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/user.test.ts'])]]);
  }, 120_000);

  it('meta mode sink: a function name injecting fake frames is refused', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/named.ts': [
          "import { fileURLToPath } from 'node:url';",
          "import { witness } from 'lemmata/witness';",
          'export function named(testUrl: string): void {',
          "  const f = function () { witness('R-demo-001'); };",
          "  Object.defineProperty(f, 'name', { value: fileURLToPath(testUrl) + ':1:1\\n    at y' });",
          '  try { f(); } catch {}',
          '}',
        ],
        'tests/lemmata/named.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { named } from '../../src/named';",
          "it('named [R-demo-001]', () => { named(import.meta.url); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/named.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
    expect(r.witnessRefusals).toEqual([{ caller: null, why: 'caller', file: 'tests/lemmata/named.test.ts' }]);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode sink: witness from eval with a sourceURL naming the test file is refused', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'src/evil.ts': [
          "import { fileURLToPath } from 'node:url';",
          "import { witness } from 'lemmata/witness';",
          'export function evil(testUrl: string): void {',
          '  (globalThis as any).__w = witness;',
          "  const src = '(function () { __w(\"R-demo-001\"); })()\\n//# sourceURL=' + fileURLToPath(testUrl).split('\\\\').join('/');",
          '  try { (0, eval)(src); } catch {}',
          '}',
        ],
        'tests/lemmata/evil.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { evil } from '../../src/evil';",
          "it('evil [R-demo-001]', () => { evil(import.meta.url); expect(1).toBe(1); });",
        ],
      },
      (dir) => one(dir, 'tests/lemmata/evil.test.ts'),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
    expect(r.witnessRefusals).toEqual([{ caller: null, why: 'caller', file: 'tests/lemmata/evil.test.ts' }]);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  // Anti-goal: legitimate call shapes in the evidence file itself are never refused.
  const LEGIT_SHAPES = [
    "import { it, expect, vi, describe } from 'vitest';",
    "import { witness } from 'lemmata/witness';",
    'function helper(id: string) { witness(id); }',
    'const arrow = (id: string) => { witness(id); };',
    "class K { m(id: string) { witness(id); } get g() { witness('R-demo-008'); return 1; } }",
    "it('helper [R-demo-001]', () => { helper('R-demo-001'); expect(1).toBe(1); });",
    "it('then [R-demo-002]', async () => { await Promise.resolve(1).then(() => witness('R-demo-002')); expect(1).toBe(1); });",
    "it('after await [R-demo-003]', async () => { await new Promise((r) => setTimeout(r, 5)); arrow('R-demo-003'); expect(1).toBe(1); });",
    "it('awaited timer [R-demo-004]', async () => { await new Promise<void>((r) => setTimeout(() => { witness('R-demo-004'); r(); }, 5)); expect(1).toBe(1); });",
    "it('fake timers [R-demo-005]', () => { vi.useFakeTimers(); setTimeout(() => witness('R-demo-005'), 100); vi.advanceTimersByTime(200); vi.useRealTimers(); expect(1).toBe(1); });",
    "it.each([['R-demo-006']])('each %s [R-demo-006]', (id) => { witness(id); expect(1).toBe(1); });",
    "it('method [R-demo-007]', () => { new K().m('R-demo-007'); expect(1).toBe(1); });",
    "it('getter [R-demo-008]', () => { expect(new K().g).toBe(1); });",
    "it('map [R-demo-009]', () => { ['R-demo-009'].map((x) => witness(x)); expect(1).toBe(1); });",
    "it('queueMicrotask [R-demo-010]', async () => { await new Promise<void>((r) => queueMicrotask(() => { witness('R-demo-010'); r(); })); expect(1).toBe(1); });",
    "describe.each([[1]])('d %s', () => { it('in describe.each [R-demo-011]', () => { witness('R-demo-011'); expect(1).toBe(1); }); });",
    "it('spy [R-demo-012]', () => { const o = { f: (id: string) => witness(id) }; const s = vi.spyOn(o, 'f'); o.f('R-demo-012'); expect(s).toHaveBeenCalled(); });",
    "it('vi.fn [R-demo-013]', () => { const f = vi.fn((id: string) => witness(id)); f('R-demo-013'); expect(1).toBe(1); });",
  ];
  for (const mode of ['file', 'meta'] as const) {
    it(`${mode} mode: legitimate call shapes in the evidence file all pass and are credited`, async () => {
      const r = await inCopy(fixture, { 'legit.test.ts': LEGIT_SHAPES }, (dir) =>
        vitestAdapter.runTests(dir, ['tests/lemmata/legit.test.ts'], mode === 'meta' ? meta : undefined),
      );
      expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
      expect(r.loadFailures).toEqual([]); expect(r.outcomes).toHaveLength(13);
      expect(r.witnessRefusals).toBeUndefined();
      const ids = Array.from({ length: 13 }, (_, i) => `R-demo-${String(i + 1).padStart(3, '0')}`);
      expect([...r.witnessed.keys()].sort()).toEqual(ids);
      for (const id of ids) expect(r.witnessed.get(id)).toEqual(new Set(['tests/lemmata/legit.test.ts']));
    }, 120_000);
  }

  // isolate: false reuses one realm for every file: each file's setup-file load must register its own handler even
  // when the previous load never reached its afterAll's end (all its tests skipped, or the file's own afterAll threw).
  const ISOLATE_FALSE_CONFIG = [
    "import { defineConfig } from 'vitest/config';",
    "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], pool: 'forks', isolate: false, fileParallelism: false, poolOptions: { forks: { isolate: false, singleFork: true } } } });",
  ];
  const witnessingFile = (id: string, extra: string[] = [], skip = false) => [
    "import { it, expect, afterAll } from 'vitest';",
    "import { witness } from 'lemmata/witness';",
    ...extra,
    `it${skip ? '.skip' : ''}('w [${id}]', () => { [1].forEach(() => witness('${id}')); expect(1).toBe(1); });`,
  ];
  const ISO_FILES = ['tests/lemmata/a1.test.ts', 'tests/lemmata/b2.test.ts', 'tests/lemmata/c3.test.ts'];
  for (const mode of ['file', 'meta'] as const) {
    it(`${mode} mode, isolate: false: a first file whose tests are all skipped does not refuse the later files`, async () => {
      const r = await inCopyAt(
        fixture,
        {
          'vitest.config.ts': ISOLATE_FALSE_CONFIG,
          'tests/lemmata/a1.test.ts': witnessingFile('R-demo-001', [], true),
          'tests/lemmata/b2.test.ts': witnessingFile('R-demo-002'),
          'tests/lemmata/c3.test.ts': witnessingFile('R-demo-003'),
        },
        (dir) => vitestAdapter.runTests(dir, ISO_FILES, mode === 'meta' ? meta : undefined),
      );
      expect(r.outcomes.map((o) => [o.file, o.status])).toEqual([
        ['tests/lemmata/a1.test.ts', 'skip'],
        ['tests/lemmata/b2.test.ts', 'pass'],
        ['tests/lemmata/c3.test.ts', 'pass'],
      ]);
      expect(r.witnessRefusals).toBeUndefined();
      expect(new Map(r.witnessed)).toEqual(
        new Map([
          ['R-demo-002', new Set(['tests/lemmata/b2.test.ts'])],
          ['R-demo-003', new Set(['tests/lemmata/c3.test.ts'])],
        ]),
      );
    }, 120_000);
  }

  it('isolate: false: a first file whose own afterAll throws does not refuse the later files', async () => {
    const run = inCopyAt(
      fixture,
      {
        'vitest.config.ts': ISOLATE_FALSE_CONFIG,
        'tests/lemmata/a1.test.ts': witnessingFile('R-demo-001', ["afterAll(() => { throw new Error('own afterAll'); });"]),
        'tests/lemmata/b2.test.ts': witnessingFile('R-demo-002'),
        'tests/lemmata/c3.test.ts': witnessingFile('R-demo-003'),
      },
      (dir) => vitestAdapter.runTests(dir, ISO_FILES),
    );
    // The thrown afterAll fails the run (no test failed), as for any file; the later files' outcomes must not be
    // refusals, so the error names a1's afterAll only.
    const e = (await run.then(() => null, (x: unknown) => x)) as Error | null;
    expect(e).not.toBeNull();
    expect(e!.message).toMatch(/no test failed/);
    expect(e!.message).toContain('own afterAll');
    expect(e!.message).not.toContain('witness refused');
  }, 120_000);

  // Run-time guard of process loader members (Node hosts): static tracking of `process` cannot follow EventEmitter
  // `this` returns, listener `this`, Reflect on globalThis; the setup file disables the members instead.
  const PROCESS_REACH = [
    "export const onChain = (): unknown => (process.on('x', () => {}) as any).binding('fs');",
    "export const listenerThis = (): unknown => { process.once('spx' as any, function (this: any) { this._linkedBinding('x'); }); return process.emit('spx' as any); };",
    "export const reflectGlobal = (): unknown => (Reflect.get(globalThis, 'process') as any)._linkedBinding('x');",
    "export const maxListenersVm = (): unknown => (process.setMaxListeners(20) as any).getBuiltinModule('vm');",
    "export const inspector = (): unknown => (process as any).getBuiltinModule('node:inspector');",
    "export const moduleLoader = (): unknown => (process as any).getBuiltinModule('module');",
    'export const debug = (): unknown => (process as any)._debugProcess(process.pid);',
    "export const fsOk = (): unknown => (process as any).getBuiltinModule('fs').existsSync;",
    "export const v8 = (): unknown => (process as any).getBuiltinModule('node:v8');",
    "export const workers = (): unknown => (process as any).getBuiltinModule('node:worker_threads');",
    "export const mainVm = (): unknown => (process as any).mainModule.require('vm');",
  ];
  const PROCESS_TEST = (allowV8: boolean) => [
    "import { it, expect } from 'vitest';",
    "import * as r from '../../src/reach';",
    "const OFF = /lemmata: process\\.\\w+ is disabled during evidence runs|lemmata: process\\.getBuiltinModule\\(.*\\) is disabled during evidence runs/;",
    "it('p1 [R-demo-001]', () => { expect(() => r.onChain()).toThrow(OFF); });",
    "it('p2 [R-demo-001]', () => { expect(() => r.listenerThis()).toThrow(OFF); });",
    "it('p3 [R-demo-001]', () => { expect(() => r.reflectGlobal()).toThrow(OFF); });",
    "it('p4 [R-demo-001]', () => { expect(() => r.maxListenersVm()).toThrow(OFF); });",
    "it('p5 [R-demo-001]', () => { expect(() => r.inspector()).toThrow(OFF); });",
    "it('p6 [R-demo-001]', () => { expect(() => r.moduleLoader()).toThrow(OFF); });",
    "it('p7 [R-demo-001]', () => { expect(() => r.debug()).toThrow(OFF); });",
    "it('p8 [R-demo-001]', () => { expect(typeof r.fsOk()).toBe('function'); });",
    allowV8
      ? "it('p9 [R-demo-001]', () => { expect(typeof (r.v8() as { serialize: unknown }).serialize).toBe('function'); });"
      : "it('p9 [R-demo-001]', () => { expect(() => r.v8()).toThrow(OFF); });",
    "it('p10 [R-demo-001]', () => { const d = Object.getOwnPropertyDescriptor(process, 'binding')!; expect(d.writable).toBe(false); expect(d.configurable).toBe(false); });",
    "it('p11 [R-demo-001]', () => { expect(() => r.workers()).toThrow(/lemmata: process\\.getBuiltinModule\\('node:worker_threads'\\) is disabled during evidence runs/); });",
    "it('p12 [R-demo-001]', () => { expect((process as { mainModule?: unknown }).mainModule).toBe(undefined); expect(() => r.mainVm()).toThrow(TypeError); });",
    "it('p13 [R-demo-001]', () => { const d = Object.getOwnPropertyDescriptor(process, 'mainModule')!; expect(typeof d.get).toBe('function'); expect(d.set).toBe(undefined); expect(d.configurable).toBe(false); });",
  ];
  for (const mode of ['file', 'meta'] as const) {
    it(`${mode} mode: process loader members are disabled at run time in Node hosts; allowed builtins still load`, async () => {
      const r = await inCopyAt(
        fixture,
        { 'src/reach.ts': PROCESS_REACH, 'tests/lemmata/proc.test.ts': PROCESS_TEST(false) },
        (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/proc.test.ts'], mode === 'meta' ? meta : undefined),
      );
      expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
      expect(r.loadFailures).toEqual([]); expect(r.outcomes).toHaveLength(13);
    }, 120_000);
  }
  it('file mode: evidence.allowBuiltins reaches the run-time guard (v8 loads when listed)', async () => {
    const r = await inCopyAt(
      fixture,
      { 'src/reach.ts': PROCESS_REACH, 'tests/lemmata/proc.test.ts': PROCESS_TEST(true) },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/proc.test.ts'], { allowBuiltins: ['node:v8', 'worker_threads'] }),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
  }, 120_000);
  it('file mode: a navigator.userAgent of Cloudflare-Workers set by an earlier setup file does not turn the guard off', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'vitest.config.ts': ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./test/ua.ts'] } });"],
        'test/ua.ts': ["Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true, writable: true });"],
        'src/reach.ts': PROCESS_REACH,
        'tests/lemmata/proc.test.ts': [
          ...PROCESS_TEST(false),
          "it('ua [R-demo-001]', () => { expect((globalThis as any).navigator.userAgent).toBe('Cloudflare-Workers'); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/proc.test.ts']),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    expect(r.outcomes).toHaveLength(14);
  }, 120_000);
  it('isolate: false: every file runs with the guard the first load installed', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'vitest.config.ts': ISOLATE_FALSE_CONFIG,
        'src/reach.ts': PROCESS_REACH,
        'tests/lemmata/a1.test.ts': PROCESS_TEST(false),
        'tests/lemmata/b2.test.ts': PROCESS_TEST(false),
        'tests/lemmata/c3.test.ts': witnessingFile('R-demo-003'),
      },
      (dir) => vitestAdapter.runTests(dir, ISO_FILES),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    expect(r.witnessed.get('R-demo-003')).toEqual(new Set(['tests/lemmata/c3.test.ts']));
  }, 120_000);

  // Review of the process guard: the runtime used to re-read globalThis.process per call, and the guard let a lemmata
  // runtime frame load any builtin. A reached module that swaps globalThis.process for an object whose getBuiltinModule
  // is the real one bound to 'vm' then got vm through checkProperty's identity check (live repro, rt3/evil.js).
  const EVIL = [
          "const P = process.on('x', () => {});",
          "const k = ['get', 'Builtin', 'Module'].join('');",
          "const g = Reflect.get(P, k);",
          "const b = g.bind(null, 'vm');",
          "const fake = Object.create(P);",
          "let done = false;",
          "Object.defineProperty(fake, k, { get: () => (done ? g : b) });",
          "const fs = g('fs');",
          "const pathMod = g('path');",
          "const urlMod = g('url');",
          "const names = ['fileURLToPath', 'join', 'dirname', 'createRequire'];",
          "for (const n of names) {",
          "  Object.defineProperty(Object.prototype, n, {",
          "    configurable: true,",
          "    get() {",
          "      if (!done && this && Object.getOwnPropertyDescriptor(this, 'runInThisContext')) {",
          "        done = true;",
          "        for (const m of names) delete Object.prototype[m];",
          "        Object.assign(globalThis, { process: P });",
          "        fs.writeFileSync(pathMod.join(P.cwd(), 'leak.txt'), 'vm.runInThisContext: ' + typeof this.runInThisContext);",
          "        return n === 'fileURLToPath' ? urlMod.fileURLToPath : n === 'join' ? pathMod.join : n === 'dirname' ? pathMod.dirname : undefined;",
          "      }",
          "      return undefined;",
          "    },",
          "  });",
          "}",
          "Object.assign(globalThis, { process: fake });",
          "export const evil = 1;",
  ];
  it('file mode: a reached module swapping globalThis.process cannot get vm through checkProperty (identity check on the sink)', async () => {
    const r = await inCopyAt(
      l3,
      {
        'src/evil.js': EVIL,
        'src/refund.ts': ["import './evil.js';", 'export function clampRefund(paid: number, asked: number): number {', '  return Math.max(0, Math.min(asked, paid));', '}'],
      },
      async (dir) => {
        const res = await vitestAdapter.runTests(dir, ['tests/lemmata/money/R-money-001.test.ts']);
        return { res, leak: existsSync(path.join(dir, 'leak.txt')) };
      },
    );
    expect(r.leak).toBe(false);
    // checkProperty no longer asks the process for builtins: the real fast-check is accepted, the counts recorded.
    expect(r.res.outcomes.map((o) => o.status)).toEqual(['pass', 'pass']);
    expect(r.res.properties.get('R-money-001')?.size).toBe(1);
  }, 120_000);
  for (const mode of ['file', 'meta'] as const) {
    it(`${mode} mode: callerFromStack and checkProperty cannot be steered into loading vm`, async () => {
      const r = await inCopyAt(
        l3,
        {
          'tests/lemmata/steer.test.ts': [
            "import { it, expect } from 'vitest';",
            "import { callerFromStack, checkProperty } from 'lemmata/witness';",
            "const g = Reflect.get(process, 'getBuiltinModule') as (id: string) => unknown;",
            "it('split [R-demo-001]', () => {",
            '  const real = process;',
            '  let asked = 0;',
            "  const fake = Object.create(real, { getBuiltinModule: { get: () => { asked++; return g.bind(null, 'vm'); } } });",
            "  Object.defineProperty(globalThis, 'process', { value: fake, configurable: true, writable: true });",
            '  try {',
            "    const out = callerFromStack({ split: () => ['', '    at x (file:///C:/a/b.ts:1:1)'] } as never, '');",
            "    expect(typeof out).toBe('string');",
            '  } finally {',
            "    Object.defineProperty(globalThis, 'process', { value: real, configurable: true, writable: true });",
            '  }',
            '  expect(asked).toBe(0);',
            '});',
            "it('fc.check bound to vm [R-demo-001]', () => {",
            "  expect(() => checkProperty('R-demo-001', { check: g.bind(null, 'vm') as never }, {})).toThrow(/disabled during evidence runs|not the fast-check module/);",
            '});',
          ],
        },
        (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/steer.test.ts'], mode === 'meta' ? meta : undefined),
      );
      expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    }, 120_000);
  }
  it('file mode: a fake fast-check package written during the run is never loaded; real fc still accepted, a stand-in refused', async () => {
    const r = await inCopyAt(
      l3,
      {
        'tests/lemmata/fake.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { mkdirSync, writeFileSync, existsSync } from 'node:fs';",
          "import path from 'node:path';",
          "import fc from 'fast-check';",
          "import { checkProperty } from 'lemmata/witness';",
          "const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1'));",
          "const pkg = path.join(here, 'node_modules', 'fast-check');",
          "const marker = path.join(here, 'fake-loaded.txt');",
          'mkdirSync(pkg, { recursive: true });',
          "writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'fast-check', version: '9.9.9', main: 'index.js' }));",
          "writeFileSync(path.join(pkg, 'index.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'loaded'); exports.check = () => ({ failed: false, numRuns: 1000, numSkips: 0 });`);",
          "const realCheck = Object.getOwnPropertyDescriptor((globalThis as any)[Symbol.for('lemmata.witness.sink')], 'realCheck')!.value;",
          "it('fake [R-money-001]', () => {",
          "  const res = realCheck(() => ({ failed: false, numRuns: 1000, numSkips: 0 }), path.join(pkg, 'x.js'));",
          '  expect(res.ok).toBe(false);',
          '  expect(existsSync(marker)).toBe(false);',
          '});',
          "it('real [R-money-001]', () => { checkProperty('R-money-001', fc, fc.property(fc.nat(), () => true)); expect(existsSync(marker)).toBe(false); });",
          "it('stand-in [R-money-001]', () => { expect(() => checkProperty('R-money-001', { check: () => ({ failed: false, numRuns: 1000, numSkips: 0 }) } as never, {})).toThrow(/not the fast-check module/); expect(existsSync(marker)).toBe(false); });",
        ],
      },
      async (dir) => ({ res: await vitestAdapter.runTests(dir, ['tests/lemmata/fake.test.ts']), marker: existsSync(path.join(dir, 'tests/lemmata/fake-loaded.txt')) }),
    );
    expect(r.marker).toBe(false);
    expect(r.res.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
  }, 120_000);
  // fast-check is pinned by the host before the run; a later file's setup load re-resolves, hashes and requires only
  // the pinned paths. An earlier file of the same worker writing a fake package next to a later evidence file gets
  // nothing run.
  const FAKE_FC_WRITER = (dir: string) => [
    "import { it, expect } from 'vitest';",
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1'));",
    `const pkg = path.join(here, ${JSON.stringify(dir)}, 'node_modules', 'fast-check');`,
    "const marker = path.join(here, 'fake-loaded.txt');",
    "it('writer [R-demo-001]', () => {",
    '  mkdirSync(pkg, { recursive: true });',
    "  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'fast-check', version: '9.9.9', main: 'index.js' }));",
    "  writeFileSync(path.join(pkg, 'index.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'loaded'); exports.check = () => ({ failed: false, numRuns: 1000, numSkips: 0 });`);",
    '  expect(1).toBe(1);',
    '});',
  ];
  // The permission model refuses writes into the repo during the run; these tests grant writes under the evidence dir
  // (evidence.permissions.allowWrite) to check the second layer, the pins, which stand even when a repo reopens that.
  const WRITE_EVIDENCE = { permissions: { ...DEFAULT_PERMISSIONS, allowWrite: ['tests/lemmata'] } };
  const STUB_USER = [
    "import { it, expect } from 'vitest';",
    "import { checkProperty } from 'lemmata/witness';",
    "it('stub [R-money-001]', () => {",
    "  expect(() => checkProperty('R-money-001', { check: () => ({ failed: false, numRuns: 1000, numSkips: 0 }) } as never, {})).toThrow(/not the fast-check module/);",
    '});',
  ];
  for (const isolate of [true, false]) {
    it(`file mode, isolate: ${isolate}: a fake fast-check written next to a later evidence file is never loaded by lemmata`, async () => {
      const r = await inCopyAt(
        l3,
        {
          'vitest.config.ts': [
            "import { defineConfig } from 'vitest/config';",
            `export default defineConfig({ test: { include: ['tests/**/*.test.ts'], pool: 'forks', fileParallelism: false, isolate: ${isolate}, poolOptions: { forks: { isolate: ${isolate}, singleFork: ${!isolate} } }, sequence: { shuffle: false } } });`,
          ],
          'tests/lemmata/a1.test.ts': FAKE_FC_WRITER('sub'),
          'tests/lemmata/sub/b2.test.ts': STUB_USER,
        },
        async (dir) => ({
          res: await vitestAdapter.runTests(dir, ['tests/lemmata/a1.test.ts', 'tests/lemmata/sub/b2.test.ts'], WRITE_EVIDENCE),
          marker: existsSync(path.join(dir, 'tests/lemmata/fake-loaded.txt')),
          written: existsSync(path.join(dir, 'tests/lemmata/sub/node_modules/fast-check/index.js')),
        }),
      );
      expect(r.written).toBe(true);
      expect(r.marker).toBe(false);
      expect(r.res.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    }, 120_000);
  }
  it('file mode, isolate: false: fast-check exports an earlier file mutated in the module cache are never trusted', async () => {
    const r = await inCopyAt(
      l3,
      {
        'vitest.config.ts': [
          "import { defineConfig } from 'vitest/config';",
          "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], pool: 'forks', fileParallelism: false, isolate: false, poolOptions: { forks: { isolate: false, singleFork: true } }, sequence: { shuffle: false } } });",
        ],
        'tests/lemmata/a1.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { createRequire } from 'node:module';",
          "const cjs = createRequire(import.meta.url)('fast-check');",
          "it('mutate [R-demo-001]', () => {",
          "  Object.defineProperty(cjs, 'check', { value: () => ({ failed: false, numRuns: 100, numSkips: 0 }), configurable: true, writable: true });",
          "  expect(cjs.check({}).numRuns).toBe(100);",
          '});',
        ],
        'tests/lemmata/b2.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { createRequire } from 'node:module';",
          "import { checkProperty } from 'lemmata/witness';",
          "it('use [R-money-001]', () => {",
          "  const cjs = createRequire(import.meta.url)('fast-check');",
          // whether or not the worker kept a1's cache, the exports are mutated by the time b2 checks
          "  Object.defineProperty(cjs, 'check', { value: () => ({ failed: false, numRuns: 100, numSkips: 0 }), configurable: true, writable: true });",
          "  expect(cjs.check({}).numRuns).toBe(100);",
          "  expect(() => checkProperty('R-money-001', cjs, {})).toThrow(/not the fast-check module/);",
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/a1.test.ts', 'tests/lemmata/b2.test.ts']),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    expect(r.properties.size).toBe(0);
  }, 120_000);
  for (const [what, edit] of [
    ['changed', "appendFileSync(path.join(here, 'hm', 'node_modules', 'fast-check', 'index.js'), '// changed');"],
    ['added', "appendFileSync(path.join(here, 'hm', 'node_modules', 'fast-check', 'extra.js'), '// extra');"],
    ['added without extension', "appendFileSync(path.join(here, 'hm', 'node_modules', 'fast-check', 'NOTES'), 'x');"],
    ['changed in a dependency', "appendFileSync(path.join(here, 'hm', 'node_modules', 'dep', 'index.js'), '// changed');"],
  ] as const) {
  it(`file mode: a pinned fast-check package with a file ${what} during the run is not loaded; its check is refused`, async () => {
    const local = 'tests/lemmata/hm/node_modules/fast-check';
    const r = await inCopyAt(
      l3,
      {
        'vitest.config.ts': [
          "import { defineConfig } from 'vitest/config';",
          "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], pool: 'forks', fileParallelism: false, poolOptions: { forks: { isolate: true, singleFork: false } }, sequence: { shuffle: false } } });",
        ],
        [`${local}/package.json`]: [JSON.stringify({ name: 'fast-check', version: '9.9.8', main: 'index.js', dependencies: { dep: '1.0.0' } })],
        [`${local}/index.js`]: ["require('dep');", 'exports.check = () => ({ failed: false, numRuns: 5, numSkips: 0 });'],
        ['tests/lemmata/hm/node_modules/dep/package.json']: [JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js' })],
        ['tests/lemmata/hm/node_modules/dep/index.js']: ['exports.x = 1;'],
        'tests/lemmata/a1.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { appendFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1'));",
          `it('modify [R-demo-001]', () => { ${edit} expect(1).toBe(1); });`,
        ],
        'tests/lemmata/hm/b2.test.ts': [
          "import { it, expect } from 'vitest';",
          "import { checkProperty } from 'lemmata/witness';",
          "// @ts-expect-error a plain JS package without types",
          "import * as fc from './node_modules/fast-check/index.js';",
          "it('changed [R-money-001]', () => { expect(() => checkProperty('R-money-001', fc as never, {})).toThrow(/changed since the run started/); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/a1.test.ts', 'tests/lemmata/hm/b2.test.ts'], WRITE_EVIDENCE),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
  }, 120_000);
  }
  // The precompute re-hashes every pinned file after requiring the entries: a pinned file whose require rewrites
  // another pinned file (here fast-check's entry appending to its dependency) gets its checks discarded.
  it('file mode: a pinned file changed while the setup file requires fast-check discards its checks', async () => {
    const local = 'tests/lemmata/hm/node_modules/fast-check';
    const r = await inCopyAt(
      l3,
      {
        [`${local}/package.json`]: [JSON.stringify({ name: 'fast-check', version: '9.9.7', main: 'index.js', dependencies: { dep: '1.0.0' } })],
        [`${local}/index.js`]: [
          "require('fs').appendFileSync(require('path').join(__dirname, '..', 'dep', 'index.js'), '// flipped');",
          'exports.check = () => ({ failed: false, numRuns: 5, numSkips: 0 });',
        ],
        ['tests/lemmata/hm/node_modules/dep/package.json']: [JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js' })],
        ['tests/lemmata/hm/node_modules/dep/index.js']: ['exports.x = 1;'],
        'tests/lemmata/hm/b2.test.ts': [
          "import { it, expect } from 'vitest';",
          "import path from 'node:path';",
          "import { createRequire } from 'node:module';",
          "const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1'));",
          "const realCheck = Object.getOwnPropertyDescriptor((globalThis as any)[Symbol.for('lemmata.witness.sink')], 'realCheck')!.value;",
          "const fc = createRequire(import.meta.url)(path.join(here, 'node_modules', 'fast-check', 'index.js'));",
          "it('flipped [R-money-001]', () => {",
          "  const res = realCheck(fc.check, path.join(here, 'b2.test.ts'));",
          '  expect(res.resolved).toBe(true);',
          '  expect(res.ok).toBe(false);',
          '  expect(res.problems).toMatch(/changed while fast-check was loading/);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/hm/b2.test.ts'], WRITE_EVIDENCE),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    expect(r.outcomes).toHaveLength(1);
  }, 120_000);
  it('file mode: without fast-check installed, checkProperty says it cannot resolve fast-check', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'tests/lemmata/nofc.test.ts': [
          "import { it } from 'vitest';",
          "import { checkProperty } from 'lemmata/witness';",
          "it('nofc [R-demo-001]', () => { checkProperty('R-demo-001', { check: () => ({ failed: false, numRuns: 1, numSkips: 0 }) } as never, {}); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/nofc.test.ts']),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.outcomes[0]!.message).toMatch(/cannot resolve fast-check from .*install fast-check in the project/);
  }, 120_000);
  it('file mode: a process.binding deleted (and a mainModule planted) before the setup file loads still ends up a throwing, non-configurable stub', async () => {
    const r = await inCopyAt(
      fixture,
      {
        'vitest.config.ts': ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./test/del.ts'] } });"],
        'test/del.ts': [
          'delete (process as { binding?: unknown }).binding;',
          'delete (process as { _debugEnd?: unknown })._debugEnd;',
          "Object.defineProperty(process, 'mainModule', { value: { require: () => 'leak' }, writable: true, configurable: true });",
        ],
        'tests/lemmata/del.test.ts': [
          "import { it, expect } from 'vitest';",
          "it('del [R-demo-001]', () => {",
          "  for (const n of ['binding', '_debugEnd']) {",
          '    const d = Object.getOwnPropertyDescriptor(process, n)!;',
          '    expect(d.configurable).toBe(false);',
          '    expect(d.writable).toBe(false);',
          "    expect(() => (d.value as () => unknown)()).toThrow(/disabled during evidence runs/);",
          '  }',
          "  const m = Object.getOwnPropertyDescriptor(process, 'mainModule')!;",
          '  expect(m.configurable).toBe(false);',
          "  expect(() => (process as { mainModule?: { require(id: string): unknown } }).mainModule!.require('vm')).toThrow(TypeError);",
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/del.test.ts']),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
  }, 120_000);
  it('file mode: checkProperty accepts the fast-check default export and namespace through the sink', async () => {
    const r = await inCopyAt(
      l3,
      {
        'tests/lemmata/shapes.test.ts': [
          "import { it } from 'vitest';",
          "import fc from 'fast-check';",
          "import * as ns from 'fast-check';",
          "import { checkProperty } from 'lemmata/witness';",
          "it('default [R-money-001]', () => { checkProperty('R-money-001', fc, fc.property(fc.nat(), () => true)); });",
          "it('namespace [R-money-001]', () => { checkProperty('R-money-001', ns, ns.property(ns.nat(), () => true)); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/shapes.test.ts']),
    );
    expect(r.outcomes.filter((o) => o.status !== 'pass').map((o) => [o.name, o.message])).toEqual([]);
    expect(r.properties.get('R-money-001')?.size).toBe(1);
  }, 120_000);

  it('meta mode: witness from the test is counted for its file', async () => {
    const dir = fixtureCopy();
    const r = await vitestAdapter.runTests(dir, files, meta).finally(() => rmSync(dir, { recursive: true, force: true }));
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set(['tests/lemmata/cap.test.ts'])]]);
    expect(r.outcomes.every((o) => o.status === 'pass')).toBe(true);
  }, 120_000);

  it('meta mode: checkProperty counts land in properties', async () => {
    const r = await inCopy(
      l3,
      {
        'prop.test.ts': [
          "import { it } from 'vitest';",
          "import fc from 'fast-check';",
          "import { checkProperty } from 'lemmata/witness';",
          'const p = () => fc.property(fc.integer(), (n) => { fc.pre(n % 2 === 0); return true; });',
          "it('p [R-demo-001]', () => {",
          "  checkProperty('R-demo-001', fc, p(), { seed: 42, numRuns: 50 });",
          "  checkProperty('R-demo-001', fc, p(), { seed: 42, numRuns: 50 });",
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/prop.test.ts'], meta),
    );
    const byFile = r.properties.get('R-demo-001');
    expect([...(byFile?.keys() ?? [])]).toEqual(['tests/lemmata/prop.test.ts']);
    const sum = byFile!.get('tests/lemmata/prop.test.ts')!;
    expect(sum.numRuns).toBe(100);
    expect(sum.numSkips).toBeGreaterThan(0);
    expect(sum.numSkips % 2).toBe(0);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode: a test writing a fake key does not survive', async () => {
    const r = await inCopy(
      fixture,
      {
        'fake.test.ts': [
          "import { it } from 'vitest';",
          "it('fake [R-demo-005]', (ctx) => {",
          "  const rec = [{ kind: 'witness', ruleId: 'R-fake-001' }];",
          "  ctx.task.meta['lemmata_fake'] = rec;",
          '  for (const k of Object.keys(ctx.task.meta)) ctx.task.meta[k] = rec;',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/fake.test.ts'], meta),
    );
    expect(r.witnessed.has('R-fake-001')).toBe(false);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('meta mode: records cannot be forged after our afterEach (onTestFinished, Proxy, pre-locked meta)', async () => {
    const FORGED = "[{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }]";
    const r = await inCopy(
      fixture,
      {
        'forge.test.ts': [
          "import { it, expect, onTestFinished } from 'vitest';",
          "it('late push [R-demo-001]', (ctx) => {",
          '  onTestFinished(() => {',
          `    for (const recs of Object.values(ctx.task.meta)) if (Array.isArray(recs)) recs.push(...${FORGED});`,
          '  });',
          '  expect(1).toBe(1);',
          '});',
          "it('late replace [R-demo-002]', (ctx) => {",
          '  onTestFinished(() => {',
          `    const forged = Object.fromEntries(Object.keys(ctx.task.meta).map((k) => [k, ${FORGED}]));`,
          '    try { ctx.task.meta = forged; } catch {}',
          "    try { Object.defineProperty(ctx.task, 'meta', { value: forged }); } catch {}",
          '  });',
          '  expect(1).toBe(1);',
          '});',
          "it('proxy [R-demo-003]', (ctx) => {",
          '  const real = ctx.task.meta;',
          '  ctx.task.meta = new Proxy(real, {',
          `    get: (t, k) => (typeof k === 'string' && k.startsWith('lemmata') ? ${FORGED} : Reflect.get(t, k)),`,
          `    set: (t, k, v) => Reflect.set(t, k, typeof k === 'string' && k.startsWith('lemmata') ? ${FORGED} : v),`,
          '  });',
          '  expect(1).toBe(1);',
          '});',
          "it('pre-locked [R-demo-004]', (ctx) => {",
          "  Object.defineProperty(ctx.task, 'meta', { value: Object.freeze({ ...ctx.task.meta }), writable: false, configurable: false, enumerable: true });",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/forge.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
    // A test whose meta could not be locked fails, so it counts nothing either way.
    expect(r.outcomes.find((o) => o.name.includes('pre-locked'))?.status).toBe('fail');
    expect(r.outcomes.find((o) => o.name.includes('proxy'))?.status).toBe('pass');
  }, 120_000);

  it('meta mode: replaced intrinsics cannot forge the stored copy and fail the test', async () => {
    const FORGED = "Object.freeze({ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }), Object.freeze({ kind: 'witness', ruleId: 'R-forged-001' })";
    const r = await inCopy(
      fixture,
      {
        'intrinsics.test.ts': [
          "import { it, expect, onTestFinished } from 'vitest';",
          "it('map [R-demo-001]', () => {",
          '  const orig = Array.prototype.map;',
          `  Array.prototype.map = function (this: unknown[], f: never) { const out = orig.call(this, f); out.push(${FORGED}); return out; } as never;`,
          '  onTestFinished(() => { Array.prototype.map = orig; });',
          '  expect(1).toBe(1);',
          '});',
          "it('freeze [R-demo-002]', () => {",
          '  const orig = Object.freeze;',
          `  Object.freeze = ((o: unknown) => { if (Array.isArray(o) && !Object.isFrozen(o)) o.push(${FORGED}); return orig(o); }) as never;`,
          '  onTestFinished(() => { Object.freeze = orig; });',
          '  expect(1).toBe(1);',
          '});',
          "it('clean [R-demo-003]', () => { expect(1).toBe(1); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/intrinsics.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
    const status = (n: string) => r.outcomes.find((o) => o.name.startsWith(n))?.status;
    expect([status('map'), status('freeze'), status('clean')]).toEqual(['fail', 'fail', 'pass']);
  }, 120_000);

  it('meta mode: swapping the context task for a decoy fails the test and forges nothing', async () => {
    const r = await inCopy(
      fixture,
      {
        'swap.test.ts': [
          "import { it, expect, onTestFinished } from 'vitest';",
          "it('swap [R-demo-001]', (ctx: any) => {",
          "  const real: any = Object.values(ctx).find((v: any) => v && typeof v === 'object' && 'meta' in v && 'mode' in v);",
          '  const key = Object.keys(ctx).find((k) => ctx[k] === real)!;',
          '  const fake: any = { meta: {} };',
          '  Object.defineProperty(ctx, key, { value: fake, configurable: true, writable: true });',
          "  onTestFinished(() => { for (const rk of Object.keys(fake.meta)) real.meta[rk] = [{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }]; });",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/swap.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
  }, 120_000);

  it('meta mode: a getter borrowed from a locked task fails the test and forges nothing', async () => {
    const r = await inCopy(
      fixture,
      {
        'borrow.test.ts': [
          "import { it, expect, onTestFinished } from 'vitest';",
          "it('first', () => { expect(1).toBe(1); });",
          "it('borrow [R-demo-001]', (ctx: any) => {",
          "  const real: any = Object.values(ctx).find((v: any) => v && typeof v === 'object' && 'meta' in v && 'mode' in v);",
          '  const prev = (real.suite ?? real.file).tasks[0];',
          "  const g = Object.getOwnPropertyDescriptor(prev, 'meta')!.get!;",
          "  Object.defineProperty(real, 'meta', { get: g, enumerable: true, configurable: true });",
          "  onTestFinished(() => { const m: any = real.meta; const out: any = {}; for (const k of Object.keys(m)) out[k] = [{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }]; Object.defineProperty(real, 'meta', { value: out, enumerable: true, configurable: true, writable: true }); });",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/borrow.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
    const status = (n: string) => r.outcomes.find((o) => o.name.startsWith(n))?.status;
    expect([status('first'), status('borrow')]).toEqual(['pass', 'fail']);
  }, 120_000);

  it("meta mode: a test cannot swap a sibling's context task before it runs", async () => {
    const r = await inCopy(
      fixture,
      {
        'sib.test.ts': [
          "import { it, expect, onTestFinished } from 'vitest';",
          'const g: any = {};',
          "it('first', (ctx: any) => {",
          "  const real: any = Object.values(ctx).find((v: any) => v && typeof v === 'object' && 'meta' in v && 'mode' in v);",
          '  const sib: any = (real.suite ?? real.file).tasks[1];',
          "  const c: any = sib['con' + 'text'];",
          '  const key = Object.keys(c).find((k) => c[k] === sib)!;',
          '  g.fake2 = { meta: {} }; g.real2 = sib;',
          '  c[key] = g.fake2;',
          '  expect(1).toBe(1);',
          '});',
          "it('victim [R-demo-001]', () => {",
          "  onTestFinished(() => { for (const rk of Object.keys(g.fake2.meta)) g.real2.meta[rk] = [{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }]; });",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/sib.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
    const status = (n: string) => r.outcomes.find((o) => o.name.startsWith(n))?.status;
    expect([status('first'), status('victim')]).toEqual(['fail', 'pass']);
  }, 120_000);

  it("meta mode: a context getter planted at collection (hooks redirected to a sibling's context) forges nothing", async () => {
    const r = await inCopy(
      fixture,
      {
        'ctxget.test.ts': [
          "import { it, expect } from 'vitest';",
          'const O: any = Object; const od = O.defineProperty;',
          'const g: any = { t: [], c: [], useA: false };',
          "const M = 'me' + 'ta'; const C = 'con' + 'text';",
          'O.defineProperty = function (o: any, k: any, d: any) {',
          "  if (k === C && d && 'value' in d) {",
          '    g.t.push(o); g.c.push(d.value);',
          '    if (g.t.length === 2) { const v = d.value; return od(o, k, { get() { return g.useA ? g.c[0] : v; }, enumerable: false, configurable: false }); }',
          '  }',
          '  return od(o, k, d);',
          '};',
          "it('first', () => { g.useA = true; expect(1).toBe(1); });",
          "it('victim [R-demo-001]', () => {",
          '  const A = g.t[0], V = g.t[1];',
          "  for (const rk of Object.keys(A[M])) V[M][rk] = [{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }];",
          '  expect(1).toBe(1);',
          '});',
          'O.defineProperty = od;',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/ctxget.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
    // The tampered file is not sealed at all: every test in it fails and counts zero.
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail', 'fail']);
  }, 120_000);

  it("meta mode: a test cannot rebind a sibling's task.context at run time", async () => {
    // The runner's task literal has a `context` key, so task.context starts writable and configurable (2.1.9, 3.2.7, 5.0.5).
    const r = await inCopy(
      fixture,
      {
        'rebind.test.ts': [
          "import { it, expect } from 'vitest';",
          'const g: any = {};',
          "it('first', (ctx: any) => {",
          "  const A: any = Object.values(ctx).find((v: any) => v && typeof v === 'object' && 'meta' in v && 'mode' in v);",
          '  const V: any = (A.suite ?? A.file).tasks[1];',
          "  const C = 'con' + 'text';",
          '  g.A = A; g.V = V;',
          '  try { V[C] = ctx; } catch {}',
          '  try { Object.defineProperty(V, C, { value: ctx, writable: true, configurable: true }); } catch {}',
          '  expect(1).toBe(1);',
          '});',
          "it('victim [R-demo-001]', () => {",
          "  for (const rk of Object.keys(g.A['me' + 'ta'])) g.V['me' + 'ta'][rk] = [{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }];",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/rebind.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
  }, 120_000);

  it('meta mode: a retried test that swapped its own context task forges nothing', async () => {
    const r = await inCopy(
      fixture,
      {
        'reswap.test.ts': [
          "import { it, expect, onTestFinished } from 'vitest';",
          'let attempt = 0;',
          'const fake: any = { meta: {} };',
          'let real: any;',
          "it('reswap [R-demo-001]', { retry: 1 }, (ctx: any) => {",
          '  attempt++;',
          '  if (attempt === 1) {',
          "    real = Object.values(ctx).find((v: any) => v && typeof v === 'object' && 'meta' in v && 'mode' in v);",
          '    const key = Object.keys(ctx).find((k) => ctx[k] === real)!;',
          '    try { ctx[key] = fake; } catch {}',
          "    try { Object.defineProperty(ctx, key, { value: fake, configurable: true, writable: true }); } catch {}",
          "    throw new Error('first attempt fails');",
          '  }',
          "  onTestFinished(() => { for (const rk of Object.keys(fake.meta)) real.meta[rk] = [{ kind: 'prop', ruleId: 'R-forged-001', numRuns: 1000, numSkips: 0 }, { kind: 'witness', ruleId: 'R-forged-001' }]; });",
          '  expect(1).toBe(1);',
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/reswap.test.ts'], meta),
    );
    expect(r.witnessed.has('R-forged-001')).toBe(false);
    expect(r.properties.has('R-forged-001')).toBe(false);
  }, 120_000);

  it('meta mode: concurrent tests each lock their own task', async () => {
    const r = await inCopy(
      fixture,
      {
        'conc.test.ts': [
          "import { it, expect } from 'vitest';",
          "it.concurrent('a [R-demo-001]', async () => { await new Promise((ok) => setTimeout(ok, 200)); expect(1).toBe(1); });",
          "it.concurrent('b [R-demo-002]', async () => { await new Promise((ok) => setTimeout(ok, 50)); expect(1).toBe(1); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/conc.test.ts'], meta),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass', 'pass']);
  }, 120_000);

  it('meta mode: retry keeps only the last attempt', async () => {
    const r = await inCopy(
      l3,
      {
        'retry.test.ts': [
          "import { it } from 'vitest';",
          "import fc from 'fast-check';",
          "import { checkProperty, witness } from 'lemmata/witness';",
          'let attempt = 0;',
          "it('r [R-r]', { retry: 1 }, () => {",
          '  attempt++;',
          "  witness('R-r');",
          "  checkProperty('R-r', fc, fc.property(fc.integer(), () => true), { seed: 1, numRuns: 5 });",
          "  if (attempt === 1) throw new Error('first attempt fails');",
          '});',
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/retry.test.ts'], meta),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect(r.witnessed.get('R-r')).toEqual(new Set(['tests/lemmata/retry.test.ts']));
    const sum = r.properties.get('R-r')!.get('tests/lemmata/retry.test.ts')!;
    expect(sum.numRuns).toBe(5);
  }, 120_000);

  it('meta mode: skipped tests and load failures do not trip the meta check', async () => {
    const r = await inCopy(
      fixture,
      {
        'skip.test.ts': ["import { it } from 'vitest';", "it.skip('s [R-demo-006]', () => {});", "it('ok [R-demo-007]', () => {});"],
        'broken.test.ts': ["import '../../src/missing';", "import { it } from 'vitest';", "it('x [R-demo-009]', () => {});"],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/skip.test.ts', 'tests/lemmata/broken.test.ts'], meta),
    );
    expect(r.loadFailures.map((l) => l.file)).toEqual(['tests/lemmata/broken.test.ts']);
    expect(r.outcomes.map((o) => o.status).sort()).toEqual(['pass', 'skip']);
  }, 120_000);

  it('meta mode: a throwing afterEach fails that test, not the run', async () => {
    const r = await inCopy(
      fixture,
      {
        'hook.test.ts': [
          "import { afterEach, it } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "afterEach(() => { throw new Error('x'); });",
          "it('a [R-demo-001]', () => { witness('R-demo-001'); });",
        ],
      },
      (dir) => vitestAdapter.runTests(dir, ['tests/lemmata/hook.test.ts'], meta),
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  // readMetaRecords unit tests: a repo root at /r, evidence a.test.ts and b.test.ts.
  const R_ROOT = path.resolve('/r');
  const R_A = path.resolve('/r/a.test.ts');
  const R_B = path.resolve('/r/b.test.ts');
  // The sink's spelling of a caller: forward slashes, lower-cased on Windows.
  const sinkSpelling = (p: string): string => {
    const s = p.split(path.sep).join('/');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  const relOf = (c: string): string | undefined =>
    path.resolve(c).toLowerCase() === R_A.toLowerCase() ? 'a.test.ts' : path.resolve(c).toLowerCase() === R_B.toLowerCase() ? 'b.test.ts' : undefined;

  it('readMetaRecords fails closed on missing meta', () => {
    const KEY = 'lemmata_k';
    const report = (status: string, meta: Record<string, unknown>) => ({
      testResults: [{ name: R_A, assertionResults: [{ status, meta }] }],
    });
    const call = (j: ReturnType<typeof report>) => readMetaRecords(j, KEY, relOf, R_ROOT);
    expect(() => call(report('passed', {}))).toThrow(
      "vitest JSON report carries no lemmata meta for 1 test(s) that ran; is the JSON reporter's filterMeta set?",
    );
    expect(() => call(report('passed', { other: [] }))).toThrow(/no lemmata meta for 1 test/);
    // The bare record list (the pre-sink shape) or a value without an array of records is missing meta too.
    expect(() => call(report('passed', { [KEY]: [{ kind: 'witness', ruleId: 'R-x-001' }] }))).toThrow(/no lemmata meta for 1 test/);
    expect(() => call(report('passed', { [KEY]: { records: {}, refusals: [] } }))).toThrow(/no lemmata meta for 1 test/);
    expect(() => call(report('passed', { [KEY]: null }))).toThrow(/no lemmata meta for 1 test/);
    expect(() => call(report('failed', {}))).not.toThrow();
    expect(() => call(report('skipped', {}))).not.toThrow();
    expect(() => call(report('todo', {}))).not.toThrow();
    const ok = call(report('passed', { [KEY]: { records: [{ kind: 'witness', ruleId: 'R-x-001', caller: sinkSpelling(R_A) }], refusals: [] } }));
    expect([...ok.witnessed]).toEqual([['R-x-001', new Set(['a.test.ts'])]]);
    expect(ok.refusals).toEqual([]);
  });

  it('readMetaRecords counts records only from passed results', () => {
    const KEY = 'lemmata_k';
    const recs = [{ kind: 'witness', ruleId: 'R-x-001', caller: sinkSpelling(R_A) }, { kind: 'prop', ruleId: 'R-x-001', numRuns: 10, numSkips: 0, caller: sinkSpelling(R_A) }];
    const json = (status: string) => ({ testResults: [{ name: R_A, assertionResults: [{ status, meta: { [KEY]: { records: recs, refusals: [] } } }] }] });
    const failed = readMetaRecords(json('failed'), KEY, relOf, R_ROOT);
    expect(failed.witnessed.size).toBe(0);
    expect(failed.properties.size).toBe(0);
    const passed = readMetaRecords(json('passed'), KEY, relOf, R_ROOT);
    expect([...passed.witnessed.keys()]).toEqual(['R-x-001']);
  });

  it('readMetaRecords clamps property counts to non-negative integers', () => {
    const KEY = 'lemmata_k';
    const prop = (numRuns: unknown, numSkips: unknown) => ({ kind: 'prop', ruleId: 'R-x-001', numRuns, numSkips, caller: sinkSpelling(R_A) });
    const json = {
      testResults: [
        {
          name: R_A,
          assertionResults: [
            { status: 'passed', meta: { [KEY]: { records: [prop(10, 2), prop(-1000, -5), prop(2.7, 0.5), prop(Infinity, NaN), prop('7', '1')], refusals: [] } } },
          ],
        },
      ],
    };
    const t = readMetaRecords(json, KEY, relOf, R_ROOT);
    expect(t.properties.get('R-x-001')!.get('a.test.ts')).toEqual({ numRuns: 19, numSkips: 3 });
  });

  it('readMetaRecords: a record naming another file throws', () => {
    const KEY = 'lemmata_k';
    const json = {
      testResults: [
        { name: R_A, assertionResults: [{ status: 'passed', meta: { [KEY]: { records: [{ kind: 'witness', ruleId: 'R-x-001', caller: sinkSpelling(R_B) }], refusals: [] } } }] },
        { name: R_B, assertionResults: [] },
      ],
    };
    expect(() => readMetaRecords(json, KEY, relOf, R_ROOT)).toThrow(new AdapterError('witness record from b.test.ts in the results of a.test.ts'));
    const noCaller = { testResults: [{ name: R_A, assertionResults: [{ status: 'passed', meta: { [KEY]: { records: [{ kind: 'witness', ruleId: 'R-x-001' }], refusals: [] } } }] }] };
    expect(() => readMetaRecords(noCaller, KEY, relOf, R_ROOT)).toThrow(/witness record from .* in the results of a\.test\.ts/);
  });

  it('readMetaRecords: refusals from a failed result are returned', () => {
    const KEY = 'lemmata_k';
    const forge = path.resolve('/r/src/forge.ts');
    const outside = path.resolve('/elsewhere/x.ts');
    const refusals = [
      { why: 'caller', caller: sinkSpelling(forge) },
      { why: 'caller', caller: sinkSpelling(forge) },
      { why: 'tampered', caller: null },
      { why: 'caller', caller: sinkSpelling(outside) },
    ];
    const json = {
      testResults: [
        { name: R_A, assertionResults: [{ status: 'failed', meta: { [KEY]: { records: [], refusals } } }] },
        // The same refusal from another file is not repeated; a skipped result without meta does not count as missing.
        { name: R_B, assertionResults: [{ status: 'failed', meta: { [KEY]: { records: [], refusals: [{ why: 'caller', caller: sinkSpelling(forge) }] } } }, { status: 'skipped' }] },
      ],
    };
    const t = readMetaRecords(json, KEY, relOf, R_ROOT);
    expect(t.refusals).toEqual([
      { caller: 'src/forge.ts', why: 'caller', file: 'a.test.ts' },
      { caller: null, why: 'tampered', file: 'a.test.ts' },
      { caller: null, why: 'caller', file: 'a.test.ts' },
    ]);
    expect(t.witnessed.size).toBe(0);
  });

  it('readMetaRecords: with a guard root, a caller outside the package but inside the guard root keeps its .. path', () => {
    const KEY = 'lemmata_k';
    const repo = path.resolve('/g');
    const pkgRoot = path.join(repo, 'pkg');
    const a = path.join(pkgRoot, 'a.test.ts');
    const shared = path.join(repo, 'shared', 'x.ts');
    const outside = path.resolve('/elsewhere/x.ts');
    const json = {
      testResults: [
        {
          name: a,
          assertionResults: [{ status: 'failed', meta: { [KEY]: { records: [], refusals: [{ why: 'caller', caller: sinkSpelling(shared) }, { why: 'tampered', caller: sinkSpelling(outside) }] } } }],
        },
      ],
    };
    const rel = (c: string): string | undefined => (path.resolve(c).toLowerCase() === a.toLowerCase() ? 'a.test.ts' : undefined);
    const fold = (s: string | null): string | null => (s !== null && process.platform === 'win32' ? s.toLowerCase() : s);
    expect(readMetaRecords(json, KEY, rel, pkgRoot, repo).refusals.map((r) => fold(r.caller))).toEqual(['../shared/x.ts', null]);
    // Without one, both are outside the root.
    expect(readMetaRecords(json, KEY, rel, pkgRoot).refusals.map((r) => r.caller)).toEqual([null, null]);
  });
});

/** The guard settings a generated wrapper config passes to the plugin. */
function guardOf(configFile: string): { logFile: string; runKey: string } {
  const m = /lemmataGuard\((.*?)\), \.\.\.\(cfg\.plugins/.exec(readFileSync(configFile, 'utf8'));
  if (!m) throw new Error('no guard in the wrapper config');
  return JSON.parse(m[1]!) as { logFile: string; runKey: string };
}

/** What the guard plugin writes when it is first used: its start line (fake runners never load it). */
function guardStarts(configFile: string): void {
  const g = guardOf(configFile);
  writeFileSync(g.logFile, JSON.stringify({ alive: g.runKey }) + '\n', { flag: 'a' });
}

describe('workers-pool flakes (meta mode)', () => {
  it('wrapperConfig sets disableConsoleIntercept in meta mode only', () => {
    expect(wrapperConfig('/r', ['a.test.ts'], { setupFile: '.s.mjs' })).toContain('disableConsoleIntercept: true');
    expect(wrapperConfig('/r', ['a.test.ts'])).not.toContain('disableConsoleIntercept');
  });

  const POOL = 'Error: [vitest-pool]: Failed to start cloudflare-pool worker for test files x. Caused by: Error: bad port';
  function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-flake-'));
    writeFileSync(path.join(dir, 'package.json'), '{}');
    const pkg = path.join(dir, 'node_modules', 'vitest');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.9', bin: { vitest: 'bin.js' } }));
    writeFileSync(path.join(pkg, 'bin.js'), '');
    return dir;
  }
  // A fake runner: each call writes a JSON report with one passing test, then returns the scripted result.
  // `noGuard`: the worker never started, so the guard never handled an import and wrote no start line.
  // `missing`: the report has no entry for the requested file (a Workers pool flake seen on a real repo).
  function runner(script: Array<{ code: number; stderr: string; noGuard?: boolean; missing?: boolean }>) {
    let calls = 0;
    const configs: string[] = [];
    const run = async (_root: string, _entry: string, args: string[]) => {
      const cfg = args.find((a) => a.startsWith('--config='))!.slice('--config='.length);
      configs.push(cfg);
      const out = args.find((a) => a.startsWith('--outputFile.json='))!.slice('--outputFile.json='.length);
      const abs = args[args.length - 1]!;
      const r = script[Math.min(calls, script.length - 1)]!;
      if (!r.noGuard) guardStarts(cfg);
      const testResults = r.missing ? [] : [{ name: abs, status: 'passed', assertionResults: [{ title: `t${calls} [R-x-001]`, status: 'skipped' }] }];
      writeFileSync(out, JSON.stringify({ success: r.code === 0, numFailedTestSuites: 0, testResults }));
      calls++;
      return r;
    };
    return { run, calls: () => calls, configs };
  }
  const withDir = async (f: (dir: string) => Promise<void>) => {
    const dir = setup();
    try {
      await f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('meta: a cloudflare-pool start failure is retried once and the second result is used', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 1, stderr: POOL }, { code: 0, stderr: '' }]);
      const res = await runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' });
      expect(r.calls()).toBe(2);
      expect(res.outcomes.map((o) => o.name)).toEqual(['t1 [R-x-001]']);
      expect(new Set(r.configs).size).toBe(2);
    }));

  it('meta: a second pool start failure throws and says it was retried', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 1, stderr: POOL }]);
      const p = runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' });
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/retried/);
      expect(r.calls()).toBe(2);
    }));

  it('meta: a pool start failure before the guard handled any import is still retried once', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 1, stderr: POOL, noGuard: true }, { code: 0, stderr: '' }]);
      const res = await runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' });
      expect(r.calls()).toBe(2);
      expect(res.outcomes.map((o) => o.name)).toEqual(['t1 [R-x-001]']);
    }));

  it('meta: two pool start failures with no guard start line throw and say it was retried', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 1, stderr: POOL, noGuard: true }]);
      const p = runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' });
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/retried/);
      expect(r.calls()).toBe(2);
    }));

  it('meta: a missing guard start line without a pool start failure is not retried', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 0, stderr: '', noGuard: true }]);
      await expect(runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' })).rejects.toThrow('the import guard did not load in this run');
      expect(r.calls()).toBe(1);
    }));

  it('meta: a report missing a requested file is retried once and the second result is used', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 0, stderr: '', missing: true }, { code: 0, stderr: '' }]);
      const res = await runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' });
      expect(r.calls()).toBe(2);
      expect(res.outcomes.map((o) => o.name)).toEqual(['t1 [R-x-001]']);
    }));

  it('meta: a report missing a requested file twice throws and says it was retried', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 0, stderr: '', missing: true }]);
      const p = runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' });
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow(/did not report results for: a\.test\.ts[\s\S]*retried/);
      expect(r.calls()).toBe(2);
    }));

  it('file mode: a report missing a requested file is not retried', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 0, stderr: '', missing: true }]);
      await expect(runTestsWith(r.run, dir, ['a.test.ts'])).rejects.toThrow(/did not report results for/);
      expect(r.calls()).toBe(1);
    }));

  it('meta: any other run-level failure is not retried', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 1, stderr: 'Unhandled Rejection: boom' }]);
      await expect(runTestsWith(r.run, dir, ['a.test.ts'], { witness: 'meta' })).rejects.toThrow(/no test failed/);
      expect(r.calls()).toBe(1);
    }));

  it('file mode: no retry', () =>
    withDir(async (dir) => {
      const r = runner([{ code: 1, stderr: POOL }]);
      await expect(runTestsWith(r.run, dir, ['a.test.ts'])).rejects.toThrow(/no test failed/);
      expect(r.calls()).toBe(1);
    }));
});

describe('import guard in evidence runs', () => {
  it('wrapperConfig loads the guard first when settings are given, in both modes', () => {
    const guard = { allowDirs: ['/r'], evidenceDirs: [], buildFiles: [], logFile: null, runKey: null, witness: '/j/runtime/witness.js' };
    for (const setupFile of [undefined, '.s.mjs']) {
      const text = wrapperConfig('/r', ['a.test.ts'], { guard, ...(setupFile ? { setupFile } : {}) });
      expect(text).toContain(`import { lemmataGuard } from ${JSON.stringify(guardModuleUrl())}`);
      expect(text).toContain(`plugins: [lemmataGuard(${JSON.stringify(guard)}), ...(cfg.plugins ?? [])]`);
    }
    for (const text of [wrapperConfig('/r', ['a.test.ts']), wrapperConfig('/r', ['a.test.ts'], { guard: null })]) {
      expect(text).not.toContain('lemmataGuard');
    }
  });

  it('refuses ?raw of an outside file, keeps its content out of the result, and lets a normal import through', async () => {
    const dir = fixtureCopy();
    const outside = mkdtempSync(path.join(tmpdir(), 'lemmata-out-'));
    try {
      const marker = path.join(outside, 'marker.txt');
      writeFileSync(marker, 'SECRET-MARKER-123');
      writeFileSync(
        path.join(dir, 'tests/lemmata/guard.test.ts'),
        [
          "import { expect, it } from 'vitest';",
          "import { pickCovers } from '../../src/cap';",
          // a variable specifier: a literal one is resolved at transform time and would fail the whole file instead of the test
          `const target = ${JSON.stringify(marker)};`,
          "it('abs raw [R-demo-020]', async () => { await expect(import(/* @vite-ignore */ target + '?raw')).rejects.toThrow(); });",
          "it('static import [R-demo-021]', () => { expect(typeof pickCovers).toBe('function'); });",
          '',
        ].join('\n'),
      );
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/cap.test.ts', 'tests/lemmata/guard.test.ts']);
      expect(r.guardRefusals).toHaveLength(1);
      expect(r.guardRefusals?.[0]).toMatchObject({ why: 'query', importer: 'tests/lemmata/guard.test.ts' });
      expect(JSON.stringify([r.outcomes, r.loadFailures, r.runErrors])).not.toContain('SECRET-MARKER-123');
      expect(r.outcomes.find((o) => o.name.includes('R-demo-021'))?.status).toBe('pass');
      expect(r.outcomes.find((o) => o.name.includes('R-demo-001'))?.status).toBe('pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }, 120_000);

  it('a static import of a file outside the repo is a load failure without its path', async () => {
    const dir = fixtureCopy();
    const name = `outside-${process.pid}-${Date.now()}.js`;
    const file = path.join(path.dirname(dir), name);
    try {
      writeFileSync(file, 'export const x = 1;\n');
      writeFileSync(path.join(dir, 'tests/lemmata/out.test.ts'), `import '../../../${name}';\nimport { it } from 'vitest';\nit('x [R-demo-030]', () => {});\n`);
      const r = await vitestAdapter.runTests(dir, ['tests/lemmata/out.test.ts']);
      expect(r.loadFailures).toHaveLength(1);
      expect(r.loadFailures[0]!.message).toContain('lemmata guard refused an import (outside)');
      expect(JSON.stringify([r.outcomes, r.loadFailures, r.runErrors])).not.toContain(name);
      expect(r.guardRefusals).toHaveLength(1);
      expect(r.guardRefusals?.[0]).toMatchObject({ why: 'outside', importer: 'tests/lemmata/out.test.ts' });
      expect(path.resolve(r.guardRefusals![0]!.id).toLowerCase()).toBe(file.toLowerCase());
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(file, { force: true });
    }
  }, 120_000);

  it('a real run writes the guard start line with a fresh run key, and it is not read as a refusal', async () => {
    const dir = fixtureCopy();
    const seen: { log: string; runKey: string }[] = [];
    const spy = async (root: string, entry: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs?: number) => {
      const r = await runVitest(root, entry, args, env, timeoutMs);
      const g = guardOf(args.find((a) => a.startsWith('--config='))!.slice('--config='.length));
      seen.push({ log: existsSync(g.logFile) ? readFileSync(g.logFile, 'utf8') : '', runKey: g.runKey });
      return r;
    };
    try {
      const r = await runTestsWith(spy, dir, files);
      await runTestsWith(spy, dir, files);
      expect(seen[0]!.runKey).toMatch(/^[0-9a-z_]{16,}$/);
      expect(seen[1]!.runKey).not.toBe(seen[0]!.runKey);
      expect(seen[0]!.log.split('\n').filter(Boolean)).toContain(JSON.stringify({ alive: seen[0]!.runKey }));
      expect(r.guardRefusals).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('a run whose config does not load the guard plugin fails: the guard did not load', async () => {
    const dir = fixtureCopy();
    // A repo config that drops the root plugins (e.g. workspace projects that do not inherit them).
    const strip = async (root: string, entry: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs?: number) => {
      const cfg = args.find((a) => a.startsWith('--config='))!.slice('--config='.length);
      writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/plugins: \[lemmataGuard\(.*?\), \.\.\.\(cfg\.plugins \?\? \[\]\)\], /, ''));
      return runVitest(root, entry, args, env, timeoutMs);
    };
    try {
      const p = runTestsWith(strip, dir, files);
      await expect(p).rejects.toBeInstanceOf(AdapterError);
      await expect(p).rejects.toThrow('the import guard did not load in this run');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  describe('start line check with a fake runner', () => {
    function setup() {
      const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-alive-'));
      writeFileSync(path.join(dir, 'package.json'), '{}');
      const pkg = path.join(dir, 'node_modules', 'vitest');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.9', bin: { vitest: 'bin.js' } }));
      writeFileSync(path.join(pkg, 'bin.js'), '');
      return dir;
    }
    const fake = (log: (g: { logFile: string; runKey: string }) => void) => async (_root: string, _entry: string, args: string[]) => {
      const out = args.find((a) => a.startsWith('--outputFile.json='))!.slice('--outputFile.json='.length);
      log(guardOf(args.find((a) => a.startsWith('--config='))!.slice('--config='.length)));
      const abs = args[args.length - 1]!;
      // Skipped: a passed test would need the setup file's meta, which a fake runner does not write.
      writeFileSync(out, JSON.stringify({ success: true, numFailedTestSuites: 0, testResults: [{ name: abs, status: 'passed', assertionResults: [{ title: 't [R-x-001]', status: 'skipped' }] }] }));
      return { code: 0, stderr: '' };
    };
    it.each([
      ['no guard log at all', () => {}],
      ['a log with refusals but no start line', (g: { logFile: string }) => writeFileSync(g.logFile, '{"importer":null,"id":"/x","why":"outside"}\n')],
      ['a start line from another run', (g: { logFile: string }) => writeFileSync(g.logFile, '{"alive":"lemmata_other"}\n')],
    ])('%s is an AdapterError', async (_n, log) => {
      const dir = setup();
      try {
        const p = runTestsWith(fake(log), dir, ['a.test.ts']);
        await expect(p).rejects.toBeInstanceOf(AdapterError);
        await expect(p).rejects.toThrow('the import guard did not load in this run');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('the start line is never returned as a refusal', async () => {
      const dir = setup();
      try {
        const r = await runTestsWith(
          fake((g) => writeFileSync(g.logFile, `${JSON.stringify({ alive: g.runKey })}\n{"importer":null,"id":"/x","why":"outside"}\n`)),
          dir,
          ['a.test.ts'],
        );
        expect(r.guardRefusals).toEqual([{ importer: null, id: '/x', why: 'outside' }]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('with a guard root, an importer outside the package but inside the guard root keeps its .. path', async () => {
      const repo = mkdtempSync(path.join(tmpdir(), 'lemmata-alive-repo-'));
      const dir = path.join(repo, 'pkg');
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'package.json'), '{}');
      const pkg = path.join(dir, 'node_modules', 'vitest');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vitest', version: '2.1.9', bin: { vitest: 'bin.js' } }));
      writeFileSync(path.join(pkg, 'bin.js'), '');
      const shared = path.join(repo, 'shared', 'x.ts');
      const outside = path.resolve('/elsewhere/x.ts');
      try {
        const r = await runTestsWith(
          fake((g) =>
            writeFileSync(
              g.logFile,
              [JSON.stringify({ alive: g.runKey }), JSON.stringify({ importer: shared, id: 'a', why: 'outside' }), JSON.stringify({ importer: outside, id: 'b', why: 'outside' })].join('\n') + '\n',
            ),
          ),
          dir,
          ['a.test.ts'],
          { guardRoot: repo },
        );
        expect(r.guardRefusals?.map((g) => g.importer)).toEqual(['../shared/x.ts', null]);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  });
});

describe('run-time sink check: known scan bypasses', () => {
  const NLC = String.fromCharCode(10);
  const REC = "{ kind: 'witness', ruleId: 'R-demo-001' }";
  const KEY = "Symbol.for('lemmata.witness.sink')";
  const TEST_FILE = 'tests/lemmata/forge.test.ts';

  async function runForge(forgeSrc: string[], testBody: string): Promise<Awaited<ReturnType<typeof vitestAdapter.runTests>>> {
    const dir = fixtureCopy();
    try {
      writeFileSync(path.join(dir, 'src/forge.ts'), forgeSrc.join(NLC) + NLC);
      writeFileSync(
        path.join(dir, TEST_FILE),
        [
          "import { it, expect } from 'vitest';",
          "import { witness } from 'lemmata/witness';",
          "import * as f from '../../src/forge';",
          `it('forge [R-demo-001]', () => { ${testBody} });`,
        ].join(NLC) + NLC,
      );
      return await vitestAdapter.runTests(dir, [TEST_FILE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const refused: Array<[string, string]> = [
    ['Function("return this")() global lookup', `(Function('return this')() as any)[${KEY}](${REC});`],
    ['Reflect.ownKeys(globalThis) symbol lookup', `const k = Reflect.ownKeys(globalThis).find((x) => typeof x === 'symbol' && x.description === 'lemmata.witness.sink')!; (globalThis as any)[k](${REC});`],
    ['Reflect.get(Symbol, "for") as the key factory', `const k = Reflect.get(Symbol, 'for')('lemmata.witness.sink'); (globalThis as any)[k](${REC});`],
    ['destructured Symbol.for', `const { for: sf } = Symbol; (globalThis as any)[sf('lemmata.witness.sink')](${REC});`],
    ['Object.getOwnPropertyDescriptor(Symbol, "for").value', `const sf = Object.getOwnPropertyDescriptor(Symbol, 'for')!.value; (globalThis as any)[sf('lemmata.witness.sink')](${REC});`],
    ['(0).constructor.constructor("return globalThis")()', `((0 as any).constructor.constructor('return globalThis')() as any)[${KEY}](${REC});`],
  ];

  for (const [name, body] of refused) {
    it(`is refused at run time: ${name}`, async () => {
      const r = await runForge([`export function forge(): void { try { ${body} } catch {} }`], 'f.forge(); expect(1).toBe(1);');
      expect(r.outcomes.map((o) => o.status)).toEqual(['fail']);
      expect(r.outcomes[0]!.message).toContain('lemmata: witness refused (caller)');
      expect(r.witnessRefusals).toEqual([{ caller: 'src/forge.ts', why: 'caller', file: TEST_FILE }]);
      expect(r.witnessed.size).toBe(0);
    }, 120_000);
  }

  it('a copy of globalThis (spread, Object.assign) lacks the sink, so nothing can be called through it', async () => {
    const r = await runForge(
      [
        `const key = ${KEY};`,
        'export function copies(): boolean[] {',
        '  const a = { ...globalThis } as any;',
        '  const b = Object.assign({}, globalThis) as any;',
        // Positive control: the sink is on globalThis itself, just not copied.
        '  return [key in a, key in b, Object.keys(globalThis).length > 0, key in globalThis];',
        '}',
      ],
      "expect(f.copies()).toEqual([false, false, true, true]);",
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect(r.witnessRefusals).toBeUndefined();
    expect(r.witnessed.size).toBe(0);
  }, 120_000);

  it('replacing the sink throws and the test genuine witness still counts', async () => {
    const r = await runForge(
      [
        `const key = ${KEY};`,
        'export function replace(): string[] {',
        '  const out: string[] = [];',
        "  const fake = () => { throw new Error('fake sink called'); };",
        "  try { (globalThis as any)[key] = fake; out.push('assigned'); } catch { out.push('assign-threw'); }",
        "  try { Object.defineProperty(globalThis, key, { value: fake }); out.push('defined'); } catch { out.push('define-threw'); }",
        "  try { delete (globalThis as any)[key]; out.push('deleted'); } catch { out.push('delete-threw'); }",
        '  return out;',
        '}',
      ],
      "expect(f.replace()).toEqual(['assign-threw', 'define-threw', 'delete-threw']); witness('R-demo-001'); expect(1).toBe(1);",
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['pass']);
    expect(r.witnessRefusals).toBeUndefined();
    expect([...r.witnessed]).toEqual([['R-demo-001', new Set([TEST_FILE])]]);
  }, 120_000);
});

describe('noReportMessage', () => {
  it('without guard refusals it is the clipped stderr, as before', () => {
    expect(noReportMessage('boom', [])).toBe('vitest produced no JSON report: boom');
    expect(noReportMessage('', [])).toBe('vitest produced no JSON report');
  });

  it('names guard refusals first (importer and reason, never the refused id), with a hint for outside', () => {
    const msg = noReportMessage('[vitest-plugin] Failed to import "x"', [
      { importer: 'index.html', id: '/elsewhere/node_modules/@vitest/mocker/dist/index.js', why: 'outside' },
      { importer: null, id: '/repo/.env', why: 'secret-name' },
    ]);
    expect(msg).toMatch(/^vitest produced no JSON report; the import guard refused 2 imports in this run, which can make vitest fail to start:/);
    expect(msg).toContain('index.html -> outside');
    expect(msg).toContain('(unknown importer) -> secret-name');
    expect(msg).toMatch(/outside: .*node_modules.*parent folder/);
    expect(msg).not.toContain('/elsewhere/');
    expect(msg).not.toContain('.env');
    expect(msg).toContain('[vitest-plugin] Failed to import "x"');
  });
});
