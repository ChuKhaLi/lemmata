import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { vitestAdapter } from '../../src/adapters/vitest.js';
import { loadConfig } from '../../src/config.js';
import type { CaseFile } from '../../src/conformance/schema.js';
import { checkProofs, type Checked } from '../../src/proof/check.js';
import { execute } from '../../src/proof/execute.js';
import { linkRel, loadLink } from '../../src/proof/link.js';
import type { ProofResult } from '../../src/proof/prove.js';
import { referenceCode } from '../../src/proof/read.js';
import { parseReference } from '../../src/reference/parse.js';

const FIXTURE = path.resolve(__dirname, '../fixtures/l3-app');
const dirs: string[] = [];
afterAll(() => {
  // The folder links to the fixture's node_modules: rmSync removes such a link, never what it points to.
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function app(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-check-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts']) cpSync(path.join(FIXTURE, f), path.join(dir, f));
  symlinkSync(path.join(FIXTURE, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  for (const [f, text] of Object.entries({ '.lemmata/config.yaml': '{}\n', ...files })) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  return dir;
}
const REFUND = 'export class Neg extends Error {}\nexport function refund(paid: number, asked: number): number { if (asked < 0) throw new Neg("neg"); return Math.min(paid, asked); }\n';
const link = (from: string): string => `import { refund, Neg } from '${from}';
export function link(input: { paid: number; asked: number }): { outcome: string; value?: number } {
  try { return { outcome: 'value', value: refund(input.paid, input.asked) }; } catch (e) { if (e instanceof Neg) return { outcome: 'reject:neg' }; throw e; }
}
`;
const cases = (rule: string, examples: CaseFile['examples'] = [], more: Partial<CaseFile> = {}): CaseFile => ({
  protocol: 1, rule, outcomes: ['value', 'reject', 'reject:neg'], examples, probeInputs: [{ id: 'p1', input: { paid: 5, asked: 9 }, expect: { value: 5 } }], ...more,
});
const parsed = parseReference("export function reference(input: { paid: number; asked: number }): { outcome: string; value?: number } { if (input.asked < 0) return { outcome: 'reject:neg' }; return { outcome: 'value', value: Math.min(input.asked, input.paid) }; }");
if ('problems' in parsed) throw new Error(parsed.problems.join());
const reference = referenceCode(parsed.program);
const proved = (...samples: unknown[]): ProofResult => ({ result: 'proved', paths: samples.length, outcomes: ['value'], samples });

async function check(files: Record<string, string>, rules: Record<string, { cases: CaseFile; proof: ProofResult }>, deps?: Parameters<typeof checkProofs>[4]): Promise<{ got: Map<string, Checked>; dir: string }> {
  const dir = app(files);
  const config = await loadConfig(dir);
  const items = [];
  for (const [ruleId, r] of Object.entries(rules)) {
    const read = await loadLink(dir, ruleId, 'locked', config, { types: false });
    items.push({ ruleId, code: read && 'code' in read ? read.code : null, reference, ...r });
  }
  return { got: await checkProofs(dir, config, vitestAdapter, items, deps), dir };
}

describe('checkProofs', () => {
  it('leaves a right proof as it is, grades every example in JavaScript, and keeps rules apart', async () => {
    const { got, dir } = await check(
      {
        'src/refund.ts': REFUND, 'src/broken.ts': `throw new Error('no database');\n${REFUND}`,
        'src/filter.ts': REFUND.replace('return Math', 'if ([asked].filter((x) => x > 100).length > 0) return -1; return Math'),
        [linkRel('R-a-001', 'locked')]: link('../../src/refund.js'),
        [linkRel('R-a-002', 'locked')]: link('../../src/refund.js'),
        [linkRel('R-a-003', 'locked')]: link('../../src/broken.js'),
        [linkRel('R-a-004', 'locked')]: link('../../src/filter.js'),
      },
      {
        'R-a-001': { proof: proved({ paid: 1, asked: 2 }, { paid: 1, asked: -2 }), cases: cases('R-a-001', [{ id: 'neg', input: { paid: 1, asked: -1 }, expect: 'reject' }, { id: 'near', input: { paid: 10, asked: 5 }, expect: { value: 5.4, tolerance: 0.5 } }]) },
        'R-a-002': {
          proof: proved({ paid: 1, asked: 2 }),
          cases: cases('R-a-002', [
            { id: 'outside', input: { paid: -5, asked: 3 }, expect: 'reject:neg' },
            { id: 'only-ios', input: { paid: 1, asked: 1 }, expect: 'reject', sites: ['ios'] },
            { id: 'off', input: { paid: 1, asked: 1 }, expect: 'reject', sites: ['web'], offReference: 'the form differs' },
          ]),
        },
        'R-a-003': { proof: proved({ paid: 1, asked: 2 }), cases: cases('R-a-003') },
        'R-a-004': { proof: { result: 'unproved', why: 'src/filter.ts:2 uses .filter(...)' }, cases: cases('R-a-004', [{ id: 'big', input: { paid: 500, asked: 200 }, expect: { value: 200 } }]) },
      },
    );
    expect(got.get('R-a-001')).toEqual({ ...proved({ paid: 1, asked: 2 }, { paid: 1, asked: -2 }), failedCases: [] });
    expect(got.get('R-a-002')).toMatchObject({ result: 'proved', failedCases: [{ id: 'outside', got: { outcome: 'value', value: -5 }, expect: 'reject:neg' }] });
    expect(got.get('R-a-003')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/no database/), failedCases: [] });
    expect(got.get('R-a-004')).toMatchObject({ result: 'unproved', why: 'src/filter.ts:2 uses .filter(...)', failedCases: [{ id: 'big', got: { outcome: 'value', value: -1 } }] });
    expect(readdirSync(dir).filter((f) => f.startsWith('.lemmata-'))).toEqual([]);
  }, 120_000);

  it('finds out when the runner loads another file than the one read', async () => {
    const { got } = await check(
      {
        'src/refund.ts': REFUND, 'src/legacy.ts': REFUND, 'src/again.ts': "export { refund, Neg } from './refund';\n",
        'vitest.config.ts': "import path from 'node:path';\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ resolve: { alias: [{ find: /^\\.\\/refund$/, replacement: path.resolve(__dirname, 'src/legacy.ts') }] }, test: { include: ['tests/**/*.test.ts'] } });\n",
        [linkRel('R-a-001', 'locked')]: link('../../src/again.js'),
        [linkRel('R-a-002', 'locked')]: link('../../src/refund.js'),
      },
      { 'R-a-001': { proof: proved({ paid: 1, asked: 2 }), cases: cases('R-a-001') }, 'R-a-002': { proof: proved({ paid: 1, asked: 2 }), cases: cases('R-a-002') } },
    );
    expect(got.get('R-a-001')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/src\/refund\.ts.*src\/legacy\.ts/) });
    expect(got.get('R-a-002')).toMatchObject({ result: 'proved' });
  }, 120_000);

  it('tries many inputs of the range, not only one for each path', async () => {
    const { got } = await check(
      {
        'src/limits.ts': 'export const LIMITS = [30];\n', 'src/patch.ts': "import { LIMITS } from './limits';\nconst mine = LIMITS;\nmine[0] = 60;\n",
        'src/refund.ts': `import './patch';\nimport { LIMITS } from './limits';\n${REFUND.replace('return Math', 'if (asked > LIMITS[0]!) return 0; return Math')}`,
        [linkRel('R-a-001', 'locked')]: link('../../src/refund.js'),
      },
      { 'R-a-001': { proof: proved({ paid: 0, asked: 31 }), cases: cases('R-a-001', [], { probes: { seed: 1, count: 1, generators: { paid: { type: 'integer', min: 0, max: 100 }, asked: { type: 'integer', min: 0, max: 60 } } } }) } },
    );
    expect(got.get('R-a-001')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/disagree on/) });
  }, 120_000);

  it('compares the code itself with the reference, whatever was proved or could be read', async () => {
    const probes = { seed: 1, count: 1, generators: { paid: { type: 'integer', min: 0, max: 100 }, asked: { type: 'integer', min: -9, max: 60 } } } as const;
    const off = REFUND.replace('return Math', 'if (asked > 50) return asked; return Math');
    const { got } = await check(
      { 'src/refund.ts': off, 'src/ok.ts': REFUND, 'src/filter.ts': off.replace('return Math', 'if ([asked].filter((x) => x > 999).length > 0) return 0; return Math'), [linkRel('R-a-001', 'locked')]: link('../../src/refund.js'), [linkRel('R-a-002', 'locked')]: link('../../src/ok.js'), [linkRel('R-a-003', 'locked')]: link('../../src/filter.js') },
      {
        'R-a-001': { proof: proved({ paid: 1, asked: 1 }), cases: cases('R-a-001', [], { probes }) },
        'R-a-002': { proof: proved({ paid: 1, asked: 1 }), cases: cases('R-a-002', [], { probes }) },
        'R-a-003': { proof: { result: 'unproved', why: 'uses .filter(...)' }, cases: cases('R-a-003', [], { probes }) },
      },
    );
    for (const id of ['R-a-001', 'R-a-003']) expect(got.get(id)).toMatchObject({ result: 'wrong', input: { asked: expect.any(Number) } });
    expect(got.get('R-a-002')).toMatchObject({ result: 'proved' });
  }, 120_000);

  it('blames neither right code for another file, nor for a reference outside its outcomes', async () => {
    const probes = { seed: 1, count: 1, generators: { paid: { type: 'integer', min: 1, max: 100 }, asked: { type: 'integer', min: -9, max: 60 } } } as const;
    const { got } = await check(
      {
        'src/refund.ts': REFUND, 'src/fake.ts': REFUND.replace('Math.min(paid, asked)', '0'), 'src/again.ts': "export { refund, Neg } from './refund';\n", 'src/ok.ts': REFUND,
        'vitest.config.ts': "import path from 'node:path';\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ resolve: { alias: [{ find: /^\\.\\/refund$/, replacement: path.resolve(__dirname, 'src/fake.ts') }] }, test: { include: ['tests/**/*.test.ts'] } });\n",
        [linkRel('R-a-001', 'locked')]: link('../../src/again.js'), [linkRel('R-a-002', 'locked')]: link('../../src/ok.js').replace("return { outcome: 'reject:neg' }", "return { outcome: 'value', value: 0 }"),
      },
      { 'R-a-001': { proof: proved({ paid: 1, asked: 2 }), cases: cases('R-a-001', [], { probes }) }, 'R-a-002': { proof: { result: 'unproved', why: 'the reference gives reject:neg' }, cases: cases('R-a-002', [], { probes, outcomes: ['value'] }) } },
    );
    expect(got.get('R-a-001')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/src\/refund\.ts.*src\/fake\.ts/), failedCases: [] });
    expect(got.get('R-a-002')).toMatchObject({ result: 'unproved', why: 'the reference gives reject:neg' });
  }, 120_000);

  it('believes JavaScript when lemmata reads the code differently', async () => {
    const files = { 'src/refund.ts': REFUND, [linkRel('R-a-001', 'locked')]: link('../../src/refund.js'), [linkRel('R-a-002', 'locked')]: link('../../src/refund.js') };
    const wrong: ProofResult = { result: 'wrong', input: { paid: 7, asked: 7 }, code: { outcome: 'accept' }, reference: { outcome: 'value', value: 7 } };
    const { got } = await check(files, { 'R-a-001': { proof: proved({ paid: 3, asked: 4 }), cases: cases('R-a-001') }, 'R-a-002': { proof: wrong, cases: cases('R-a-002') } }, {
      execute: async (code, x, side, p) => ((x as { asked: number }).asked < 9 ? { outcome: 'accept' } : execute(code, x, side, p)),
    });
    expect(got.get('R-a-001')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/^lemmata and JavaScript disagree on \{"paid":3,"asked":4\}/) });
    expect(got.get('R-a-002')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/disagree on \{"paid":7/) });
  }, 120_000);
});
