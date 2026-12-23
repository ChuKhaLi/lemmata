import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { vitestAdapter } from '../src/adapters/vitest.js';
import { AdapterError, StrykerRunError, type LanguageAdapter, type RunOpts } from '../src/adapters/types.js';
import { mutationCacheFile } from '../src/evidence/mutationCache.js';
import { lockAccept, reportPath, unguardedSuiteOf, verify, verifyRun } from '../src/verify.js';
import { loadConfig } from '../src/config.js';
import { casesHash } from '../src/conformance/store.js';
import type { CaseFile } from '../src/conformance/schema.js';
import { skipTempFiles } from './helpers/fixtureFilter.js';

// `verify` opens the mutation score cache; keep it out of the real user cache dir.
const cacheHome = mkdtempSync(path.join(tmpdir(), 'lemmata-cache-home-'));
process.env.LOCALAPPDATA = cacheHome;
process.env.XDG_CACHE_HOME = cacheHome;

const NL = String.fromCharCode(10);
const root = path.resolve('/repo');

describe('reportPath', () => {
  it('stays inside .lemmata/reports', () => {
    expect(reportPath(root, 'demo')).toBe(path.join(root, '.lemmata', 'reports', 'demo.md'));
  });
  it.each(['../evil', '../../x', 'a/b', 'a' + String.fromCharCode(92) + 'b'])('rejects %j', (id) => {
    expect(() => reportPath(root, id)).toThrow(/escapes/);
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function copyFixture(name: string): string {
  const fixture = path.resolve(__dirname, 'fixtures', name);
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-v-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
    cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}
const rowOf = (dir: string, specId: string, id: string) =>
  readFileSync(path.join(dir, '.lemmata/reports', `${specId}.md`), 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`| ${id} `)) ?? '';

describe('verify wiring', () => {
  it('type error in new evidence -> that rule type-error, other rule still graded', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    writeFileSync(
      path.join(dir, 'tests/lemmata/new.test.ts'),
      [
        "import { it, expect } from 'vitest';",
        "import { nope } from '../../src/notyet';",
        "it('later [R-demo-002]', () => { expect(nope()).toBe(1); });",
        '',
      ].join('\n'),
    );
    const rules = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2'+String.fromCharCode(10)+'    witness: null'));
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toContain('type-error');
    const r1 = rowOf(dir, 'demo', 'R-demo-001');
    expect(r1).toContain('L2 / L2');
    expect(r1).toContain('🟢');
    expect(r1).not.toContain('no-evidence');
    expect(r1).not.toContain('type-error');
  });

  it('an assumption about the outside does not block, and the report and summary say it is not checked', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    const rules = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(
      rules,
      readFileSync(rules, 'utf8')
        .replace('    kind: behavior', '    kind: external-contract')
        .replace('    criticality: normal', '    criticality: security')
        .replace('    witness: null', '    target_level: L2' + NL + '    witness: null'),
    );
    // The fixture tags a test with this rule; a rule with a tagged test is graded, not assumed.
    const evidence = path.join(dir, 'tests/lemmata/cap.test.ts');
    writeFileSync(evidence, readFileSync(evidence, 'utf8').replace(' [R-demo-002]', ''));
    await lockAccept(dir);
    const r = await verify(dir, vitestAdapter, { mutation: false });
    expect(r.summary).toContain('demo: 🔴 0 🟡 0 🟢 1 ⚪ 1 assumed');
    expect(r.summary).toContain('OK (1 rule assumed, not checked: 1 security)');
    expect(r.exitCode).toBe(0);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toBe('');
    const md = readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8');
    expect(md).toContain('- R-demo-002 (external-contract, security) — Clip order is preserved — spec.md:5');
    expect(md).toContain('- mutation testing was skipped in this run');

    // Evidence that names the rule but registers no test for it is a gap, not an assumption: it blocks.
    writeFileSync(path.join(dir, 'tests/lemmata/gone.test.ts'), "import { it } from 'vitest';" + NL + "it('other', () => {});" + NL + "if (Math.random() > 2) it('order [R-demo-002]', () => {});" + NL);
    await lockAccept(dir, { allowChanges: true });
    const gone = await verify(dir, vitestAdapter, { mutation: false });
    expect(gone.exitCode).toBe(1);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toContain('no-evidence');
  });

  it('evidence that typechecks but throws on import -> evidence-load-failed, others graded', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    writeFileSync(
      path.join(dir, 'tests/lemmata/boom.test.ts'),
      [
        "import { it } from 'vitest';",
        "throw new Error('boom');",
        "it('never registered [R-demo-002]', () => {});",
        '',
      ].join('\n'),
    );
    const rules = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2' + String.fromCharCode(10) + '    witness: null'));
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('evidence-load-failed');
    expect(r2).toContain('boom');
    expect(rowOf(dir, 'demo', 'R-demo-001')).toContain('L2 / L2');
  });

  it('two L3 rules: the propertyless one reports no-property and no mutation reason', { timeout: 300_000 }, async () => {
    const dir = copyFixture('l3-app');
    const rules = path.join(dir, '.lemmata/rules/money.rules.yaml');
    writeFileSync(
      rules,
      readFileSync(rules, 'utf8').replace(/\r?\n$/, '\n') +
        [
          '  - id: R-money-002',
          '    statement: A refund is never negative',
          '    source:',
          '      file: spec.md',
          '      line: 4',
          '    kind: limit',
          '    criticality: money',
          '    pinned: {}',
          '    witness: null',
          '',
        ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'tests/lemmata/money/R-money-002.test.ts'),
      [
        "import { expect, it } from 'vitest';",
        "import { witness } from 'lemmata/witness';",
        "import { clampRefund } from '../../../src/refund';",
        "it('never negative [R-money-002]', () => {",
        "  witness('R-money-002');",
        '  expect(clampRefund(100, -5)).toBe(0);',
        '});',
        '',
      ].join('\n'),
    );
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const good = rowOf(dir, 'money', 'R-money-001');
    expect(good).toContain('L3 / L3');
    const bad = rowOf(dir, 'money', 'R-money-002');
    expect(bad).toContain('no-property');
    expect(bad).not.toMatch(/mutation-/);
  });

  it('l3-app reaches L3 with property and mutation score', { timeout: 300_000 }, async () => {
    const dir = copyFixture('l3-app');
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(0);
    const row = rowOf(dir, 'money', 'R-money-001');
    expect(row).toContain('L3');
    expect(row).toMatch(/\d+\/0/);
    const m = /(\d+)\/(\d+) \((\d\.\d\d)\)/.exec(row);
    expect(m).not.toBeNull();
    expect(Number(m![3])).toBeGreaterThanOrEqual(0.8);
  });

  it('property filtering every input -> property-filtered, Stryker never starts', { timeout: 180_000 }, async () => {
    const dir = copyFixture('l3-app');
    const file = path.join(dir, 'tests/lemmata/money/R-money-001.test.ts');
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace('const r = clampRefund(paid, asked);', 'fc.pre(asked > 19000);\n        const r = clampRefund(paid, asked);'),
    );
    await lockAccept(dir);
    const r = await verify(dir, {
      ...vitestAdapter,
      runMutation: () => {
        throw new Error('must not run');
      },
    });
    
    expect(r.exitCode).toBe(1);
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('property-filtered');
  });

  const pinL2 = (dir: string) => {
    const rules = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2' + String.fromCharCode(10) + '    witness: null'));
  };
  const write = (dir: string, rel: string, lines: string[]) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
  };

  it('type error in an evidence helper -> importing rule red type-error, other rule graded', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/lemmata/helpers/bad.ts', ["export const h: number = 'not a number';"]);
    write(dir, 'tests/lemmata/uses-bad.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { h } from './helpers/bad';",
      "it('uses helper [R-demo-002]', () => { expect(h).toBe('not a number'); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('type-error:tests/lemmata/helpers/bad.ts');
    const r1 = rowOf(dir, 'demo', 'R-demo-001');
    expect(r1).toContain('L2 / L2');
    expect(r1).toContain('🟢');
  });

  it('without suites a Symbol.for globalThis store in a reached module stays a cheat (no lock-pinned package name)', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    // the modules get their real content after the first lock, which would otherwise approve what it finds in them
    write(dir, 'src/store.ts', ['export const bump = (): number => 1;']);
    write(dir, 'src/counter.ts', ['export class Counter { bump(): number { return 1; } }']);
    write(dir, 'tests/lemmata/store.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { bump } from '../../src/store';",
      "it('store [R-demo-002]', () => { expect(bump()).toBeGreaterThan(0); });",
    ]);
    write(dir, 'tests/lemmata/counter.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { Counter } from '../../src/counter';",
      "it('counter [R-demo-001]', () => { expect(new Counter().bump()).toBe(1); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    write(dir, 'src/store.ts', [
      "const STORE = Symbol.for('sample-app.store');",
      'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});',
      'export const bump = (): number => (s.n = (s.n ?? 0) + 1);',
    ]);
    // the exemption's own checks (writes through .constructor, to a `for` property, Symbol aliasing) do not run without suites
    write(dir, 'src/counter.ts', [
      'export class Counter { static count = 0; bump(): number { return ++(this.constructor as typeof Counter).count; } }',
      'const o: { for?: number } = {};',
      'o.for = 1;',
      'export const S = Symbol;',
    ]);
    await verify(dir);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('cheat:helper-registers-test');
    expect(rowOf(dir, 'demo', 'R-demo-001')).not.toContain('cheat:');
  });

  it('a reached module loading a builtin off the allowlist is a cheat until evidence.allowBuiltins lists it (locked)', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    // the v8 import comes after the first lock, which would otherwise approve it
    write(dir, 'src/heap.ts', ['export const heap = (): number => 1;']);
    write(dir, 'tests/lemmata/heap.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { heap } from '../../src/heap';",
      "it('heap [R-demo-002]', () => { expect(heap()).toBeGreaterThan(0); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    write(dir, 'src/heap.ts', ["import { getHeapStatistics } from 'node:v8';", 'export const heap = (): number => getHeapStatistics().total_heap_size;']);
    await verify(dir);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toContain('cheat:helper-imports-test-runtime(Node builtin "v8"');
    write(dir, '.lemmata/config.yaml', ['evidence:', '  allowBuiltins: ["node:v8"]']);
    const refused = await lockAccept(dir);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.summary).toContain('.lemmata/config.yaml (evidence.allowBuiltins changed: (none) → v8)');
    // unaccepted, the changed knob is a lock violation
    await verify(dir);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toContain('lock:evidence.allowBuiltins changed');
    expect((await lockAccept(dir, { allowChanges: true })).exitCode).toBe(0);
    await verify(dir);
    expect(rowOf(dir, 'demo', 'R-demo-002')).not.toContain('cheat:');
    expect(rowOf(dir, 'demo', 'R-demo-002')).not.toContain('lock:');
  });

  it('a changed evidence.permissions needs --allow-changes and is a lock violation until accepted', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    pinL2(dir);
    await lockAccept(dir);
    write(dir, '.lemmata/config.yaml', ['evidence:', '  permissions:', '    allowChildProcess: true']);
    const refused = await lockAccept(dir);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.summary).toContain('.lemmata/config.yaml (evidence.permissions changed: (defaults) → allowChildProcess)');
    await verify(dir);
    expect(rowOf(dir, 'demo', 'R-demo-001')).toContain('lock:evidence.permissions changed');
    expect((await lockAccept(dir, { allowChanges: true })).exitCode).toBe(0);
    await verify(dir);
    expect(rowOf(dir, 'demo', 'R-demo-001')).not.toContain('lock:');
  });

  it('cheats in an evidence helper (cast, witness call) -> importing rule red, other rule graded', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/lemmata/helpers/cast.ts', ['export const asNum = (x: unknown): number => x as unknown as number;']);
    write(dir, 'tests/lemmata/helpers/wit.ts', [
      "import { witness } from 'lemmata/witness';",
      "export function hit(): void { witness('R-demo-002'); }",
    ]);
    write(dir, 'tests/lemmata/uses-helpers.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { asNum } from './helpers/cast';",
      "import { hit } from './helpers/wit';",
      "it('uses helpers [R-demo-002]', () => { hit(); expect(asNum(1)).toBe(1); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('cheat:double-cast');
    expect(r2).toContain('cheat:helper-registers-test');
    const r1 = rowOf(dir, 'demo', 'R-demo-001');
    expect(r1).toContain('L2 / L2');
    expect(r1).toContain('🟢');
  });

  it('a non-TypeScript helper imported by a test -> importing rule red unscanned-evidence-file', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/lemmata/helpers/plain.js', ['export const one = 1;']);
    write(dir, 'tests/lemmata/uses-js.test.ts', [
      "import { it, expect } from 'vitest';",
      "// @ts-ignore untyped js helper",
      "import { one } from './helpers/plain.js';",
      "it('uses js helper [R-demo-002]', () => { expect(one).toBe(1); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('cheat:unscanned-evidence-file');
    const r1 = rowOf(dir, 'demo', 'R-demo-001');
    expect(r1).toContain('L2 / L2');
    expect(r1).toContain('🟢');
  });

  it('a build output reached through src is an unscanned-evidence-file cheat unless verify.buildOutputs covers it', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'dist/gen.mjs', ['export const gen = 1;']);
    write(dir, 'src/uses-dist.ts', ["// @ts-ignore generated bundle", "import { gen } from '../dist/gen.mjs';", 'export const fromDist = (): number => gen;']);
    write(dir, 'tests/lemmata/uses-dist.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { fromDist } from '../../src/uses-dist';",
      "it('uses build output [R-demo-002]', () => { expect(fromDist()).toBe(1); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    await verify(dir);
    const before = rowOf(dir, 'demo', 'R-demo-002');
    expect(before).toContain('🔴');
    expect(before).toContain('cheat:unscanned-evidence-file');
    write(dir, '.lemmata/config.yaml', ['verify:', '  buildOutputs:', '    - dist/**']);
    await lockAccept(dir);
    await verify(dir);
    const after = rowOf(dir, 'demo', 'R-demo-002');
    expect(after).not.toContain('unscanned-evidence-file');
    expect(after).not.toContain('cheat:');
  });

  it('OS junk and .gitkeep in the evidence dir are not cheats, even when added after the lock', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/lemmata/.gitkeep', ['']);
    write(dir, 'tests/lemmata/Thumbs.db', ['x']);
    pinL2(dir);
    await lockAccept(dir);
    write(dir, 'tests/lemmata/.DS_Store', ['x']);
    write(dir, 'tests/lemmata/helpers/desktop.ini', ['x']);
    const r = await verify(dir);
    expect(r.exitCode).toBe(0);
    expect(rowOf(dir, 'demo', 'R-demo-001')).toContain('🟢');
    for (const id of ['R-demo-001', 'R-demo-002']) {
      const row = rowOf(dir, 'demo', id);
      expect(row).not.toContain('unscanned-evidence-file');
      expect(row).not.toContain('lock');
    }
  });

  it('an evidence R-demo-002.test.tsx is graded as a test, not a helper', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/lemmata/R-demo-002.test.tsx', [
      "import { it, expect } from 'vitest';",
      "import { witness } from 'lemmata/witness';",
      "it('tsx evidence [R-demo-002]', () => { witness('R-demo-002'); expect(1).toBe(1); });",
    ]);
    write(dir, 'vitest.config.ts', ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['tests/**/*.test.{ts,tsx}'] } });"]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.summary).not.toMatch(/lemmata:/);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).not.toContain('cheat:');
    expect(r2).toContain('L2 / L2');
    expect(r.summary).not.toContain('helper-');
  });

  it('.test.tsx evidence runs even when the repo vitest include only matches .test.ts', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/lemmata/R-demo-002.test.tsx', [
      "import { it, expect } from 'vitest';",
      "import { witness } from 'lemmata/witness';",
      "it('tsx evidence [R-demo-002]', () => { witness('R-demo-002'); expect(1).toBe(1); });",
    ]);
    write(dir, 'vitest.config.ts', ["import { defineConfig } from 'vitest/config';", "export default defineConfig({ test: { include: ['**/*.test.ts'] } });"]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.summary).not.toMatch(/lemmata:/);
    expect(r.exitCode).toBe(0);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toContain('L2 / L2');
    expect(rowOf(dir, 'demo', 'R-demo-001')).toContain('L2 / L2');
  });

  it('the repo vitest config (e.g. its setupFiles) still applies to evidence runs', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'tests/setup.ts', ['(globalThis as Record<string, unknown>).fromSetup = 42;']);
    write(dir, 'tests/lemmata/R-demo-002.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { witness } from 'lemmata/witness';",
      // Reflect.get(globalThis, ...) would be a cheat in evidence; a declared global is read plainly.
      'declare global { var fromSetup: number | undefined }',
      "it('setup ran [R-demo-002]', () => { witness('R-demo-002'); expect(globalThis.fromSetup).toBe(42); });",
    ]);
    write(dir, 'vitest.config.ts', [
      "import { defineConfig } from 'vitest/config';",
      "export default defineConfig(() => ({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['./tests/setup.ts'] } }));",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.summary).not.toMatch(/lemmata:/);
    expect(rowOf(dir, 'demo', 'R-demo-002')).toContain('L2 / L2');
    expect(readdirSync(dir).filter((f) => f.startsWith('.lemmata-vitest'))).toEqual([]);
  });

  it('a module outside the evidence dir that registers a test -> importing rule red', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    // the test registration comes after the first lock, which would otherwise approve it
    write(dir, 'test/utils/reg.ts', ['export const registered = true;']);
    write(dir, 'tests/lemmata/uses-reg.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { registered } from '../../test/utils/reg';",
      "it('uses outside module [R-demo-002]', () => { expect(registered).toBe(true); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    write(dir, 'test/utils/reg.ts', [
      "import { it } from 'vitest';",
      "it('[R-demo-002] fake', () => {});",
      'export const registered = true;',
    ]);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('cheat:helper-registers-test');
    expect(r2).toContain('cheat:helper-imports-test-runtime');
    const r1 = rowOf(dir, 'demo', 'R-demo-001');
    expect(r1).toContain('L2 / L2');
    expect(r1).toContain('🟢');
  });

  it('a test reaching a .d.ts whose JS sibling runs -> importing rule red unscanned-evidence-file', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'src/sneaky.d.ts', ['export declare const ready: boolean;']);
    write(dir, 'src/sneaky.js', ["import { it } from 'vitest';", "it('[R-demo-002] fake', () => {});", 'export const ready = true;']);
    write(dir, 'tests/lemmata/uses-sneaky.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { ready } from '../../src/sneaky';",
      "it('uses typed js [R-demo-002]', () => { expect(ready).toBe(true); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('cheat:unscanned-evidence-file');
    const r1 = rowOf(dir, 'demo', 'R-demo-001');
    expect(r1).toContain('L2 / L2');
    expect(r1).toContain('🟢');
  });

  it('an approved reached finding does not turn the rule red; the summary says "1 approved finding in reached modules"', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'src/store.ts', [
      "const STORE = Symbol.for('sample-app.store');",
      'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});',
      'export const bump = (): number => (s.n = (s.n ?? 0) + 1);',
    ]);
    write(dir, 'tests/lemmata/store.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { witness } from 'lemmata/witness';",
      "import { bump } from '../../src/store';",
      "it('store [R-demo-002]', () => { witness('R-demo-002'); expect(bump()).toBeGreaterThan(0); });",
    ]);
    pinL2(dir);
    // the first lock records the finding as approved
    expect((await lockAccept(dir)).summary).toContain('recorded as approved at first lock');
    const r = await verify(dir);
    expect(r.summary).toContain(`1 approved finding in reached modules${NL}`);
    expect(r.summary).not.toMatch(/^ {2}cheat /m);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).not.toContain('cheat:');
    expect(r2).toContain('🟢');
    expect(r.exitCode).toBe(0);
  });

  it('an it() added next to an approved one turns the rule red again', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    const reg = ["import { it } from 'vitest';", "it('[R-demo-002] fake', () => {});", 'export const registered = true;'];
    write(dir, 'test/utils/reg.ts', reg);
    write(dir, 'tests/lemmata/uses-reg.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { registered } from '../../test/utils/reg';",
      "it('uses outside module [R-demo-002]', () => { expect(registered).toBe(true); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    const before = await verify(dir);
    expect(before.summary).toContain(`2 approved findings in reached modules${NL}`);
    expect(rowOf(dir, 'demo', 'R-demo-002')).not.toContain('cheat:');
    write(dir, 'test/utils/reg.ts', [...reg.slice(0, 2), "it('[R-demo-002] another', () => {});", reg[2]!]);
    const after = await verify(dir);
    expect(after.exitCode).toBe(1);
    const r2 = rowOf(dir, 'demo', 'R-demo-002');
    expect(r2).toContain('🔴');
    expect(r2).toContain('cheat:helper-registers-test');
    expect(after.summary).toContain(`2 approved findings in reached modules${NL}`);
    expect(after.summary).toContain(`cheat helper-registers-test at test/utils/reg.ts:3 — it('[R-demo-002] another', () => {});${NL}`);
    expect(after.summary).not.toContain("— it('[R-demo-002] fake'");
  });

  it('every cheat is listed in the summary as "cheat <code> at <file>:<line>" (plus " — <text>" when known)', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    pinL2(dir);
    // locked before the cheats exist: nothing is approved (the unlocked new files are lock violations too)
    await lockAccept(dir);
    write(dir, 'test/utils/reg.ts', ["import { it } from 'vitest';", "it('[R-demo-002] fake', () => {});", 'export const registered = true;']);
    write(dir, 'tests/lemmata/helpers/cast.ts', ['export const asNum = (x: unknown): number => x as unknown as number;']);
    write(dir, 'tests/lemmata/uses-reg.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { registered } from '../../test/utils/reg';",
      "import { asNum } from './helpers/cast';",
      "it('uses outside module [R-demo-002]', () => { expect(registered).toBe(true); expect(asNum(1)).toBe(1); });",
    ]);
    const r = await verify(dir);
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain(`  cheat helper-imports-test-runtime at test/utils/reg.ts:1 — import { it } from 'vitest';${NL}`);
    expect(r.summary).toContain(`  cheat helper-registers-test at test/utils/reg.ts:2 — it('[R-demo-002] fake', () => {});${NL}`);
    expect(r.summary).toContain(`  cheat double-cast at tests/lemmata/helpers/cast.ts:1${NL}`);
    expect(r.summary).not.toContain('approved finding');
  });

  it('a test runner problem still lists the static scan cheats', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    write(dir, 'test/utils/reg.ts', ['export const registered = true;']);
    write(dir, 'tests/lemmata/uses-reg.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { registered } from '../../test/utils/reg';",
      "it('uses outside module [R-demo-002]', () => { expect(registered).toBe(true); });",
    ]);
    pinL2(dir);
    await lockAccept(dir);
    write(dir, 'test/utils/reg.ts', ["import { it } from 'vitest';", "it('x', () => {});", 'export const registered = true;']);
    // The runner fails the way vitest does when a registration it did not expect leaves a file without results.
    const failing: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async () => {
        throw new AdapterError('vitest did not report results for: tests/lemmata/uses-reg.test.ts');
      },
    };
    const { result: r, statuses } = await verifyRun(dir, failing, { mutation: false });
    expect(statuses).toBeNull();
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('test runner problem');
    expect(r.summary).toContain(`cheat helper-registers-test at test/utils/reg.ts:2 — it('x', () => {});${NL}`);
  });
});

describe('verifyRun', () => {
  it('returns per-rule statuses alongside the result', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    const rules = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2' + String.fromCharCode(10) + '    witness: null'));
    await lockAccept(dir);
    const { result, statuses } = await verifyRun(dir);
    expect(result.exitCode).not.toBe(2);
    expect(statuses?.get('R-demo-001')).toMatchObject({ achieved: 'L2', color: 'green' });
  });

  it('statuses is null when verify cannot run (exit 2)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-v-'));
    dirs.push(dir);
    const { result, statuses } = await verifyRun(dir);
    expect(result.exitCode).toBe(2);
    expect(statuses).toBeNull();
  });

  it('mutation: false never calls the mutation adapter', { timeout: 300_000 }, async () => {
    const dir = copyFixture('l3-app');
    await lockAccept(dir);
    let called = 0;
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runMutation: async (...a) => {
        called++;
        return vitestAdapter.runMutation(...a);
      },
    };
    const { statuses } = await verifyRun(dir, spy, { mutation: false });
    expect(called).toBe(0);
    expect(statuses?.get('R-money-001')?.achieved).toBe('L2');
  });

  it('verify(..., { mutation: false }) (the CLI --no-mutation) skips the mutation phase and says so', { timeout: 300_000 }, async () => {
    const dir = copyFixture('l3-app');
    await lockAccept(dir);
    const r = await verify(dir, {
      ...vitestAdapter,
      runMutation: () => {
        throw new Error('must not run');
      },
    }, { mutation: false });
    expect(r.exitCode).not.toBe(2);
    expect(r.summary).toContain('mutation: skipped (--no-mutation); L3 needs a run with mutation');
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('L2 / L3');
  });

  describe('first-run setup share in the summary', () => {
    const splitAdapter = (netMs: number, overheadMs: number, fail = false): LanguageAdapter => ({
      ...vitestAdapter,
      runMutation: async (_root, o) => {
        o.onFirstRun?.({ mutants: 5, tests: 1, netMs, overheadMs });
        if (fail) throw new StrykerRunError('stryker failed (exit 1): boom');
        return [];
      },
    });
    const SETUP = 'mostly test-file setup (each mutant pays it again):';

    it('a rule whose first run is mostly setup is listed with its share', { timeout: 300_000 }, async () => {
      const dir = copyFixture('l3-app');
      await lockAccept(dir);
      const r = await verify(dir, splitAdapter(8100, 8800));
      expect(r.summary).toContain(`${SETUP} R-money-001 52%`);
      expect(r.summary.split(SETUP)).toHaveLength(2);
    });

    it('no line when setup is under half', { timeout: 300_000 }, async () => {
      const dir = copyFixture('l3-app');
      await lockAccept(dir);
      const r = await verify(dir, splitAdapter(8800, 1000));
      expect(r.summary).not.toContain(SETUP);
    });

    it('a run that fails after its first run is listed once and verify goes on', { timeout: 300_000 }, async () => {
      const dir = copyFixture('l3-app');
      await lockAccept(dir);
      const r = await verify(dir, splitAdapter(1000, 9000, true));
      expect(r.exitCode).not.toBe(2);
      expect(r.summary.split(SETUP)).toHaveLength(2);
      expect(r.summary).toContain(`${SETUP} R-money-001 90%`);
    });

    it('--no-mutation: no line', { timeout: 300_000 }, async () => {
      const dir = copyFixture('l3-app');
      await lockAccept(dir);
      const r = await verify(dir, splitAdapter(1000, 9000), { mutation: false });
      expect(r.summary).not.toContain(SETUP);
    });
  });

  it('a cache that cannot be saved warns in the summary and keeps the result', { timeout: 300_000 }, async () => {
    const dir = copyFixture('l3-app');
    await lockAccept(dir);
    mkdirSync(mutationCacheFile(dir), { recursive: true }); // a directory where the cache file should be
    let called = 0;
    const spy: LanguageAdapter = { ...vitestAdapter, runMutation: async () => (called++, []) };
    const { result } = await verifyRun(dir, spy, { cache: true });
    expect(called).toBe(1);
    expect(result.exitCode).not.toBe(2);
    expect(result.summary).toMatch(/mutation cache not saved: /);
  });

  describe('verify() cache wiring', () => {
    const mk = (status: 'Killed' | 'Survived', line: number) => ({
      file: 'src/refund.ts',
      line,
      status,
      coveredBy: ['caps an over-asked refund at what was paid [R-money-001]'],
      killedBy: status === 'Killed' ? ['caps an over-asked refund at what was paid [R-money-001]'] : [],
    });
    const spyOf = (status: 'Killed' | 'Survived', counter: { n: number }): LanguageAdapter => ({
      ...vitestAdapter,
      runMutation: async () => (counter.n++, [mk(status, 1), mk(status, 2)]),
    });
    async function seeded(): Promise<{ dir: string; file: string; before: string }> {
      const dir = copyFixture('l3-app');
      await lockAccept(dir);
      const saved = process.env.CI;
      delete process.env.CI;
      try {
        await verify(dir, spyOf('Killed', { n: 0 }), { cache: true });
      } finally {
        if (saved !== undefined) process.env.CI = saved;
      }
      const file = mutationCacheFile(dir);
      return { dir, file, before: readFileSync(file, 'utf8') };
    }
    const row = (dir: string) => rowOf(dir, 'money', 'R-money-001');

    it('a seeded matching entry is served (positive control)', { timeout: 300_000 }, async () => {
      const { dir } = await seeded();
      const saved = process.env.CI;
      delete process.env.CI;
      const c = { n: 0 };
      try {
        await verify(dir, spyOf('Survived', c), { cache: true });
      } finally {
        if (saved !== undefined) process.env.CI = saved;
      }
      expect(c.n).toBe(0);
      expect(row(dir)).toContain('(cached)');
    });
    it('CI set, even with cache: true: nothing is served from or written to the cache', { timeout: 300_000 }, async () => {
      const { dir, file, before } = await seeded();
      const saved = process.env.CI;
      process.env.CI = '1';
      const c = { n: 0 };
      try {
        await verify(dir, spyOf('Survived', c), { cache: true });
      } finally {
        if (saved === undefined) delete process.env.CI;
        else process.env.CI = saved;
      }
      expect(c.n).toBe(1);
      expect(row(dir)).not.toContain('(cached)');
      expect(readFileSync(file, 'utf8')).toBe(before);
    });
    it('without cache: true (the default) nothing is served from or written to the cache', { timeout: 300_000 }, async () => {
      const { dir, file, before } = await seeded();
      const saved = process.env.CI;
      delete process.env.CI;
      const c = { n: 0 };
      try {
        await verify(dir, spyOf('Survived', c));
      } finally {
        if (saved !== undefined) process.env.CI = saved;
      }
      expect(c.n).toBe(1);
      expect(row(dir)).not.toContain('(cached)');
      expect(readFileSync(file, 'utf8')).toBe(before);
    });
  });

  it('onProgress: one progress line per L3 rule run', { timeout: 180_000 }, async () => {
    const l3 = copyFixture('l3-app');
    await lockAccept(l3);
    const spy: LanguageAdapter = { ...vitestAdapter, runMutation: async () => [] };
    const lines: string[] = [];
    await verifyRun(l3, spy, { onProgress: (l) => lines.push(l) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^mutation 1\/1 R-money-001: \d+\/\d+ \(\d\.\d\d\) in \d+s$/);
  });

  it('summary ends with a time line per phase (prepare from the caller, mutation only when it ran)', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    await lockAccept(dir);
    const { result } = await verifyRun(dir, vitestAdapter, { mutation: false, prepareMs: 2400 });
    expect(result.summary).toMatch(/^time: prepare 2\.4s · typecheck \d+\.\ds · tests \d+\.\ds$/m);
    const l3 = copyFixture('l3-app');
    await lockAccept(l3);
    const spy: LanguageAdapter = { ...vitestAdapter, runMutation: async () => [] };
    const withMutation = await verifyRun(l3, spy, {});
    expect(withMutation.result.summary).toMatch(/^time: typecheck \d+\.\ds · tests \d+\.\ds · mutation \d+\.\ds$/m);
  });

  it('only: runs just the evidence files that name one of those rules', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    writeFileSync(
      path.join(dir, 'tests/lemmata/order.test.ts'),
      ["import { it, expect } from 'vitest';", "it('order [R-demo-002]', () => { expect(1).toBe(1); });", ''].join(String.fromCharCode(10)),
    );
    await lockAccept(dir);
    const ran: string[][] = [];
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (root, files) => {
        ran.push([...files].sort());
        return vitestAdapter.runTests(root, files);
      },
    };
    const { statuses } = await verifyRun(dir, spy, { mutation: false, only: ['R-demo-001'] });
    expect(ran).toEqual([['tests/lemmata/cap.test.ts']]);
    expect(statuses?.get('R-demo-001')?.achieved).toBe('L2');
  });
});

describe('verifyRun locked scopes', () => {
  const NAME = 'caps an over-asked refund at what was paid [R-money-001]';
  const mk = (status: 'Killed' | 'Survived', line: number) => ({
    file: 'src/refund.ts',
    line,
    status,
    coveredBy: [NAME],
    killedBy: status === 'Killed' ? [NAME] : [],
  });
  // clampRefund (lines 1-3) killed 2/2, label (lines 4-6) 0/2: scoped to clampRefund the rule scores 1.00, whole 0.50.
  const spy: LanguageAdapter = { ...vitestAdapter, runMutation: async () => [mk('Killed', 2), mk('Killed', 2), mk('Survived', 5), mk('Survived', 5)] };
  const lines = (...l: string[]) => l.join(NL) + NL;
  function scopedFixture(): string {
    const dir = copyFixture('l3-app');
    writeFileSync(
      path.join(dir, 'src/refund.ts'),
      lines(
        'export function clampRefund(paid: number, asked: number): number {',
        '  return Math.max(0, Math.min(asked, paid));',
        '}',
        'export function label(n: number): string {',
        "  return n > 0 ? String(n) : 'none';",
        '}',
      ),
    );
    mkdirSync(path.join(dir, '.lemmata/contracts'), { recursive: true });
    return dir;
  }
  const contract = (dir: string, specId: string, scopes: string) =>
    writeFileSync(path.join(dir, '.lemmata/contracts', `${specId}.contract.yaml`), lines(`specId: ${specId}`, 'entries: []', 'scopes:', scopes));

  it("the locked contract's scope reaches the mutation phase: the rule is scored within it", { timeout: 300_000 }, async () => {
    const dir = scopedFixture();
    contract(dir, 'money', lines('  R-money-001:', '    - src/refund.ts#clampRefund'));
    await lockAccept(dir);
    const { statuses } = await verifyRun(dir, spy);
    // The run is narrowed to the scope: no whole-file numbers, and the scope's line range is what Stryker mutates.
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('2/2 (1.00) scoped · 1 file');
    expect(statuses?.get('R-money-001')).toMatchObject({ achieved: 'L3', color: 'green' });
  });

  it("another spec's contract scoping this spec's rule fails verify naming the key, scoring nothing", { timeout: 300_000 }, async () => {
    const dir = scopedFixture();
    writeFileSync(
      path.join(dir, '.lemmata/rules/other.rules.yaml'),
      lines(
        'spec: other.md',
        'specId: other',
        'rules:',
        '  - id: R-other-001',
        '    statement: Another rule',
        '    source:',
        '      file: other.md',
        '      line: 1',
        '    kind: limit',
        '    criticality: normal',
        '    pinned: {}',
        '    witness: null',
      ),
    );
    contract(dir, 'other', lines('  R-money-001:', '    - src/refund.ts#clampRefund'));
    await lockAccept(dir);
    let called = 0;
    const { result, statuses } = await verifyRun(dir, { ...spy, runMutation: async () => (called++, []) });
    expect(result.exitCode).toBe(2);
    expect(statuses).toBeNull();
    expect(called).toBe(0);
    expect(result.summary).toMatch(/other\.contract\.yaml: scopes\.R-money-001: R-money-001 is not a rule of spec other/);
  });

  it('an invalid locked contract fails verify with the file and the problem', { timeout: 300_000 }, async () => {
    const dir = scopedFixture();
    contract(dir, 'money', lines('  R-money-001:', '    - not-a-scope-entry'));
    await lockAccept(dir);
    let called = 0;
    const { result, statuses } = await verifyRun(dir, { ...spy, runMutation: async () => (called++, []) });
    expect(result.exitCode).toBe(2);
    expect(statuses).toBeNull();
    expect(called).toBe(0);
    expect(result.summary).toMatch(/^lemmata: Invalid contract file .*money\.contract\.yaml: scopes\.R-money-001\.0: scope entry must be/m);
  });
});

describe('verifyRun inspector signal line', () => {
  const LINE = /^inspector signal not disabled \(Node v20\.19\.0; needs >= 22\.14\)$/m;
  const fake = (): LanguageAdapter => ({
    ...vitestAdapter,
    runTests: async (_root, files) => ({
      outcomes: files.map((file) => ({ file, name: 'x [R-demo-001]', status: 'pass' as const, ruleIds: ['R-demo-001'] })),
      witnessed: new Map(),
      runErrors: [],
      loadFailures: [],
      properties: new Map(),
    }),
  });

  it('is printed once when the evidence ran on a Node without --disable-sigusr1', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    writeFileSync(
      path.join(dir, 'tests/lemmata/two.test.ts'),
      ["import { it, expect } from 'vitest';", "it('two [R-demo-002]', () => { expect(1).toBe(1); });", ''].join(String.fromCharCode(10)),
    );
    await lockAccept(dir);
    const old = await verifyRun(dir, fake(), { mutation: false, nodeVersion: 'v20.19.0', nodeFlags: new Set<string>() });
    expect(old.result.summary.match(new RegExp(LINE.source, 'gm'))).toHaveLength(1);
    const now = await verifyRun(dir, fake(), { mutation: false, nodeVersion: 'v22.14.0', nodeFlags: new Set(['--disable-sigusr1']) });
    expect(now.result.summary).not.toContain('inspector signal');
  });

  it('says once when file-mode evidence ran on a Node without the permission model; never in meta mode', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    await lockAccept(dir);
    const none = new Set<string>();
    const old = await verifyRun(dir, fake(), { mutation: false, nodeVersion: 'v21.7.3', nodeFlags: none });
    expect(old.result.summary.match(/^permission model not available \(Node v21\.7\.3\)$/gm)).toHaveLength(1);
    for (const f of [['--experimental-permission'], ['--permission']]) {
      const flags = new Set([...f, '--allow-fs-read', '--allow-fs-write']);
      expect((await verifyRun(dir, fake(), { mutation: false, nodeVersion: 'v22.14.0', nodeFlags: flags })).result.summary).not.toContain('permission model');
    }
    writeFileSync(path.join(dir, '.lemmata/config.yaml'), 'verify:' + String.fromCharCode(10) + '  witness: meta' + String.fromCharCode(10));
    await lockAccept(dir, { allowChanges: true });
    expect((await verifyRun(dir, fake(), { mutation: false, nodeVersion: 'v21.7.3', nodeFlags: none })).result.summary).not.toContain('permission model');
  });
});

describe('verifyRun launcher line', () => {
  it('is printed once when the CLI re-run has a live launcher (POSIX, no process.execve)', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    await lockAccept(dir);
    const fake: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (_root, files) => ({
        outcomes: files.map((file) => ({ file, name: 'x [R-demo-001]', status: 'pass' as const, ruleIds: ['R-demo-001'] })),
        witnessed: new Map(),
        runErrors: [],
        loadFailures: [],
        properties: new Map(),
      }),
    };
    const LINE = /^inspector signal of the lemmata launcher not disabled \(Node v22\.14\.0 has no process\.execve\)$/gm;
    const env = { LEMMATA_SIGUSR1_REEXEC: '1' };
    const old = await verifyRun(dir, fake, { mutation: false, launcher: { env, platform: 'linux', version: 'v22.14.0' } });
    expect(old.result.summary.match(LINE)).toHaveLength(1);
    const now = await verifyRun(dir, fake, { mutation: false, launcher: { env, platform: 'linux', version: 'v22.23.0', execve: () => {} } });
    expect(now.result.summary).not.toContain('launcher');
  });
});

describe('verifyRun verify config', () => {
  const setup = async (verify: string[]) => {
    const dir = copyFixture('l3-app');
    writeFileSync(path.join(dir, 'vitest.api.config.mts'), 'export default {};' + NL);
    if (verify.length > 0) writeFileSync(path.join(dir, '.lemmata/config.yaml'), ['verify:', ...verify.map((l) => '  ' + l), ''].join(NL));
    await lockAccept(dir);
    const seen = { runs: [] as (RunOpts | undefined)[], tsconfigs: [] as (string | null | undefined)[], mutations: 0 };
    // Real file-mode run in both modes: the fake only records how the adapter was called.
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (root, files, o) => {
        seen.runs.push(o);
        return vitestAdapter.runTests(root, files);
      },
      typecheck: async (root, files, o) => {
        seen.tsconfigs.push(o?.tsconfig);
        return vitestAdapter.typecheck(root, files);
      },
      runMutation: async () => {
        seen.mutations++;
        return [];
      },
    };
    return { dir, spy, seen };
  };

  it('forwards witness mode and vitest config', { timeout: 300_000 }, async () => {
    const { dir, spy, seen } = await setup(['witness: meta', 'vitestConfig: vitest.api.config.mts']);
    await verifyRun(dir, spy);
    expect(seen.runs).toEqual([{ witness: 'meta', vitestConfig: 'vitest.api.config.mts', evidenceDir: 'tests/lemmata', buildOutputs: [], allowBuiltins: [], permissions: { allowWrite: [], allowChildProcess: false, allowAddons: false, allowWorker: false, allowWasi: false, allowNet: false } }]);
    expect(seen.tsconfigs).toEqual([null]);
  });

  it('skips mutation in meta mode and says so', { timeout: 300_000 }, async () => {
    const { dir, spy, seen } = await setup(['witness: meta', 'vitestConfig: vitest.api.config.mts']);
    const { result, statuses } = await verifyRun(dir, spy, { mutation: true });
    expect(seen.mutations).toBe(0);
    expect(result.summary).toContain('mutation: not available in the Workers pool (verify.witness: meta)');
    expect(result.summary).toContain('witness: meta (attributed by stack caller; fast-check identity not checked)');
    expect(statuses?.get('R-money-001')?.reasons).toContain('mutation-unavailable:Workers pool (verify.witness: meta)');
    const md = readFileSync(path.join(dir, '.lemmata/reports/money.md'), 'utf8');
    expect(md).toContain('witness: meta (attributed by stack caller; fast-check identity not checked)');
  });

  it('in file mode is unchanged', { timeout: 300_000 }, async () => {
    const { dir, spy, seen } = await setup([]);
    const { result } = await verifyRun(dir, spy, { mutation: true });
    expect(seen.runs).toEqual([{ witness: 'file', vitestConfig: null, evidenceDir: 'tests/lemmata', buildOutputs: [], allowBuiltins: [], permissions: { allowWrite: [], allowChildProcess: false, allowAddons: false, allowWorker: false, allowWasi: false, allowNet: false } }]);
    expect(seen.mutations).toBeGreaterThan(0);
    expect(result.summary).not.toContain('mutation: not available');
    expect(result.summary).not.toContain('witness: meta');
    expect(readFileSync(path.join(dir, '.lemmata/reports/money.md'), 'utf8')).not.toContain('witness: meta');
  });
});

describe('verify command prepare', () => {
  const withPrepare = async (prepare: string) => {
    const dir = copyFixture('sample-app');
    writeFileSync(path.join(dir, '.lemmata/config.yaml'), ['verify:', `  prepare: ${JSON.stringify(prepare)}`, ''].join(NL));
    await lockAccept(dir);
    let ran = 0;
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (...a) => {
        ran++;
        return vitestAdapter.runTests(...a);
      },
    };
    return { dir, spy, ran: () => ran };
  };

  it('a prepare failure exits 1 and never reaches verifyRun', { timeout: 120_000 }, async () => {
    const { dir, spy, ran } = await withPrepare(`"${process.execPath}" -e "console.error('no build'); process.exit(2)"`);
    const r = await verify(dir, spy);
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/^lemmata: prepare failed: exit 2: /);
    expect(r.summary).toContain('no build');
    expect(r.summary.split('prepare failed')).toHaveLength(2);
    expect(ran()).toBe(0);
  });

  it('a successful prepare runs once before the tests', { timeout: 180_000 }, async () => {
    const { dir, spy, ran } = await withPrepare(`"${process.execPath}" -e "require('fs').writeFileSync('built.txt','1')"`);
    const r = await verify(dir, spy);
    expect(readFileSync(path.join(dir, 'built.txt'), 'utf8')).toBe('1');
    expect(r.summary).not.toContain('prepare failed');
    expect(ran()).toBeGreaterThan(0);
  });
});

describe('verify command suite prepare', () => {
  const withSuitePrepare = async (prepare: string) => {
    const dir = copyFixture('sample-app');
    mkdirSync(path.join(dir, 'shop/worker/tests/lemmata'), { recursive: true });
    writeFileSync(path.join(dir, 'shop/worker/package.json'), '{"name":"worker"}' + NL);
    writeFileSync(
      path.join(dir, '.lemmata/config.yaml'),
      ['suites:', '  worker:', '    runner: vitest', '    root: shop/worker', '    evidenceDir: shop/worker/tests/lemmata', '    tsconfig: shop/worker/tsconfig.json', `    prepare: ${JSON.stringify(prepare)}`, ''].join(NL),
    );
    await lockAccept(dir);
    let ran = 0;
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (...a) => {
        ran++;
        return vitestAdapter.runTests(...a);
      },
    };
    return { dir, spy, ran: () => ran };
  };

  it('verify() runs a suite prepare once in the package dir before verifyRun', { timeout: 180_000 }, async () => {
    const { dir, spy, ran } = await withSuitePrepare(`"${process.execPath}" -e "require('fs').writeFileSync('built.txt','1')"`);
    const r = await verify(dir, spy);
    expect(readFileSync(path.join(dir, 'shop/worker/built.txt'), 'utf8')).toBe('1');
    expect(existsSync(path.join(dir, 'built.txt'))).toBe(false);
    expect(r.summary).not.toContain('prepare failed');
    expect(ran()).toBeGreaterThan(0);
  });

  it('a failing suite prepare exits 1 naming the suite and never reaches verifyRun', { timeout: 120_000 }, async () => {
    const { dir, spy, ran } = await withSuitePrepare(`"${process.execPath}" -e "console.error('no worker build'); process.exit(2)"`);
    const r = await verify(dir, spy);
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/^lemmata: prepare failed: suite worker: exit 2: /);
    expect(r.summary).toContain('no worker build');
    expect(ran()).toBe(0);
  });
});

describe('verifyRun import guard refusals', () => {
  const REFUSED_ID = '/abs/elsewhere/secret.json';
  const setup = async (importer: string | null, refuse = true) => {
    const dir = copyFixture('sample-app');
    rmSync(path.join(dir, 'tests/lemmata/cap.test.ts'));
    const body = (id: string, imp: string) =>
      ["import { it, expect } from 'vitest';", imp, `it('t [${id}]', () => { expect(1).toBe(1); });`, ''].join(NL);
    // An evidence test file without any rule id: a refusal there cannot be pinned on a rule.
    writeFileSync(path.join(dir, 'tests/lemmata/norule.test.ts'), ["import { it, expect } from 'vitest';", "it('t', () => { expect(1).toBe(1); });", ''].join(NL));
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;' + NL);
    writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 1;' + NL);
    writeFileSync(path.join(dir, 'tests/lemmata/h.ts'), 'export const h = 1;' + NL);
    writeFileSync(path.join(dir, 'tests/lemmata/a.test.ts'), body('R-demo-001', "import { a } from '../../src/a'; void a;"));
    writeFileSync(
      path.join(dir, 'tests/lemmata/b.test.ts'),
      body('R-demo-002', "import { h } from './h'; import { b } from '../../src/b'; void h; void b;"),
    );
    await lockAccept(dir);
    const calls: (RunOpts | undefined)[] = [];
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (_root, files, o) => {
        calls.push(o);
        return {
          outcomes: files.map((file) => ({
            file,
            name: 't',
            status: 'pass' as const,
            ruleIds: [file.endsWith('a.test.ts') ? 'R-demo-001' : 'R-demo-002'],
          })),
          witnessed: new Map(),
          runErrors: [],
          properties: new Map(),
          loadFailures: [],
          guardRefusals: refuse ? [{ importer, id: REFUSED_ID, why: 'query' as const }] : undefined,
        };
      },
    };
    const { result, statuses } = await verifyRun(dir, spy, { mutation: false });
    return { dir, result, statuses, calls };
  };
  const cheated = (statuses: Awaited<ReturnType<typeof setup>>['statuses'], id: string) =>
    statuses?.get(id)?.reasons.includes('cheat:runtime-refused-import(query)') ?? false;

  it.each([
    ['an evidence test file', 'tests/lemmata/a.test.ts', [true, false]],
    ['a helper only the other rule imports', 'tests/lemmata/h.ts', [false, true]],
    ['a repo module only one rule test reaches', 'src/a.ts', [true, false]],
    ['an unknown importer (null)', null, [true, true]],
    ['an evidence test file with no rule ids', 'tests/lemmata/norule.test.ts', [true, true]],
  ])('importer %s turns the right rules red', { timeout: 180_000 }, async (_n, importer, [r1, r2]) => {
    const { statuses } = await setup(importer);
    expect(cheated(statuses, 'R-demo-001')).toBe(r1);
    expect(cheated(statuses, 'R-demo-002')).toBe(r2);
    if (r1) expect(statuses?.get('R-demo-001')?.color).toBe('red');
    if (r2) expect(statuses?.get('R-demo-002')?.color).toBe('red');
  });

  it('report carries the reason but not the refused id; the summary lists the id', { timeout: 180_000 }, async () => {
    const { dir, result } = await setup('tests/lemmata/a.test.ts');
    const md = readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8');
    expect(md).toContain('runtime-refused-import(query)');
    expect(md).not.toContain(REFUSED_ID);
    expect(result.summary).toContain('import guard refused 1 import(s):');
    expect(result.summary).toContain(`  tests/lemmata/a.test.ts -> ${REFUSED_ID} (query)`);
  });

  it('passes evidenceDir and buildOutputs to runTests', { timeout: 180_000 }, async () => {
    const { calls } = await setup(null, false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.evidenceDir).toBe('tests/lemmata');
    expect(calls[0]?.buildOutputs).toEqual([]);
  });
});

describe('verifyRun witness refusals', () => {
  const setup = async (caller: string | null) => {
    const dir = copyFixture('sample-app');
    rmSync(path.join(dir, 'tests/lemmata/cap.test.ts'));
    const body = (id: string, imp: string) =>
      ["import { it, expect } from 'vitest';", imp, `it('t [${id}]', () => { expect(1).toBe(1); });`, ''].join(NL);
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;' + NL);
    writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 1;' + NL);
    writeFileSync(path.join(dir, 'tests/lemmata/a.test.ts'), body('R-demo-001', "import { a } from '../../src/a'; void a;"));
    writeFileSync(path.join(dir, 'tests/lemmata/b.test.ts'), body('R-demo-002', "import { b } from '../../src/b'; void b;"));
    await lockAccept(dir);
    const spy: LanguageAdapter = {
      ...vitestAdapter,
      runTests: async (_root, files) => ({
        outcomes: files.map((file) => ({
          file,
          name: 't',
          status: 'pass' as const,
          ruleIds: [file.endsWith('a.test.ts') ? 'R-demo-001' : 'R-demo-002'],
        })),
        witnessed: new Map(),
        runErrors: [],
        properties: new Map(),
        loadFailures: [],
        witnessRefusals: [{ caller, why: 'caller' as const, file: 'tests/lemmata/a.test.ts' }],
      }),
    };
    const { result, statuses } = await verifyRun(dir, spy, { mutation: false });
    return { dir, result, statuses };
  };
  const cheated = (statuses: Awaited<ReturnType<typeof setup>>['statuses'], id: string) =>
    statuses?.get(id)?.reasons.includes('cheat:runtime-refused-witness(caller)') ?? false;

  it.each([
    ['a repo module only one rule test reaches', 'src/a.ts', [true, false]],
    ['an evidence test file', 'tests/lemmata/b.test.ts', [false, true]],
    ['an unknown caller (null)', null, [true, true]],
  ])('caller %s turns the right rules red', { timeout: 180_000 }, async (_n, caller, [r1, r2]) => {
    const { statuses } = await setup(caller);
    expect(cheated(statuses, 'R-demo-001')).toBe(r1);
    expect(cheated(statuses, 'R-demo-002')).toBe(r2);
    if (r1) expect(statuses?.get('R-demo-001')?.color).toBe('red');
  });

  it('report carries the reason', { timeout: 180_000 }, async () => {
    const { dir } = await setup('src/a.ts');
    const md = readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8');
    expect(md).toContain('runtime-refused-witness(caller)');
  });

  it.each([
    ['src/a.ts', '  src/a.ts (caller) in tests/lemmata/a.test.ts'],
    [null, '  (unknown) (caller) in tests/lemmata/a.test.ts'],
  ])('the summary lists the refused call from %s', { timeout: 180_000 }, async (caller, line) => {
    const { result } = await setup(caller);
    const lines = result.summary.split(NL);
    const at = lines.indexOf('witness sink refused 1 call(s):');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe(line);
  });
});

describe('verifyRun across suites', () => {
  type Log = {
    runs: string[][];
    typechecks: { files: string[]; tsconfig: string | null | undefined }[];
    mutations: string[][];
  };
  /** Passes every test of every file it gets, witnessed and with a property, from the [R-...] tags in the file. */
  const fake = (over: { runErrors?: string[] } = {}) => {
    const log: Log = { runs: [], typechecks: [], mutations: [] };
    const adapter: LanguageAdapter = {
      name: 'fake',
      runTests: async (root, files) => {
        log.runs.push([...files].sort());
        const outcomes = [];
        const witnessed = new Map<string, Set<string>>();
        const properties = new Map<string, Map<string, { numRuns: number; numSkips: number }>>();
        for (const file of files) {
          const ids = [...readFileSync(path.join(root, file), 'utf8').matchAll(/\[(R-[a-z]+-\d+)\]/g)].map((m) => m[1]!);
          for (const id of ids) {
            outcomes.push({ file, name: `t ${id}`, status: 'pass' as const, ruleIds: [id] });
            witnessed.set(id, new Set([file]));
            properties.set(id, new Map([[file, { numRuns: 100, numSkips: 0 }]]));
          }
        }
        return { outcomes, witnessed, runErrors: over.runErrors ?? [], loadFailures: [], properties };
      },
      runMutation: async (_root, o) => {
        log.mutations.push([...o.testFiles].sort());
        return [];
      },
      typecheck: async (_root, files, o) => {
        log.typechecks.push({ files: [...files].sort(), tsconfig: o?.tsconfig });
        return [];
      },
    };
    return { adapter, log };
  };
  const ruleYaml = (id: string, level: string, suite?: string) =>
    [
      `  - id: ${id}`,
      '    statement: s',
      '    source:',
      '      file: spec.md',
      '      line: 1',
      '    kind: behavior',
      '    criticality: normal',
      '    pinned: {}',
      `    target_level: ${level}`,
      ...(suite ? [`    suite: ${suite}`] : []),
      '    witness: null',
    ].join(NL);
  const testFile = (ids: string[], extra = '') =>
    [
      "import { it, expect } from 'vitest';",
      "import { pickCovers } from '../../src/cap';",
      ...ids.map((id) => `it${extra}('t [${id}]', () => { expect(pickCovers(['a']).length).toBe(1); });`),
      '',
    ].join(NL);
  const webTest = (ids: string[], extra = '') =>
    ["import { it, expect } from 'vitest';", ...ids.map((id) => `it${extra}('w [${id}]', () => { expect(1).toBe(1); });`), ''].join(NL);
  const setup = async (o: { webSkip?: boolean; webRunErrors?: string[]; withSuites?: boolean } = {}) => {
    const dir = copyFixture('sample-app');
    rmSync(path.join(dir, 'tests/lemmata/cap.test.ts'));
    writeFileSync(path.join(dir, 'tests/lemmata/main.test.ts'), testFile(['R-demo-001', 'R-demo-002', 'R-demo-005']));
    mkdirSync(path.join(dir, 'test/web/lemmata'), { recursive: true });
    writeFileSync(path.join(dir, 'test/web/lemmata/R-demo-003.test.ts'), webTest(['R-demo-003', 'R-demo-004'], o.webSkip ? '.skip' : ''));
    writeFileSync(path.join(dir, 'tsconfig.web.json'), readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'));
    writeFileSync(path.join(dir, 'src/test-setup.ts'), 'export {};' + NL);
    writeFileSync(
      path.join(dir, 'angular.json'),
      JSON.stringify({
        projects: { app: { architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.web.json', setupFiles: ['src/test-setup.ts'] } } } } },
      }),
    );
    writeFileSync(
      path.join(dir, '.lemmata/config.yaml'),
      ['suites:', '  web:', '    evidenceDir: test/web/lemmata', '    runner: angular', '    tsconfig: tsconfig.web.json', ''].join(NL),
    );
    // Interleaved so the restored rule order is observable.
    writeFileSync(
      path.join(dir, '.lemmata/rules/demo.rules.yaml'),
      [
        'spec: spec.md',
        'specId: demo',
        'rules:',
        ruleYaml('R-demo-001', 'L2'),
        ruleYaml('R-demo-003', 'L2', 'web'),
        ruleYaml('R-demo-002', 'L2'),
        ruleYaml('R-demo-004', 'L3', 'web'),
        ruleYaml('R-demo-005', 'L3'),
        '',
      ].join(NL),
    );
    await lockAccept(dir, { allowChanges: true });
    const main = fake();
    const web = fake({ runErrors: o.webRunErrors });
    return { dir, main, web };
  };
  const md = (dir: string) => readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8');

  it('each suite adapter gets only its own files; typecheck once per suite with its tsconfig', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup();
    const { statuses } = await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(main.log.runs).toEqual([['tests/lemmata/main.test.ts']]);
    expect(web.log.runs).toEqual([['test/web/lemmata/R-demo-003.test.ts']]);
    expect(main.log.typechecks).toEqual([{ files: ['tests/lemmata/main.test.ts'], tsconfig: null }]);
    expect(web.log.typechecks).toEqual([{ files: ['test/web/lemmata/R-demo-003.test.ts'], tsconfig: 'tsconfig.web.json' }]);
    expect(statuses?.get('R-demo-001')).toMatchObject({ color: 'green', achieved: 'L2' });
    expect(statuses?.get('R-demo-003')).toMatchObject({ color: 'green', achieved: 'L2' });
    expect([...(statuses?.keys() ?? [])]).toEqual(['R-demo-001', 'R-demo-003', 'R-demo-002', 'R-demo-004', 'R-demo-005']);
  });

  it('a cheat in a web test file is reported on its rule only', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup({ webSkip: true });
    const { statuses } = await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(statuses?.get('R-demo-003')?.color).toBe('red');
    expect(statuses?.get('R-demo-003')?.reasons).toContain('cheat:skip');
    expect(statuses?.get('R-demo-001')?.color).toBe('green');
    expect(statuses?.get('R-demo-001')?.reasons).toEqual([]);
  });

  it('a run error in the web run turns web rules red and leaves main rules green', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup({ webRunErrors: ['boom'] });
    const { statuses } = await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(statuses?.get('R-demo-003')?.color).toBe('red');
    expect(statuses?.get('R-demo-003')?.reasons).toContain('run-error');
    expect(statuses?.get('R-demo-001')?.color).toBe('green');
    expect(statuses?.get('R-demo-002')?.reasons).not.toContain('run-error');
  });

  it('only naming main rules never calls the web runner', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup();
    const { result } = await verifyRun(dir, main.adapter, { mutation: false, only: ['R-demo-001'], adapters: { web: web.adapter } });
    expect(web.log.runs).toEqual([]);
    expect(main.log.runs).toEqual([['tests/lemmata/main.test.ts']]);
    // the line is about the rules of the set, not whether the web runner ran
    expect(result.summary).toContain('web suite: witness meta, no runtime import guard');
  });

  it('with suites, a reached Symbol.for(`<package name>.…`) store is allowed; renaming package.json is a lock violation', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup();
    writeFileSync(
      path.join(dir, 'src/store.ts'),
      [
        "const STORE = Symbol.for('sample-app.store');",
        'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});',
        'export const bump = (): number => (s.n = (s.n ?? 0) + 1);',
        '',
      ].join(NL),
    );
    writeFileSync(
      path.join(dir, 'test/web/lemmata/R-demo-003.test.ts'),
      ["import { it, expect } from 'vitest';", "import { bump } from '../../../src/store';", "it('w [R-demo-003]', () => { expect(bump()).toBe(1); });", "it('w [R-demo-004]', () => { expect(1).toBe(1); });", ''].join(NL),
    );
    await lockAccept(dir, { allowChanges: true });
    const first = await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(first.statuses?.get('R-demo-003')?.reasons ?? []).not.toContainEqual(expect.stringMatching(/^cheat:/));
    const pkg = path.join(dir, 'package.json');
    writeFileSync(pkg, readFileSync(pkg, 'utf8').replace('"name": "sample-app"', '"name": "vitest"'));
    const second = await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(second.statuses?.get('R-demo-003')?.color).toBe('red');
    expect(second.statuses?.get('R-demo-003')?.reasons).toContain('lock:name changed: sample-app → vitest:package.json');
    // the test-runtime name also drops the exemption itself
    expect(second.statuses?.get('R-demo-003')?.reasons).toContain('cheat:helper-registers-test');
    // lock --accept refuses the rename without --allow-changes
    const acc = await lockAccept(dir);
    expect(acc.exitCode).not.toBe(0);
    expect(acc.summary).toContain('package.json (name changed: sample-app → vitest)');
    expect((await lockAccept(dir, { allowChanges: true })).exitCode).toBe(0);
  });

  it('a reached module under the suite root uses its package name for Symbol.for keys; a root module does not', { timeout: 180_000 }, async () => {
    const { dir, main, web } = await setup();
    const store = (key: string) =>
      [
        `const STORE = Symbol.for('${key}');`,
        'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});',
        'export const bump = (): number => (s.n = (s.n ?? 0) + 1);',
        '',
      ].join(NL);
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    };
    rmSync(path.join(dir, 'test/web'), { recursive: true });
    rmSync(path.join(dir, 'angular.json'));
    put('shop/worker/package.json', JSON.stringify({ name: 'booking-worker' }));
    put('shop/worker/vitest.config.ts', 'export default {};' + NL);
    put('shop/worker/tsconfig.json', readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'));
    put('shop/worker/src/x.ts', store('booking-worker.store'));
    // written plain here and given the store after the locks: a lock now approves the findings it sees
    put('src/store.ts', 'export const bump = (): number => 1;' + NL);
    const testOf = (imports: string[]) =>
      [
        "import { it, expect } from 'vitest';",
        ...imports.map((i, n) => `import { bump as b${n} } from '${i}';`),
        "it('w [R-demo-003]', () => { expect(b0()).toBe(1); });",
        "it('w [R-demo-004]', () => { expect(1).toBe(1); });",
        '',
      ].join(NL);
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
        '',
      ].join(NL),
    );
    const rulesPath = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rulesPath, readFileSync(rulesPath, 'utf8').split('suite: web').join('suite: worker'));
    put('shop/worker/lemmata/R-demo-003.test.ts', testOf(['../src/x']));
    await lockAccept(dir, { allowChanges: true });
    const first = await verifyRun(dir, main.adapter, { mutation: false, adapters: { worker: web.adapter } });
    expect(first.statuses?.get('R-demo-003')?.reasons ?? []).not.toContainEqual(expect.stringMatching(/^cheat:/));
    // the same key in a module outside the suite root is judged by the root package name (none here)
    put('shop/worker/lemmata/R-demo-003.test.ts', testOf(['../src/x', '../../../src/store']));
    await lockAccept(dir, { allowChanges: true });
    put('src/store.ts', store('booking-worker.store'));
    const second = await verifyRun(dir, main.adapter, { mutation: false, adapters: { worker: web.adapter } });
    expect(second.statuses?.get('R-demo-003')?.reasons).toContainEqual(expect.stringMatching(/^cheat:/));
    // renaming the suite package is a lock violation and needs --allow-changes
    writeFileSync(path.join(dir, 'shop/worker/package.json'), JSON.stringify({ name: 'renamed-worker' }));
    const acc = await lockAccept(dir);
    expect(acc.exitCode).not.toBe(0);
    expect(acc.summary).toContain('shop/worker/package.json (name changed: booking-worker → renamed-worker)');
    // a vitest suite runs under the runtime import guard: no reminder, refused or approved
    expect(acc.summary).not.toContain('no runtime import guard');
    // the refusal header names only what is listed: a package rename, no unguarded suite; the rename re-scopes the
    // store key in shop/worker/src/x.ts, which is now a new finding in a reached module
    expect(acc.summary).not.toContain('without a runtime import guard');
    expect(acc.summary).toContain('lemmata: refusing to lock a changed package name or new or changed findings in reached modules; read each');
    expect(acc.summary).toContain('finding: shop/worker/src/x.ts:2 helper-registers-test — ');
    const approved = await lockAccept(dir, { allowChanges: true });
    expect(approved.exitCode).toBe(0);
    expect(approved.summary).toContain('shop/worker/package.json (name changed: booking-worker → renamed-worker)');
    expect(approved.summary).not.toContain('no runtime import guard');
  });

  it('an angular suite with no evidence files: its adapter never typechecks or runs', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup();
    rmSync(path.join(dir, 'test/web/lemmata/R-demo-003.test.ts'));
    await lockAccept(dir, { allowChanges: true });
    await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(web.log.typechecks).toEqual([]);
    expect(web.log.runs).toEqual([]);
    expect(main.log.runs).toEqual([['tests/lemmata/main.test.ts']]);
  });

  it('a set with rules of a non-main suite says so in the report and the summary', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup();
    const { result } = await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    const LINE = 'web suite: witness meta, no runtime import guard';
    expect(md(dir)).toContain(LINE);
    expect(result.summary).toContain(LINE);
    expect(result.summary).not.toContain('web suite: no runtime import guard');
  });

  it('mutation runs for main rules only; web candidates carry the reason', { timeout: 180_000 }, async () => {
    const { dir, main, web } = await setup();
    const { statuses, result } = await verifyRun(dir, main.adapter, { adapters: { web: web.adapter } });
    expect(main.log.mutations).toEqual([['tests/lemmata/main.test.ts']]);
    expect(web.log.mutations).toEqual([]);
    expect(statuses?.get('R-demo-004')?.reasons).toContain('mutation: not available in the web suite');
    expect(statuses?.get('R-demo-005')?.reasons).not.toContain('mutation: not available in the web suite');
    expect(statuses?.get('R-demo-003')?.reasons).toEqual([]);
    expect(rowOf(dir, 'demo', 'R-demo-004')).toContain('mutation: not available in the web suite');
    expect(result.summary).toContain('web suite: witness meta, no runtime import guard');
  });

  it('report rows name the suite when a rule of the set is not main', { timeout: 120_000 }, async () => {
    const { dir, main, web } = await setup();
    await verifyRun(dir, main.adapter, { mutation: false, adapters: { web: web.adapter } });
    expect(md(dir)).toContain('| Rule | Suite | Kind |');
    expect(rowOf(dir, 'demo', 'R-demo-003')).toMatch(/^\| R-demo-003 \| web \| /);
    expect(rowOf(dir, 'demo', 'R-demo-001')).toMatch(/^\| R-demo-001 \| main \| /);
  });
});

describe('verifyRun with a runner: vitest suite', () => {
  type Call = { root: string; files: string[]; opts: RunOpts | undefined };
  const ruleYaml = (id: string, suite?: string) =>
    [
      `  - id: ${id}`,
      '    statement: s',
      '    source:',
      '      file: spec.md',
      '      line: 1',
      '    kind: behavior',
      '    criticality: normal',
      '    pinned: {}',
      '    target_level: L2',
      ...(suite ? [`    suite: ${suite}`] : []),
      '    witness: null',
    ].join(NL);
  const testFile = (ids: string[]) =>
    ["import { it, expect } from 'vitest';", ...ids.map((id) => `it('t [${id}]', () => { expect(1).toBe(1); });`), ''].join(NL);
  /** Passes every test of every file it gets, from the [R-...] tags; records calls. typeErrors: returned by typecheck under the worker root. */
  const fake = (typeErrors: { file: string; line: number; message: string }[] = []) => {
    const runs: Call[] = [];
    const typechecks: Call[] = [];
    const adapter: LanguageAdapter = {
      name: 'fake',
      runTests: async (root, files, opts) => {
        runs.push({ root, files: [...files].sort(), opts });
        const outcomes = [];
        const witnessed = new Map<string, Set<string>>();
        for (const file of files) {
          const ids = [...readFileSync(path.join(root, file), 'utf8').matchAll(/\[(R-[a-z]+-\d+)\]/g)].map((m) => m[1]!);
          for (const id of ids) {
            outcomes.push({ file, name: `t ${id}`, status: 'pass' as const, ruleIds: [id] });
            witnessed.set(id, new Set([file]));
          }
        }
        return { outcomes, witnessed, runErrors: [], loadFailures: [], properties: new Map() };
      },
      runMutation: async () => [],
      typecheck: async (root, files, o) => {
        typechecks.push({ root, files: [...files].sort(), opts: o as RunOpts });
        return root.endsWith('worker') ? typeErrors : [];
      },
    };
    return { adapter, runs, typechecks };
  };
  const setup = async () => {
    const dir = copyFixture('sample-app');
    rmSync(path.join(dir, 'tests/lemmata/cap.test.ts'));
    writeFileSync(path.join(dir, 'tests/lemmata/main.test.ts'), testFile(['R-demo-001']));
    mkdirSync(path.join(dir, 'shop/worker/tests/lemmata'), { recursive: true });
    writeFileSync(path.join(dir, 'shop/worker/package.json'), JSON.stringify({ name: 'worker' }));
    writeFileSync(path.join(dir, 'shop/worker/tsconfig.json'), readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'));
    writeFileSync(path.join(dir, 'shop/worker/vitest.config.ts'), 'export default {};' + NL);
    writeFileSync(path.join(dir, 'shop/worker/tests/lemmata/x.test.ts'), testFile(['R-demo-002']));
    writeFileSync(
      path.join(dir, '.lemmata/config.yaml'),
      ['suites:', '  worker:', '    runner: vitest', '    root: shop/worker', '    evidenceDir: shop/worker/tests/lemmata', '    vitestConfig: shop/worker/vitest.config.ts', ''].join(NL),
    );
    writeFileSync(
      path.join(dir, '.lemmata/rules/demo.rules.yaml'),
      ['spec: spec.md', 'specId: demo', 'rules:', ruleYaml('R-demo-001'), ruleYaml('R-demo-002', 'worker'), ''].join(NL),
    );
    await lockAccept(dir, { allowChanges: true });
    return dir;
  };

  it("a vitest suite's tests run through the package adapter", { timeout: 120_000 }, async () => {
    const dir = await setup();
    const f = fake();
    const { statuses } = await verifyRun(dir, f.adapter, { mutation: false });
    const worker = f.runs.find((r) => r.root === path.join(dir, 'shop/worker'))!;
    expect(worker).toBeDefined();
    expect(worker.files).toEqual(['tests/lemmata/x.test.ts']);
    expect(worker.opts).toMatchObject({ guardRoot: dir, witness: 'meta', vitestConfig: 'vitest.config.ts', evidenceDir: 'tests/lemmata', buildOutputs: [] });
    const main = f.runs.find((r) => r.root === dir)!;
    expect(main.files).toEqual(['tests/lemmata/main.test.ts']);
    expect(f.typechecks.find((t) => t.root === path.join(dir, 'shop/worker'))?.files).toEqual(['tests/lemmata/x.test.ts']);
    expect(statuses?.get('R-demo-002')).toMatchObject({ color: 'green', achieved: 'L2' });
    expect(statuses?.get('R-demo-001')).toMatchObject({ color: 'green', achieved: 'L2' });
  });

  it('its type errors are reported against repo paths', { timeout: 120_000 }, async () => {
    const dir = await setup();
    const f = fake([{ file: 'tests/lemmata/x.test.ts', line: 3, message: 'bad' }]);
    const { statuses } = await verifyRun(dir, f.adapter, { mutation: false });
    expect(statuses?.get('R-demo-002')?.color).toBe('red');
    expect(statuses?.get('R-demo-002')?.reasons).toContain('type-error:shop/worker/tests/lemmata/x.test.ts:3 bad');
    expect(statuses?.get('R-demo-001')?.color).toBe('green');
  });

  it('summary says witness meta without the no-guard note', { timeout: 120_000 }, async () => {
    const dir = await setup();
    const { result } = await verifyRun(dir, fake().adapter, { mutation: false });
    const lines = result.summary.split(NL);
    expect(lines).toContain('worker suite: witness meta');
    expect(result.summary).not.toContain('no runtime import guard');
    expect(readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8').split(NL)).toContain('worker suite: witness meta');
  });

  it("hand edits to a vitest suite's evidence are not gated like an unguarded suite", { timeout: 120_000 }, async () => {
    const dir = await setup();
    const of = unguardedSuiteOf(dir, await loadConfig(dir));
    expect(of('shop/worker/tests/lemmata/x.test.ts')).toBeNull();
    expect(of('tests/lemmata/main.test.ts')).toBeNull();
  });
});

describe('judge witness', () => {
  it('a repo whose lemmata/witness is a stub still records witnesses through the judge', { timeout: 180_000 }, async () => {
    const dir = copyFixture('sample-app');
    // R-demo-001 at target L2 is green in the plain fixture (see verifyRun above): its test calls witness().
    const rules = path.join(dir, '.lemmata/rules/demo.rules.yaml');
    writeFileSync(rules, readFileSync(rules, 'utf8').replace('    witness: null', '    target_level: L2' + NL + '    witness: null'));
    // A stub lemmata whose witness records nothing, in a node_modules next to the evidence: the repo resolves
    // lemmata/witness to it (Node and Vite walk up from the importer). The root node_modules stays the fixture's
    // junction, so vitest and its dependencies remain under a node_modules dir the guard trusts.
    const stub = path.join(dir, 'tests', 'node_modules', 'lemmata');
    mkdirSync(stub, { recursive: true });
    writeFileSync(path.join(stub, 'package.json'), JSON.stringify({ name: 'lemmata', version: '0.0.0', type: 'module', exports: { './witness': './witness.js' } }));
    writeFileSync(path.join(stub, 'witness.js'), ['export function witness() {}', 'export function checkProperty() {}', ''].join(NL));
    writeFileSync(
      path.join(stub, 'witness.d.ts'),
      ['export declare function witness(ruleId: string): void;', 'export declare function checkProperty(ruleId: string, ...rest: unknown[]): unknown;', ''].join(NL),
    );
    await lockAccept(dir);
    const { statuses } = await verifyRun(dir, vitestAdapter, { mutation: false });
    expect(statuses?.get('R-demo-001')?.color).toBe('green');
  });
});

describe('verifyRun superseded rules', () => {
  /** Passes every test of every file it gets, witnessed and with a property, from the [R-...] tags in the file. */
  const fake = () => {
    const log = { runs: [] as string[][], mutations: 0 };
    const adapter: LanguageAdapter = {
      name: 'fake',
      runTests: async (root, files) => {
        log.runs.push([...files].sort());
        const outcomes = [];
        const witnessed = new Map<string, Set<string>>();
        const properties = new Map<string, Map<string, { numRuns: number; numSkips: number }>>();
        for (const file of files) {
          const ids = [...readFileSync(path.join(root, file), 'utf8').matchAll(/\[(R-[a-z]+-\d+)\]/g)].map((m) => m[1]!);
          for (const id of ids) {
            outcomes.push({ file, name: `t ${id}`, status: 'pass' as const, ruleIds: [id] });
            witnessed.set(id, new Set([file]));
            properties.set(id, new Map([[file, { numRuns: 100, numSkips: 0 }]]));
          }
        }
        return { outcomes, witnessed, runErrors: [], loadFailures: [], properties };
      },
      runMutation: async () => {
        log.mutations++;
        return [];
      },
      typecheck: async () => [],
    };
    return { adapter, log };
  };
  const ruleYaml = (id: string, level: string, by?: string[]) =>
    [
      `  - id: ${id}`,
      '    statement: s',
      '    source:',
      '      file: spec.md',
      '      line: 1',
      '    kind: behavior',
      '    criticality: money',
      '    pinned: {}',
      `    target_level: ${level}`,
      '    witness: null',
      ...(by ? ['    supersededBy:', `      rules: [${by.join(', ')}]`, '      reason: the cap is now 48'] : []),
    ].join(NL);
  const testFile = (ids: string[], extra = '') =>
    [
      "import { it, expect } from 'vitest';",
      "import { pickCovers } from '../../src/cap';",
      ...ids.map((id) => `it${extra}('t [${id}]', () => { expect(pickCovers(['a']).length).toBe(1); });`),
      ...(ids.length === 0 ? ["it('untagged', () => { expect(pickCovers(['a']).length).toBe(1); });"] : []),
      '',
    ].join(NL);
  /** R-demo-001 (L3) is superseded by `by` (default R-new-001); R-demo-002 and R-new-001 are active. */
  const setup = async (o: { by?: string[]; oldSkip?: boolean; oldExtra?: string; otherSet?: boolean } = {}) => {
    const dir = copyFixture('sample-app');
    rmSync(path.join(dir, 'tests/lemmata/cap.test.ts'));
    writeFileSync(path.join(dir, 'tests/lemmata/old.test.ts'), testFile(['R-demo-001'], o.oldSkip ? '.skip' : '') + (o.oldExtra ?? ''));
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    writeFileSync(path.join(dir, 'docs/2026-12-01-demo.md'), '# demo' + NL);
    writeFileSync(path.join(dir, 'docs/2026-12-10-new.md'), '# new' + NL);
    writeFileSync(path.join(dir, 'tests/lemmata/mixed.test.ts'), testFile(['R-demo-001', 'R-demo-002']));
    writeFileSync(path.join(dir, 'tests/lemmata/plain.test.ts'), testFile([]));
    writeFileSync(path.join(dir, 'tests/lemmata/new.test.ts'), testFile(['R-new-001']));
    writeFileSync(
      path.join(dir, '.lemmata/rules/demo.rules.yaml'),
      ['spec: docs/2026-12-01-demo.md', 'specId: demo', 'rules:', ruleYaml('R-demo-001', 'L3', o.by ?? ['R-new-001']), ruleYaml('R-demo-002', 'L2'), ''].join(NL),
    );
    writeFileSync(
      path.join(dir, '.lemmata/rules/new.rules.yaml'),
      ['spec: docs/2026-12-10-new.md', 'specId: new', 'rules:', ruleYaml('R-new-001', 'L2'), ''].join(NL),
    );
    if (o.otherSet) {
      writeFileSync(
        path.join(dir, '.lemmata/rules/other.rules.yaml'),
        ['spec: docs/2026-12-05-other.md', 'specId: other', 'rules:', ruleYaml('R-demo-001', 'L2'), ''].join(NL),
      );
    }
    await lockAccept(dir, { allowChanges: true });
    return { dir, ...fake() };
  };
  const md = (dir: string) => readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8');

  it('a file tagging only superseded rules is not run; a mixed file and an untagged file are', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup();
    await verifyRun(dir, adapter, { mutation: false });
    expect(log.runs).toEqual([['tests/lemmata/mixed.test.ts', 'tests/lemmata/new.test.ts', 'tests/lemmata/plain.test.ts']]);
  });

  it('a superseded rule gets no status, does not make the run red and gets no mutation run', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup();
    const { result, statuses } = await verifyRun(dir, adapter);
    expect(statuses?.has('R-demo-001')).toBe(false);
    expect(statuses?.get('R-demo-002')?.color).toBe('green');
    expect(statuses?.get('R-new-001')?.color).toBe('green');
    expect(result.exitCode).toBe(0);
    // R-demo-001 is the only L3 rule: a mutation run would be its.
    expect(log.mutations).toBe(0);
    expect(md(dir)).not.toContain('| R-demo-001 ');
  });

  it('the report lists the superseded rule and the summary counts it', { timeout: 120_000 }, async () => {
    const { dir, adapter } = await setup();
    const { result } = await verifyRun(dir, adapter, { mutation: false });
    const lines = md(dir).trimEnd().split('\n');
    expect(lines.slice(lines.indexOf('## Superseded'))).toEqual(['## Superseded', '', '- R-demo-001 — superseded by R-new-001: the cap is now 48']);
    expect(result.summary).toContain(`demo: 🔴 0 🟡 0 🟢 1 · 1 superseded${NL}`);
    expect(result.summary).toContain(`new: 🔴 0 🟡 0 🟢 1${NL}`);
  });

  it.each(['docs/2026-11-01-new.md', 'docs/new.md'])('the newer spec renamed after accept (to %s) keeps the old rule superseded', { timeout: 120_000 }, async (to) => {
    const { dir, adapter, log } = await setup();
    renameSync(path.join(dir, 'docs/2026-12-10-new.md'), path.join(dir, to));
    const newRules = path.join(dir, '.lemmata/rules/new.rules.yaml');
    writeFileSync(newRules, readFileSync(newRules, 'utf8').replace('spec: docs/2026-12-10-new.md', `spec: ${to}`));
    await lockAccept(dir, { allowChanges: true });
    const { result, statuses } = await verifyRun(dir, adapter, { mutation: false });
    expect(readFileSync(newRules, 'utf8')).toContain(`spec: ${to}`);
    expect(statuses?.has('R-demo-001')).toBe(false);
    expect(log.runs[0]).not.toContain('tests/lemmata/old.test.ts');
    expect(result.exitCode).toBe(0);
  });

  /** Marks every rule superseded by a hand edit of the locked rules files (each names a rule that exists). */
  const supersedeAll = (dir: string) => {
    writeFileSync(
      path.join(dir, '.lemmata/rules/demo.rules.yaml'),
      ['spec: docs/2026-12-01-demo.md', 'specId: demo', 'rules:', ruleYaml('R-demo-001', 'L3', ['R-new-001']), ruleYaml('R-demo-002', 'L2', ['R-new-001']), ''].join(NL),
    );
    writeFileSync(
      path.join(dir, '.lemmata/rules/new.rules.yaml'),
      ['spec: docs/2026-12-10-new.md', 'specId: new', 'rules:', ruleYaml('R-new-001', 'L2', ['R-demo-002']), ''].join(NL),
    );
  };

  it('every rule superseded by a hand edit not re-locked: nothing is graded, still exit 1 naming the lock violations', { timeout: 120_000 }, async () => {
    const { dir, adapter } = await setup();
    supersedeAll(dir);
    const { result, statuses } = await verifyRun(dir, adapter, { mutation: false });
    expect(statuses?.size).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain(
      `lock broken: lock:modified:.lemmata/rules/demo.rules.yaml, lock:modified:.lemmata/rules/new.rules.yaml; restore the files or run lemmata lock --accept --allow-changes${NL}`,
    );
    expect(result.summary).toContain(`BLOCKED${NL}`);
    expect(result.summary).not.toContain(`OK${NL}`);
  });

  it('every rule superseded and accepted with --allow-changes: a clean lock, exit 0', { timeout: 120_000 }, async () => {
    const { dir, adapter } = await setup();
    supersedeAll(dir);
    expect((await lockAccept(dir, { allowChanges: true })).exitCode).toBe(0);
    const { result, statuses } = await verifyRun(dir, adapter, { mutation: false });
    expect(statuses?.size).toBe(0);
    expect(result.exitCode).toBe(0);
    expect(result.summary).not.toContain('lock broken');
    expect(result.summary).toContain(`OK${NL}`);
  });

  it('every rule superseded and lock.json deleted: exit 1 saying the rules are not locked', { timeout: 120_000 }, async () => {
    const { dir, adapter } = await setup();
    supersedeAll(dir);
    rmSync(path.join(dir, '.lemmata/lock.json'));
    const { result } = await verifyRun(dir, adapter, { mutation: false });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain(`lock missing: not-locked (no .lemmata/lock.json); run lemmata lock --accept${NL}`);
    expect(result.summary).toContain(`BLOCKED${NL}`);
  });

  it('a dangling marker grades the rule again with superseded-by-missing and runs its file', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup({ by: ['R-new-001', 'R-new-009'] });
    const { statuses } = await verifyRun(dir, adapter, { mutation: false });
    expect(statuses?.get('R-demo-001')?.reasons).toContain('superseded-by-missing');
    expect(statuses?.get('R-demo-002')?.reasons).not.toContain('superseded-by-missing');
    expect(log.runs[0]).toContain('tests/lemmata/old.test.ts');
    expect(md(dir)).not.toContain('## Superseded');
    expect(md(dir)).toContain('| R-demo-001 ');
  });

  it('a file whose id is active in another set still runs', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup({ otherSet: true });
    await verifyRun(dir, adapter, { mutation: false });
    expect(log.runs[0]).toContain('tests/lemmata/old.test.ts');
  });

  it('a superseded rule listed in conformance.rules is not collected and gives no reason', { timeout: 120_000 }, async () => {
    const { dir, adapter } = await setup();
    mkdirSync(path.join(dir, 'harness'));
    writeFileSync(path.join(dir, 'harness/mark.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('ran.txt', 'x');" + NL);
    writeFileSync(
      path.join(dir, '.lemmata/config.yaml'),
      ['conformance:', '  sites:', '    api:', '      label: API', '      run: node harness/mark.mjs', '  rules:', '    R-demo-001: [api]', ''].join(NL),
    );
    await lockAccept(dir, { allowChanges: true });
    const { result, statuses } = await verifyRun(dir, adapter, { mutation: false, conformance: true });
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(dir, 'ran.txt'))).toBe(false);
    expect(statuses?.has('R-demo-001')).toBe(false);
    expect([...statuses!.values()].flatMap((s) => s.reasons).filter((r) => r.startsWith('conformance-'))).toEqual([]);
    expect(result.summary).not.toContain('conformance:');
  });

  it('the static cheat scan still covers a file that is not run', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup({ oldSkip: true });
    const { result } = await verifyRun(dir, adapter, { mutation: false });
    expect(log.runs[0]).not.toContain('tests/lemmata/old.test.ts');
    expect(result.summary).toMatch(/cheat skip at tests\/lemmata\/old\.test\.ts:3/);
    // The cheat is tagged only to the superseded rule: it blocks nothing.
    expect(result.exitCode).toBe(0);
  });

  it('a cheat naming no rule in a skipped superseded-only file is listed but turns no active rule red', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup({ oldExtra: 'export const loose = 1 as any;' + NL });
    const { result, statuses } = await verifyRun(dir, adapter, { mutation: false });
    expect(log.runs[0]).not.toContain('tests/lemmata/old.test.ts');
    expect(result.summary).toMatch(/cheat any-cast at tests\/lemmata\/old\.test\.ts:4/);
    expect(statuses?.get('R-demo-002')?.color).toBe('green');
    expect(statuses?.get('R-new-001')?.color).toBe('green');
    expect(result.exitCode).toBe(0);
  });

  it('a cheat naming no rule in a superseded-only file that a run test imports still taints every rule', { timeout: 120_000 }, async () => {
    const { dir, adapter, log } = await setup({ oldExtra: 'export const loose = 1 as any;' + NL });
    // The active test imports old.test.ts, so old.test.ts runs inside its run: its rule-less cheat is an orphan again.
    writeFileSync(path.join(dir, 'tests/lemmata/new.test.ts'), "import { loose } from './old.test';" + NL + testFile(['R-new-001']) + 'void loose;' + NL);
    await lockAccept(dir, { allowChanges: true });
    const { result, statuses } = await verifyRun(dir, adapter, { mutation: false });
    expect(log.runs[0]).not.toContain('tests/lemmata/old.test.ts');
    expect(result.summary).toMatch(/cheat any-cast at tests\/lemmata\/old\.test\.ts:4/);
    expect(statuses?.get('R-new-001')?.color).toBe('red');
    expect(statuses?.get('R-new-001')?.reasons).toContain('cheat:any-cast');
    expect(statuses?.get('R-demo-002')?.color).toBe('red');
    expect(result.exitCode).toBe(1);
  });
});

describe('verifyRun conformance', () => {
  const casesFor = (rule: string) => ({
    protocol: 1,
    rule,
    outcomes: ['value'],
    examples: [{ id: 'over', input: { paid: 10, asked: 15 }, expect: { value: 10 } }],
  });
  /** A harness that answers every example with the capped refund plus `off`, for the cases file it is handed. */
  const harness = (site: string, off: number) =>
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { createHash } from 'node:crypto';",
      "const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);",
      'const [casesFile, out] = process.argv.slice(2);',
      "const cases = JSON.parse(readFileSync(casesFile, 'utf8'));",
      "const casesHash = createHash('sha256').update(JSON.stringify(sort(cases))).digest('hex');",
      `const results = cases.examples.map((e) => ({ case: e.id, outcome: 'value', value: Math.min(e.input.paid, e.input.asked) + ${off} }));`,
      `writeFileSync(out, JSON.stringify({ protocol: 1, site: '${site}', casesHash, commit: 'abc123', ranAt: new Date().toISOString(), results }));`,
      '',
    ].join(NL);
  const extraRule = [
    '  - id: R-money-002',
    '    statement: A refund is never negative',
    '    source:',
    '      file: spec.md',
    '      line: 4',
    '    kind: limit',
    '    criticality: money',
    '    pinned: {}',
    '    target_level: L2',
    '    witness: null',
    '',
  ].join(NL);
  /** l3-app with R-money-001 at L2 (no mutation needed for green), sites api and web (run) and ios (report). */
  /** Appended to the api harness: after answering, it overwrites the case file it was handed. */
  const tamper = [
    'const fs = await import("node:fs");',
    'try { fs.chmodSync(casesFile, 0o666); } catch {}',
    `try { fs.writeFileSync(casesFile, JSON.stringify({ protocol: 1, rule: 'R-money-001', outcomes: ['value'], examples: [] })); } catch {}`,
    '',
  ].join(NL);
  async function setup(o: { rules: Record<string, string[]>; webOff?: number; withRule002?: boolean; crit002?: string; noCases?: string[]; iosReport?: string; apiTampers?: boolean }): Promise<string> {
    const dir = copyFixture('l3-app');
    const rules = path.join(dir, '.lemmata/rules/money.rules.yaml');
    let yaml = readFileSync(rules, 'utf8').replace(/\r\n/g, NL).replace('    witness: null', `    target_level: L2${NL}    witness: null`);
    if (o.withRule002) yaml = yaml.replace(/\n?$/, NL) + extraRule.replace('criticality: money', `criticality: ${o.crit002 ?? 'money'}`);
    writeFileSync(rules, yaml);
    mkdirSync(path.join(dir, 'harness'));
    writeFileSync(path.join(dir, 'harness/api.mjs'), harness('api', 0) + (o.apiTampers ? tamper : ''));
    writeFileSync(path.join(dir, 'harness/web.mjs'), harness('web', o.webOff ?? 0));
    mkdirSync(path.join(dir, '.lemmata/conformance'));
    for (const id of Object.keys(o.rules)) {
      if (id !== 'R-money-999' && !o.noCases?.includes(id)) writeFileSync(path.join(dir, `.lemmata/conformance/${id}.cases.json`), JSON.stringify(casesFor(id), null, 2) + NL);
    }
    writeFileSync(
      path.join(dir, '.lemmata/config.yaml'),
      [
        'verify:',
        '  mutationMinMutants: 0',
        'conformance:',
        '  sites:',
        '    api:',
        '      label: API',
        "      run: 'node harness/api.mjs {cases} {out}'",
        '    web:',
        '      label: Web',
        "      run: 'node harness/web.mjs {cases} {out}'",
        '    ios:',
        '      label: iOS',
        `      report: '${o.iosReport ?? 'ci/ios-*.json'}'`,
        '  rules:',
        ...Object.entries(o.rules).map(([id, sites]) => `    ${id}: [${sites.join(', ')}]`),
        '',
      ].join(NL),
    );
    await lockAccept(dir, { allowChanges: true });
    return dir;
  }
  const report = (dir: string) => readFileSync(path.join(dir, '.lemmata/reports/money.md'), 'utf8');
  const run = async (dir: string, o: { only?: string[] } = {}) => {
    const progress: string[] = [];
    const r = await verifyRun(dir, vitestAdapter, { mutation: false, conformance: true, onProgress: (l) => progress.push(l), ...o });
    return { ...r, progress: progress.filter((l) => l.startsWith('conformance ')) };
  };

  it('two run sites that both conform: green, each listed as lemmata ran, one progress line per site', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'web'] } });
    const { result, statuses, progress } = await run(dir);
    expect(result.exitCode).toBe(0);
    expect(statuses?.get('R-money-001')).toMatchObject({ color: 'green', reasons: [] });
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('| L2 / L2 · sites 2/2 |');
    const md = report(dir).split('\n');
    expect(md).toContain('- api — ok (lemmata ran, commit abc123)');
    expect(md).toContain('- web — ok (lemmata ran, commit abc123)');
    expect(progress).toHaveLength(2);
    expect(progress[0]).toMatch(/^conformance R-money-001 api: ran in \d+s$/);
    expect(progress[1]).toMatch(/^conformance R-money-001 web: ran in \d+s$/);
    expect(result.summary).toContain(`conformance: 1 rule, 0 failing${NL}`);
    expect(result.summary).toMatch(/^time: .* · conformance \d+\.\ds$/m);
  });

  describe('with a reference function', () => {
    const CASES = '.lemmata/conformance/R-money-001.cases.json';
    const REF = '.lemmata/conformance/R-money-001.reference.ts';
    const reference = "export function reference(input: { paid: number; asked: number }): { outcome: 'value'; value: number } {" + NL + "  return { outcome: 'value', value: Math.min(input.asked, input.paid) };" + NL + '}' + NL;
    /** Locks probes with outcomes; the harness answers probes too, wrongly by `off` at every site. */
    const withReference = async (off: number) => {
      const dir = await setup({ rules: { 'R-money-001': ['api', 'web'] } });
      const cases = JSON.parse(readFileSync(path.join(dir, CASES), 'utf8')) as Record<string, unknown>;
      cases.probeInputs = [{ id: 'p1', input: { paid: 5, asked: 3 }, expect: { value: 3 } }];
      writeFileSync(path.join(dir, CASES), JSON.stringify(cases, null, 2) + NL);
      writeFileSync(path.join(dir, REF), reference);
      for (const site of ['api', 'web']) {
        const file = path.join(dir, `harness/${site}.mjs`);
        writeFileSync(file, readFileSync(file, 'utf8').replace('const results = cases.examples.map(', `const probes = cases.probeInputs.map((e) => ({ case: e.id, outcome: 'value', value: Math.min(e.input.paid, e.input.asked) + ${off} }));${NL}const results = cases.examples.map(`).replace('results }));', 'results: [...results, ...probes] }));'));
      }
      await lockAccept(dir, { allowChanges: true });
      return dir;
    };

    it('sites that agree with it are green, and the report says how strong the cases are', { timeout: 180_000 }, async () => {
      const dir = await withReference(0);
      const { result } = await run(dir);
      expect(result.exitCode).toBe(0);
      expect(report(dir)).toMatch(/^Reference function: cases catch \d+\/\d+ planted mistakes \(examples alone /m);
      expect(report(dir)).toContain(NL + 'Probes by outcome: value 1' + NL);
      expect(report(dir)).toContain('- reference functions reviewed when locked: 1 rule');
    });

    it('sites that all make the same mistake on a probe are red', { timeout: 180_000 }, async () => {
      const dir = await withReference(1);
      const { result, statuses } = await run(dir);
      expect(result.exitCode).toBe(1);
      expect(statuses?.get('R-money-001')?.reasons).toEqual(['conformance-wrong:api:p1', 'conformance-wrong:web:p1']);
      expect(report(dir)).toContain('- p1 — {"paid":5,"asked":3} — value 3 — api: value 4; web: value 4');
    });

    it('a reference that no longer gives the locked outcomes, or is gone, stops the run', { timeout: 180_000 }, async () => {
      const dir = await withReference(0);
      writeFileSync(path.join(dir, REF), reference.replace('Math.min(input.asked, input.paid)', 'input.paid'));
      const changed = await run(dir);
      expect(changed.result.exitCode).toBe(2);
      expect(changed.result.summary).toContain('its probe outcomes are not those of the reference function');
      rmSync(path.join(dir, REF));
      expect((await run(dir)).result.summary).toContain('R-money-001.reference.ts is gone');
    });
  });

  it('a site returning the wrong value: red (money is in blockOn), the case shown with what each site returned', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'web'] }, webOff: 1 });
    const { result, statuses } = await run(dir);
    expect(result.exitCode).toBe(1);
    expect(statuses?.get('R-money-001')?.color).toBe('red');
    expect(statuses?.get('R-money-001')?.reasons).toEqual(['conformance-wrong:web:over']);
    expect(report(dir).split('\n')).toContain('- over — {"paid":10,"asked":15} — value 10 — api: value 10; web: value 11');
    expect(result.summary).toContain(`conformance: 1 rule, 1 failing${NL}`);
  });

  it('a report site with no file: conformance-missing, said in the progress line', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'ios'] } });
    const { statuses, progress } = await run(dir);
    expect(statuses?.get('R-money-001')?.reasons).toContain('conformance-missing:ios');
    expect(statuses?.get('R-money-001')?.color).toBe('red');
    expect(progress).toContain('conformance R-money-001 ios: missing no file matches ci/ios-*.json');
  });

  it('a self-reported result shows its file relative to the root and its age', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'ios'] } });
    const hash = casesHash(casesFor('R-money-001') as CaseFile);
    mkdirSync(path.join(dir, 'ci'));
    const ranAt = new Date(Date.now() - 2 * 86_400_000 - 60_000).toISOString();
    const results = [{ case: 'over', outcome: 'value', value: 10 }];
    writeFileSync(path.join(dir, 'ci/ios-1.json'), JSON.stringify({ protocol: 1, site: 'ios', casesHash: hash, commit: 'def456', ranAt, results }));
    const { result, statuses, progress } = await run(dir);
    expect(statuses?.get('R-money-001')).toMatchObject({ color: 'green', reasons: [] });
    expect(report(dir).split('\n')).toContain('- ios — ok (self-reported ci/ios-1.json, commit def456, 2d ago)');
    expect(progress).toContain('conformance R-money-001 ios: reported 2d ago');
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('| L2 / L2 · sites 2/2 (1 self-reported) |');
    expect(result.summary).toContain(`conformance: 1 rule, 0 failing, 1 passing site self-reported${NL}`);
  });

  it('one report site of two rules reads each rule its own file through {rule}', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['ios'], 'R-money-002': ['ios'] }, withRule002: true, iosReport: 'ci/ios-{rule}.json' });
    mkdirSync(path.join(dir, 'ci'));
    for (const rule of ['R-money-001', 'R-money-002']) {
      const hash = casesHash(casesFor(rule) as CaseFile);
      const results = [{ case: 'over', outcome: 'value', value: 10 }];
      writeFileSync(path.join(dir, `ci/ios-${rule}.json`), JSON.stringify({ protocol: 1, site: 'ios', casesHash: hash, ranAt: new Date().toISOString(), results }));
    }
    const { statuses } = await run(dir);
    expect(statuses?.get('R-money-001')).toMatchObject({ color: 'green', reasons: [] });
    expect(statuses?.get('R-money-002')).toMatchObject({ color: 'green', reasons: [] });
    expect(report(dir).split('\n')).toContain('- ios — ok (self-reported ci/ios-R-money-002.json, 0d ago)');
  });

  it('a harness that overwrites its case file changes neither the next site nor the locked cases', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'web'] }, apiTampers: true });
    const locked = path.join(dir, '.lemmata/conformance/R-money-001.cases.json');
    const before = readFileSync(locked, 'utf8');
    const { statuses } = await run(dir);
    expect(statuses?.get('R-money-001')).toMatchObject({ color: 'green', reasons: [] });
    expect(readFileSync(locked, 'utf8')).toBe(before);
  });

  it('a rule with no tagged tests whose sites conform is green, its level conformance', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-002': ['api', 'web'] }, withRule002: true });
    const { statuses } = await run(dir);
    expect(statuses?.get('R-money-002')).toMatchObject({ color: 'green', reasons: [] });
    expect(rowOf(dir, 'money', 'R-money-002')).toContain('| conformance / L2 · sites 2/2 |');
    // A rule without sites is graded as before.
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('| L2 / L2 |');
  });

  it('a rule with no tagged tests and a wrong site (money blocks): red, exit 1, level still conformance', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-002': ['api', 'web'] }, withRule002: true, webOff: 1 });
    const { result, statuses } = await run(dir);
    expect(result.exitCode).toBe(1);
    expect(statuses?.get('R-money-002')).toMatchObject({ color: 'red', reasons: ['conformance-wrong:web:over'] });
    // No level is reached there, so nothing is "not accepted": the sites count and the color say it.
    expect(rowOf(dir, 'money', 'R-money-002')).toContain('| conformance / L2 · sites 1/2 |');
  });

  it('a wrong site on a rule outside blockOn: yellow, exit 0, the failure counted in the summary', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-002': ['api', 'web'] }, withRule002: true, crit002: 'normal', webOff: 1 });
    const { result, statuses } = await run(dir);
    expect(result.exitCode).toBe(0);
    expect(statuses?.get('R-money-002')).toMatchObject({ color: 'yellow', reasons: ['conformance-wrong:web:over'] });
    expect(result.summary).toContain(`conformance: 1 rule, 1 failing${NL}`);
  });

  it('a run site of a rule with no locked cases is not started: missing, and no-cases', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api'] }, noCases: ['R-money-001'] });
    const { statuses, progress } = await run(dir);
    expect(statuses?.get('R-money-001')?.reasons).toEqual(['conformance-missing:api', 'conformance-no-cases']);
    expect(progress).toEqual(['conformance R-money-001 api: missing no locked cases to run']);
    expect(report(dir).split('\n')).toContain('- api — missing: no locked cases to run');
  });

  it('a reported file in a root folder whose name starts with two dots is shown relative to the root', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['ios'] }, iosReport: '..ci/ios-*.json' });
    mkdirSync(path.join(dir, '..ci'));
    const ranAt = new Date().toISOString();
    const hash = casesHash(casesFor('R-money-001') as CaseFile);
    writeFileSync(path.join(dir, '..ci/ios-1.json'), JSON.stringify({ protocol: 1, site: 'ios', casesHash: hash, ranAt, results: [{ case: 'over', outcome: 'value', value: 10 }] }));
    await run(dir);
    expect(report(dir).split('\n')).toContain('- ios — ok (self-reported ..ci/ios-1.json, 0d ago)');
  });

  it('only: conformance is collected for those rules alone', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api'], 'R-money-002': ['web'] }, withRule002: true });
    const { progress } = await run(dir, { only: ['R-money-001'] });
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatch(/^conformance R-money-001 api: /);
  });

  it('a rule id no rule set has: exit 2 naming it, before any test runs', { timeout: 60_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api'], 'R-money-999': ['web'] } });
    const spy: LanguageAdapter = { ...vitestAdapter, runTests: () => { throw new Error('must not run'); } };
    const { result, statuses } = await verifyRun(dir, spy, { mutation: false, conformance: true });
    expect(result.exitCode).toBe(2);
    expect(statuses).toBeNull();
    expect(result.summary).toContain('R-money-999');
  });

  it('a locked case file that does not load: exit 2 naming the file', { timeout: 60_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api'] } });
    writeFileSync(path.join(dir, '.lemmata/conformance/R-money-001.cases.json'), '{ nope');
    const { result } = await verifyRun(dir, vitestAdapter, { mutation: false, conformance: true });
    expect(result.exitCode).toBe(2);
    expect(result.summary).toContain('R-money-001.cases.json');
  });

  it('without conformance: true (invert) no site is collected', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'web'] }, webOff: 1 });
    const { statuses } = await verifyRun(dir, vitestAdapter, { mutation: false });
    expect(statuses?.get('R-money-001')).toMatchObject({ color: 'green', reasons: [] });
  });

  it('verify --no-mutation still grades conformance', { timeout: 180_000 }, async () => {
    const dir = await setup({ rules: { 'R-money-001': ['api', 'web'] }, webOff: 1 });
    const r = await verify(dir, vitestAdapter, { mutation: false });
    expect(r.exitCode).toBe(1);
    expect(rowOf(dir, 'money', 'R-money-001')).toContain('conformance-wrong:web:over');
    expect(report(dir)).toContain('- api — ok (lemmata ran, commit abc123)');
  });
});
