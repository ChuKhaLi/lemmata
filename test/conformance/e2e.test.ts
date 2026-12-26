import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { vitestAdapter } from '../../src/adapters/vitest.js';
import { draftCases } from '../../src/conformance/draft.js';
import { parseResultFile } from '../../src/conformance/results.js';
import { CaseFileSchema } from '../../src/conformance/schema.js';
import { casesHash, loadCases } from '../../src/conformance/store.js';
import { CostMeter } from '../../src/llm/meter.js';
import { acceptDrafts } from '../../src/lock/draft.js';
import { lockAccept, verifyRun } from '../../src/verify.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

// `verifyRun` may open the mutation score cache; keep it out of the real user cache dir.
const cacheHome = mkdtempSync(path.join(tmpdir(), 'lemmata-cache-home-'));
process.env.LOCALAPPDATA = cacheHome;
process.env.XDG_CACHE_HOME = cacheHome;

const NL = String.fromCharCode(10);
const RULE = 'R-money-001';
const HARNESS_DOC = readFileSync(path.resolve(__dirname, '../../docs/conformance-harness.md'), 'utf8').replace(/\r\n/g, NL);
const block = (lang: string, nth = 0): string => {
  const m = [...HARNESS_DOC.matchAll(new RegExp('```' + lang + NL + '([\\s\\S]*?)```', 'g'))][nth];
  if (!m) throw new Error(`no ${lang} block ${nth} in docs/conformance-harness.md`);
  return m[1]!;
};
const toJs = (source: string): string =>
  ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The real code of the `api` site: the fixture's refund, plus a check that rejects a negative request. */
const REFUND_CHECK = [
  '',
  'export function refund(paid: number, asked: number): number {',
  "  if (asked < 0) throw new RangeError('negative');",
  '  return clampRefund(paid, asked);',
  '}',
  '',
].join(NL);

/** The `web` site: a form that only knows accept/reject, so its outcomeMap coarsens `reject:*`. */
const WEB_HARNESS = [
  "import { readFileSync, writeFileSync } from 'node:fs';",
  'const [casesFile, out] = process.argv.slice(2);',
  "const cases = JSON.parse(readFileSync(casesFile, 'utf8'));",
  'const results = [...cases.examples, ...(cases.probeInputs ?? [])].map((c) =>',
  "  c.input.asked < 0 ? { case: c.id, outcome: 'reject' } : { case: c.id, outcome: 'value', value: Math.max(0, Math.min(c.input.asked, c.input.paid)) });",
  "writeFileSync(out, JSON.stringify({ protocol: 1, site: 'web', casesHash: process.env.LEMMATA_CASES_HASH, ranAt: new Date().toISOString(), results }));",
  '',
].join(NL);

const answer = {
  outcomes: ['value', 'reject:negative'],
  valueMeaning: 'the amount paid back',
  examples: [
    { id: 'under', inputJson: '{"paid":100,"asked":40}', expect: 'value:40', tolerance: null, sites: [], notApplicable: [] },
    { id: 'over', inputJson: '{"paid":100,"asked":250}', expect: 'value:100', tolerance: null, sites: [], notApplicable: [] },
    { id: 'at-limit', inputJson: '{"paid":100,"asked":100}', expect: 'value:100', tolerance: null, sites: [], notApplicable: [] },
    { id: 'negative', inputJson: '{"paid":100,"asked":-5}', expect: 'reject:negative', tolerance: null, sites: [], notApplicable: [] },
  ],
  probes: {
    count: 20,
    generatorsJson: JSON.stringify({ paid: { type: 'integer', min: 0, max: 1000, edge: [0] }, asked: { type: 'integer', min: -10, max: 2000, edge: [-1, 0] } }),
  },
};

/**
 * l3-app at L2 with three sites for R-money-001: `api` runs the TypeScript harness of the docs, `web` a form harness
 * with an outcomeMap, `ios` reports from its own CI. Cases drafted by the (fake) model and locked.
 */
async function setup(): Promise<string> {
  const fixture = path.resolve(__dirname, '../fixtures/l3-app');
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-e2e-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
    cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  writeFileSync(path.join(dir, 'spec.md'), ['# Money', '', 'A refund never exceeds the amount paid; a negative request is rejected.', ''].join(NL));
  const rules = path.join(dir, '.lemmata/rules/money.rules.yaml');
  writeFileSync(rules, readFileSync(rules, 'utf8').replace(/\r\n/g, NL).replace('    witness: null', `    target_level: L2${NL}    witness: null`));
  writeFileSync(path.join(dir, 'src/refund.ts'), readFileSync(path.join(dir, 'src/refund.ts'), 'utf8') + REFUND_CHECK);

  mkdirSync(path.join(dir, 'harness'));
  writeFileSync(path.join(dir, 'harness/refund.mjs'), toJs(readFileSync(path.join(dir, 'src/refund.ts'), 'utf8')));
  // The docs' example as written; only its import points at the compiled copy of the real code.
  writeFileSync(path.join(dir, 'harness/api.mjs'), toJs(block('ts').replace("'../src/refund.js'", "'./refund.mjs'")));
  writeFileSync(path.join(dir, 'harness/web.mjs'), WEB_HARNESS);
  writeFileSync(
    path.join(dir, '.lemmata/config.yaml'),
    [
      'verify:',
      '  mutationMinMutants: 0',
      'conformance:',
      '  sites:',
      '    api:',
      '      label: TypeScript API',
      '      run: node harness/api.mjs',
      '    web:',
      '      label: Web form',
      `      run: 'node harness/web.mjs "{cases}" "{out}"'`,
      '      outcomeMap:',
      "        'reject:*': reject",
      '    ios:',
      '      label: iOS app',
      '      report: ci/ios-*.json',
      '  rules:',
      `    ${RULE}: [api, web, ios]`,
      '',
    ].join(NL),
  );
  expect((await lockAccept(dir, { allowChanges: true })).exitCode).toBe(0);

  const meter = new CostMeter(dir, 100);
  const drafted = await draftCases(dir, { llm: fakeLlm({ [`conformance:${RULE}`]: answer }, { meter }), meter }, [RULE]);
  expect(drafted.summary).toContain(`${RULE}: 4 examples, 20 probes`);
  const accepted = await acceptDrafts(dir, { allowChanges: false });
  expect(accepted.summary).toContain(`.lemmata/conformance/${RULE}.cases.json`);
  expect(accepted.exitCode).toBe(0);
  return dir;
}

/** What the iOS CI would write: the right answer for every case, except `wrongProbe` (when given) off by one. */
async function writeIosReport(dir: string, wrongProbe?: string): Promise<void> {
  const cases = (await loadCases(dir, RULE, 'locked'))!;
  const results = [...cases.examples, ...(cases.probeInputs ?? [])].map((c) => {
    const { paid, asked } = c.input as { paid: number; asked: number };
    if (asked < 0) return { case: c.id, outcome: 'reject:negative' };
    return { case: c.id, outcome: 'value', value: Math.max(0, Math.min(asked, paid)) + (c.id === wrongProbe ? 1 : 0) };
  });
  mkdirSync(path.join(dir, 'ci'), { recursive: true });
  const file = { protocol: 1, site: 'ios', casesHash: casesHash(cases), commit: 'e1f2a3b', ranAt: new Date().toISOString(), results };
  writeFileSync(path.join(dir, 'ci/ios-1.json'), JSON.stringify(file, null, 2));
}

/** The first probe whose answer is a value (not a reject), so adding one to it is a divergence. */
async function valueProbe(dir: string): Promise<string> {
  const cases = (await loadCases(dir, RULE, 'locked'))!;
  return cases.probeInputs!.find((p) => (p.input as { asked: number }).asked >= 0)!.id;
}

describe('conformance end to end', () => {
  it('draft, lock, verify: a diverging self-reported probe makes the rule red, fixing the file makes it green', { timeout: 300_000 }, async () => {
    const dir = await setup();
    const probe = await valueProbe(dir);
    await writeIosReport(dir, probe);

    const red = await verifyRun(dir, vitestAdapter, { mutation: false, conformance: true });
    expect(red.statuses?.get(RULE)).toMatchObject({ color: 'red', reasons: [`conformance-diverge:api/ios:${probe}`] });
    expect(red.result.exitCode).toBe(1);
    const report = readFileSync(path.join(dir, '.lemmata/reports/money.md'), 'utf8').split('\n');
    expect(report).toContain('- api — failing (lemmata ran)');
    expect(report).toContain('- web — ok (lemmata ran)');
    expect(report).toContain('- ios — failing (self-reported ci/ios-1.json, commit e1f2a3b, 0d ago)');

    await writeIosReport(dir);
    const green = await verifyRun(dir, vitestAdapter, { mutation: false, conformance: true });
    expect(green.statuses?.get(RULE)).toMatchObject({ color: 'green', reasons: [] });
    expect(green.result.exitCode).toBe(0);
    expect(green.result.summary).toContain(`conformance: 1 rule, 0 failing, 1 passing site self-reported${NL}`);

    // The TypeScript harness of the docs, run as a report site's CI would (no LEMMATA_CASES_HASH), hashes like lemmata,
    // integer-like keys included.
    const locked = (await loadCases(dir, RULE, 'locked'))!;
    const odd = { ...locked, probeInputs: [{ id: 'k', input: { a: 1, '10': 2, '9': 3, é: 4 } }] };
    const oddFile = path.join(dir, 'odd.cases.json');
    writeFileSync(oddFile, JSON.stringify(odd));
    const env = { ...process.env };
    delete env.LEMMATA_CASES_HASH;
    const ran = spawnSync(process.execPath, ['harness/api.mjs', oddFile, path.join(dir, 'odd.out.json')], { cwd: dir, env, encoding: 'utf8' });
    expect(ran.stderr).toBe('');
    expect(parseResultFile(readFileSync(path.join(dir, 'odd.out.json'), 'utf8'), 'odd').casesHash).toBe(casesHash(odd));
  });

  const python = ['python3', 'python'].find((bin) => spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout?.startsWith('Python 3'));
  const story = (id: string, steps: unknown[], said: string[], end: unknown) => ({ id, input: { start: { open: true, qty: 1 }, steps }, expect: { value: { steps: said, end } } });
  const STORIES = CaseFileSchema.parse({
    protocol: 1, rule: RULE, outcomes: ['value'], stepOutcomes: ['accept', 'reject:closed', 'reject:zero'],
    examples: [
      story('in-order', [{ do: 'edit', qty: 3 }, { do: 'cancel' }], ['accept', 'accept'], { open: false, qty: 3 }),
      story('late', [{ do: 'cancel' }, { do: 'edit', qty: 3 }, { do: 'cancel' }], ['accept', 'reject:closed', 'reject:closed'], { open: false, qty: 1 }),
      story('zero', [{ do: 'edit', qty: 0 }], ['reject:zero'], { open: true, qty: 1 }),
      story('crash', [{ do: 'edit', qty: 1 }, { do: 'edit', qty: -1 }], ['accept', 'accept'], { open: true, qty: 1 }),
      story('nothing', [], [], { open: true, qty: 1 }),
    ],
  });
  const answers = STORIES.examples.map((e) => (e.id === 'crash' ? { case: e.id, error: expect.stringMatching(/^step 2: .*below zero/) } : { case: e.id, outcome: 'value', value: (e.expect as { value: unknown }).value }));
  const inDir = (files: Record<string, string>): string => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-e2e-'));
    dirs.push(dir);
    for (const [f, text] of Object.entries({ ...files, 'in.json': JSON.stringify(STORIES) })) writeFileSync(path.join(dir, f), text);
    return dir;
  };
  const resultOf = (dir: string, bin: string, file: string) => {
    const env = { ...process.env };
    delete env.LEMMATA_CASES_HASH;
    const r = spawnSync(bin, [file, 'in.json', 'out.json'], { cwd: dir, env, encoding: 'utf8' });
    expect(r.stderr).toBe('');
    return parseResultFile(readFileSync(path.join(dir, 'out.json'), 'utf8'), 'out.json');
  };
  it('the TypeScript harness of the docs with its part for sequences plays them on fresh state', () => {
    const own = block('ts', 1).replace("'../src/order.js'", "'./order.mjs'");
    const whole = block('ts').replace(/import \{ refund \}.*\n/, '').replace(/function outcomeOf[\s\S]*?\n\}\n/, '');
    expect(whole).not.toContain('refund');
    const order = `export class OrderError extends Error { constructor(code) { super(code); this.code = code; } }
export class Order {
  constructor({ open, qty }) { this.open = open; this.qty = qty; }
  edit(qty) { if (!this.open) throw new OrderError('closed'); if (qty === 0) throw new OrderError('zero'); if (qty < 0) throw new Error('below zero'); this.qty = qty; }
  cancel() { if (!this.open) throw new OrderError('closed'); this.open = false; }
}`;
    const got = resultOf(inDir({ 'api.mjs': toJs(own + whole), 'order.mjs': order }), process.execPath, 'api.mjs');
    expect(got.results).toEqual(answers);
    expect(got.casesHash).toBe(casesHash(STORIES));
  });
  it.skipIf(python === undefined)('so does the Python one', () => {
    const own = block('python', 1);
    const whole = block('python').replace(/from refund.*\n/, '').replace(/def outcome_of[\s\S]*?\n\n/, '');
    expect(whole).not.toContain('refund');
    const order = ['class OrderError(Exception):', '    def __init__(self, code): self.code = code', 'class Order:', '    def __init__(self, open, qty): self.open, self.qty = open, qty', '    def edit(self, qty):', "        if not self.open: raise OrderError('closed')", "        if qty == 0: raise OrderError('zero')", "        if qty < 0: raise RuntimeError('below zero')", '        self.qty = qty', '    def cancel(self):', "        if not self.open: raise OrderError('closed')", '        self.open = False', ''].join(NL);
    const got = resultOf(inDir({ 'harness.py': own + whole, 'order.py': order }), python!, 'harness.py');
    expect(got.results).toEqual(answers);
    expect(got.casesHash).toBe(casesHash(STORIES));
  });

  it.skipIf(python === undefined)('the Python harness of the docs computes the same casesHash as lemmata', { timeout: 120_000 }, async () => {
    const dir = await setup();
    const py = path.join(dir, 'harness-py');
    mkdirSync(py);
    writeFileSync(path.join(py, 'harness.py'), block('python'));
    writeFileSync(
      path.join(py, 'refund.py'),
      ['def refund(paid, asked):', '    if asked < 0:', '        raise ValueError("negative")', '    return max(0, min(asked, paid))', ''].join(NL),
    );
    const env = { ...process.env };
    delete env.LEMMATA_CASES_HASH;
    const runPy = (cases: string, out: string) => {
      const r = spawnSync(python!, ['harness.py', cases, out], { cwd: py, env, encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      return parseResultFile(readFileSync(out, 'utf8'), out);
    };

    const locked = (await loadCases(dir, RULE, 'locked'))!;
    const result = runPy(path.join(dir, `.lemmata/conformance/${RULE}.cases.json`), path.join(py, 'out.json'));
    expect(result).toMatchObject({ protocol: 1, site: 'ios', casesHash: casesHash(locked) });
    expect(result.results).toContainEqual({ case: 'negative', outcome: 'reject:negative' });
    expect(result.results).toContainEqual({ case: 'over', outcome: 'value', value: 100 });

    // Numbers JavaScript and Python write differently, and keys whose order differs by code point and by UTF-16 unit.
    const odd = {
      ...locked,
      probeInputs: [
        { id: 'n', input: { b: [0.1, 1e-7, 0.00001, 1.5e-5, 123456.789, 1e21, 2.5e25, -0.000001, 1e16, 1.5e16, -3.25] } },
        { id: 's', input: { é: 'é中😀\n"\\', Z: 1, a: 2, '😀': 3, '！': 4, '\u0001': true, n: null, '10': 'ten', '9': 'nine' } },
      ],
    };
    const oddFile = path.join(py, 'odd.cases.json');
    writeFileSync(oddFile, JSON.stringify(odd, null, 2));
    expect(runPy(oddFile, path.join(py, 'odd.out.json')).casesHash).toBe(casesHash(odd));
  });
});
