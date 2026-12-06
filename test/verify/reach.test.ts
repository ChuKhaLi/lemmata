import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { scanReach } from '../../src/verify/reach.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const NL = String.fromCharCode(10);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function copyFixture(name: string): string {
  const fixture = path.resolve(__dirname, '..', 'fixtures', name);
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-reach-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
    cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}
const write = (dir: string, rel: string, lines: string[]) => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), lines.join(NL) + NL);
};

describe('scanReach', () => {
  it('scanReach on sample-app with a reached module calling it() returns one reachedFinding with file, line, code helper-registers-test and text', { timeout: 60_000 }, async () => {
    const dir = copyFixture('sample-app');
    // the store/counter setup of verify.test.ts: a Symbol.for globalThis store in a reached module (no suites)
    write(dir, 'src/store.ts', [
      "const STORE = Symbol.for('sample-app.store');",
      'const s: { n?: number } = ((globalThis as { [STORE]?: { n?: number } })[STORE] ??= {});',
      'export const bump = (): number => (s.n = (s.n ?? 0) + 1);',
    ]);
    write(dir, 'tests/lemmata/store.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { bump } from '../../src/store';",
      "it('store [R-demo-002]', () => { expect(bump()).toBeGreaterThan(0); });",
    ]);
    write(dir, 'src/counter.ts', [
      'export class Counter { static count = 0; bump(): number { return ++(this.constructor as typeof Counter).count; } }',
      'const o: { for?: number } = {};',
      'o.for = 1;',
      'export const S = Symbol;',
    ]);
    write(dir, 'tests/lemmata/counter.test.ts', [
      "import { it, expect } from 'vitest';",
      "import { Counter } from '../../src/counter';",
      "it('counter [R-demo-001]', () => { expect(new Counter().bump()).toBe(1); });",
    ]);
    const config = await loadConfig(dir);
    const scan = await scanReach(dir, config);

    expect(scan.files).toEqual(expect.arrayContaining(['tests/lemmata/store.test.ts', 'tests/lemmata/counter.test.ts']));
    expect(scan.texts.get('tests/lemmata/store.test.ts')).toContain('bump');
    expect(scan.reachedFindings).toHaveLength(1);
    const [f] = scan.reachedFindings;
    expect(f).toMatchObject({ file: 'src/store.ts', line: 2, code: 'helper-registers-test', ruleIds: ['R-demo-002'] });
    expect(f!.text).toContain('globalThis');
    // reached findings are also among all the cheats
    expect(scan.cheats).toContainEqual(f);
  });
});
