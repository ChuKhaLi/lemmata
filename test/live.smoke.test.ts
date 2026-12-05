import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';

// Calls the real model: billed to ANTHROPIC_API_KEY, or to the Claude subscription when the
// claude-code backend is chosen (no key set). Runs only with LEMMATA_LIVE=1, after `pnpm build`.
const cli = resolve(__dirname, '../dist/cli.js');
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type DraftRule = { statement: string; pinned: Record<string, unknown> };

// Copies a fixture to a temp dir (node_modules linked, not copied) and returns a CLI runner for it.
function setup(fixtureName: string, withModules = false) {
  const root = mkdtempSync(join(tmpdir(), 'lemmata-live-'));
  dirs.push(root);
  const fixture = join(__dirname, 'fixtures', fixtureName);
  cpSync(fixture, root, { recursive: true, filter: (s) => !/node_modules/.test(s) });
  if (withModules) symlinkSync(join(fixture, 'node_modules'), join(root, 'node_modules'), 'junction');
  // Hermetic: no Gemini reviewer even when the developer's shell has a key.
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  const sp = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args, '--root', root], { encoding: 'utf8', env });
  const must = (what: string, r: ReturnType<typeof sp>, ok: number[]) =>
    expect(ok, `${what} exited ${r.status}: ${r.stderr}${r.stdout}`).toContain(r.status);
  return { root, sp, must };
}

// Fill every TODO pin with a fixed value so accept cannot stall on a human step.
function fillPins(draftPath: string): DraftRule[] {
  const draft = parse(readFileSync(draftPath, 'utf8')) as { rules: DraftRule[] };
  for (const r of draft.rules) {
    const fallback = /\d+/.exec(r.statement)?.[0] ?? '1';
    for (const k of Object.keys(r.pinned)) if (r.pinned[k] === 'TODO') r.pinned[k] = fallback;
  }
  writeFileSync(draftPath, stringify(draft));
  return draft.rules;
}

// Print the run's cost before the temp dir is removed (an estimate under the claude-code backend).
function printCost(root: string) {
  type CostLine = { costUsd: number; backend?: string };
  const costs = readFileSync(join(root, '.lemmata/costs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as CostLine);
  const total = costs.reduce((sum, c) => sum + c.costUsd, 0);
  const backends = [...new Set(costs.map((c) => c.backend ?? 'api'))].join(',');
  console.log(`live smoke: ${costs.length} calls, $${total.toFixed(4)} (backend ${backends})`);
}

describe.skipIf(!process.env.LEMMATA_LIVE)('live: lock then check-plan on sp-repo', () => {
  it('reports the 50-cover plan line as contradicts or narrows', () => {
    const { root, sp, must } = setup('sp-repo');

    must('lock', sp('lock'), [0]);
    const draftPath = join(root, '.lemmata/drafts/cover-cap.rules.yaml');
    const rules = (parse(readFileSync(draftPath, 'utf8')) as { rules: DraftRule[] }).rules;
    expect(rules.some((r) => /36/.test(r.statement))).toBe(true);

    fillPins(draftPath);
    must('lock --accept', sp('lock', '--accept'), [0]);

    const checked = sp('check-plan', '--plan', 'docs/superpowers/plans/2026-01-03-cover-cap.md');
    must('check-plan', checked, [0, 1]);
    const md = readFileSync(join(root, '.lemmata/reports/cover-cap.plan.md'), 'utf8');
    expect(md.split('\n').some((l) => /\| (contradicts|narrows) \| 15 \|/.test(l)), md).toBe(true);

    printCost(root);
  }, 600_000);
});

describe.skipIf(!process.env.LEMMATA_LIVE)('live: lock, evidence, accept, verify on ev-repo', () => {
  it('drafts witness tests, accepts them and verifies without a tooling error', () => {
    const { root, sp, must } = setup('ev-repo', true);

    must('lock', sp('lock'), [0]);
    const draftPath = join(root, '.lemmata/drafts/cover-cap.rules.yaml');
    fillPins(draftPath);
    // Pin to L2: ev-repo has no Stryker, so L3 mutation is out of scope here (covered by fixtures/l3-app).
    const draft = parse(readFileSync(draftPath, 'utf8')) as { rules: Record<string, unknown>[] };
    for (const r of draft.rules) {
      r.criticality = 'normal';
      delete r.target_level;
    }
    writeFileSync(draftPath, stringify(draft));
    must('lock --accept', sp('lock', '--accept'), [0]);
    must('evidence', sp('evidence'), [0]);
    must('lock --accept (evidence)', sp('lock', '--accept'), [0]);

    const dir = join(root, 'tests/lemmata/cover-cap');
    const tests = existsSync(dir) ? readdirSync(dir).filter((f) => /^R-cover-cap-.*\.test\.ts$/.test(f)) : [];
    expect(tests.length, `no evidence tests in ${dir}`).toBeGreaterThan(0);
    expect(tests.some((f) => readFileSync(join(dir, f), 'utf8').includes('witness('))).toBe(true);

    must('verify', sp('verify'), [0, 1]);
    printCost(root);
  }, 900_000);
});

describe.skipIf(!process.env.LEMMATA_LIVE)('live: init on ev-repo', () => {
  it('audits the code against freshly extracted rules and writes only its report', () => {
    const { root, sp, must } = setup('ev-repo');
    const r = sp('init');
    must('init', r, [0]);
    expect(r.stdout).toMatch(/cover-cap: \d+ violated/);
    expect(existsSync(join(root, '.lemmata/reports/init/cover-cap.md'))).toBe(true);
    expect(existsSync(join(root, '.lemmata/drafts'))).toBe(false);
    expect(existsSync(join(root, '.lemmata/rules'))).toBe(false);
    printCost(root);
  }, 900_000);
});
