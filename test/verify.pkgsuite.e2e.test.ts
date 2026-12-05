import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { vitestAdapter } from '../src/adapters/vitest.js';
import { lockAccept, verifyRun } from '../src/verify.js';
import { skipTempFiles } from './helpers/fixtureFilter.js';

// verifyRun does not open the mutation cache, but keep any cache out of the real user cache dir anyway.
const cacheHome = mkdtempSync(path.join(tmpdir(), 'lemmata-cache-home-'));
process.env.LOCALAPPDATA = cacheHome;
process.env.XDG_CACHE_HOME = cacheHome;

const NL = String.fromCharCode(10);
const fixture = path.resolve(__dirname, 'fixtures', 'pkg-suite-app');
const PKG_NM = 'packages/api/node_modules';

const cleanups: (() => void)[] = [];
afterEach(() => {
  let first: unknown;
  let failed = false;
  for (const c of cleanups.splice(0)) {
    try {
      c();
    } catch (e) {
      if (!failed) {
        failed = true;
        first = e;
      }
    }
  }
  if (failed) throw first;
});

/**
 * A copy of the fixture whose nested package reaches the fixture's installed node_modules through a junction. The
 * junction is unlinked before the copy is removed: a recursive delete through it would empty the real node_modules.
 */
function copyFixture(): string {
  if (!existsSync(path.join(fixture, PKG_NM, 'vitest'))) throw new Error(`run pnpm install in ${path.join(fixture, 'packages/api')} first`);
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-pkg-'));
  const link = path.join(dir, PKG_NM);
  cleanups.push(() => {
    if (linkExists(link)) {
      try {
        unlinkSync(link);
      } catch {
        rmdirSync(link);
      }
    }
    if (linkExists(link)) throw new Error(`left ${dir} in place: could not unlink ${link}`);
    rmSync(dir, { recursive: true, force: true });
  });
  const nm = path.join(fixture, PKG_NM);
  cpSync(fixture, dir, {
    recursive: true,
    filter: (src) => skipTempFiles(src) && path.resolve(src).toLowerCase() !== nm.toLowerCase() && !/[\\/]\.lemmata[\\/](reports|lock\.json)/.test(src),
  });
  symlinkSync(nm, link, 'junction');
  return dir;
}
function linkExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

describe('verify on a repo with a package suite (real vitest run)', () => {
  it("runs its evidence with the package's own config; an import outside the repo is refused by the guard", { timeout: 300_000 }, async () => {
    const dir = copyFixture();
    // R-orders-002's test imports a file next to the copy: outside the repo, so the import guard refuses it. The import
    // is a dynamic one inside the rule's own test, so the refusal is attributed to that rule alone (a top-level import
    // that fails the whole file would leave a cheat no rule owns, which taints every rule).
    const outside = path.join(path.dirname(dir), `pkg-outside-${process.pid}-${Date.now()}.js`);
    writeFileSync(outside, 'export const leaked = 1;' + NL);
    cleanups.push(() => rmSync(outside, { force: true }));
    writeFileSync(
      path.join(dir, 'packages/api/tests/lemmata/orders/R-orders-002.test.ts'),
      [
        "import { expect, it } from 'vitest';",
        "import { witness } from 'lemmata/witness';",
        `const target = ${JSON.stringify(outside)};`,
        "it('keeps line items [R-orders-002]', async () => {",
        "  witness('R-orders-002');",
        '  await expect(import(/* @vite-ignore */ target)).rejects.toThrow();',
        '});',
        '',
      ].join(NL),
    );
    const accepted = await lockAccept(dir);
    expect(accepted.exitCode, accepted.summary).toBe(0);

    const { result, statuses } = await verifyRun(dir, vitestAdapter, { mutation: false });

    // The package suite's rule: graded L2 green from a run in packages/api (its test checks the package's config env).
    const why = result.summary + JSON.stringify([...(statuses ?? [])]);
    expect(statuses?.get('R-orders-001'), why).toMatchObject({ color: 'green', achieved: 'L2' });
    const report = readFileSync(path.join(dir, '.lemmata/reports/orders.md'), 'utf8');
    expect(report.split(NL).find((l) => l.startsWith('| R-orders-001 '))).toContain('🟢 green');
    // The report lists the tests of a rule that is not green, by repo-relative path (not package-relative).
    expect(report).toContain('- packages/api/tests/lemmata/orders/R-orders-002.test.ts — keeps line items [R-orders-002] — pass');
    expect(result.summary.split(NL)).toContain('api suite: witness meta');
    expect(result.summary).not.toContain('no runtime import guard');

    // The rule whose test imports a file outside the repo: refused by the runtime import guard, never green.
    const r2 = statuses?.get('R-orders-002');
    expect(r2?.color, why).toBe('red');
    expect(r2?.reasons, why).toContain('cheat:runtime-refused-import(outside)');
    expect(result.summary).toContain('import guard refused 1 import(s):');
    expect(result.summary).toMatch(/packages\/api\/tests\/lemmata\/orders\/R-orders-002\.test\.ts -> .*\(outside\)/);
  });
});
