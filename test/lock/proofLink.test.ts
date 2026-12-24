import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { acceptDrafts } from '../../src/lock/draft.js';
import { readLock } from '../../src/lock/lock.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const put = (dir: string, files: Record<string, string | null>): void => {
  for (const [f, text] of Object.entries(files)) {
    const file = path.join(dir, f);
    if (text === null) rmSync(file);
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
};
const rule = (id: string, more = ''): string => `  - id: ${id}\n    statement: Pay at most what was paid\n    source: { file: spec.md, line: 1 }\n    kind: limit\n    criticality: money\n    target_level: L4\n    pinned: {}\n    witness: null\n${more}`;
const RULES = `spec: spec.md\nspecId: pay\nrules:\n${rule('R-pay-001')}${rule('R-pay-002')}${rule('R-pay-003', '    supersededBy: { rules: [R-pay-001], reason: merged }\n')}`;
const CASES = JSON.stringify({
  protocol: 1, rule: 'R-pay-001', outcomes: ['value', 'reject:neg'], examples: [{ id: 'some', input: { paid: 5, asked: 9 }, expect: { value: 5 } }],
  probes: { seed: 1, count: 5, generators: { paid: { type: 'integer', min: 0, max: 100 }, asked: { type: 'integer', min: -5, max: 100 } } },
});
const REFERENCE = "type Input = { paid: number; asked: number };\ntype Outcome = { outcome: 'reject:neg' } | { outcome: 'value'; value: number };\nexport function reference(input: Input): Outcome {\n  if (input.asked < 0) return { outcome: 'reject:neg' };\n  return { outcome: 'value', value: Math.min(input.asked, input.paid) };\n}\n";
const CODE = "export class Neg extends Error {}\nexport function pay(paid: number, asked: number): number {\n  if (asked < 0) throw new Neg('neg');\n  return Math.min(paid, asked);\n}\n";
const LINK = "import { Neg, pay } from '../../src/pay.js';\ntype Input = { paid: number; asked: number };\nexport function link(input: Input): { outcome: string; value?: number } {\n  try { return { outcome: 'value', value: pay(input.paid, input.asked) }; } catch (e) { if (e instanceof Neg) return { outcome: 'reject:neg' }; throw e; }\n}\n";
const draft = (kind: string, id = 'R-pay-001'): string => `.lemmata/drafts/${id}.${kind}`;
const locked = (kind: string, id = 'R-pay-001'): string => `.lemmata/conformance/${id}.${kind}`;
const DRAFTS = { [draft('cases.json')]: CASES, [draft('reference.ts')]: REFERENCE, [draft('link.ts')]: LINK };

/** A repo whose rules are locked, plus the files given. */
async function app(files: Record<string, string | null>, config = '{}\n'): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-lock-link-'));
  dirs.push(dir);
  put(dir, { 'package.json': '{}', 'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2022' } }), 'spec.md': 'Pay at most what was paid\n', 'src/pay.ts': CODE, '.lemmata/config.yaml': config, '.lemmata/rules/pay.rules.yaml': RULES });
  const first = await acceptDrafts(dir, { allowChanges: false });
  expect(first.exitCode, first.summary).toBe(0);
  put(dir, files);
  return dir;
}
const accept = (dir: string, allowChanges = true) => acceptDrafts(dir, { allowChanges });
async function linked(): Promise<string> {
  const dir = await app(DRAFTS);
  const r = await accept(dir);
  expect(r.exitCode, r.summary).toBe(0);
  return dir;
}

describe('accepting a link', () => {
  it('locks cases, reference and link of a rule without sites', async () => {
    const dir = await app(DRAFTS);
    const refused = await accept(dir, false);
    expect(refused.exitCode).toBe(2);
    expect(refused.summary).toContain('proof: R-pay-001 link added');
    const r = await accept(dir);
    expect(r.exitCode, r.summary).toBe(0);
    expect(r.summary).toContain('Accepted 1 link(s):\n  .lemmata/conformance/R-pay-001.link.ts');
    expect(existsSync(path.join(dir, '.lemmata/drafts'))).toBe(false);
    const files = Object.keys((await readLock(dir))!.files);
    for (const k of ['cases.json', 'reference.ts', 'link.ts']) expect(files).toContain(locked(k));
    expect(JSON.parse(readFileSync(path.join(dir, locked('cases.json')), 'utf8')).probeInputs[0]).toHaveProperty('expect');
  });
  it('--spec takes the link with its rule', async () => {
    const dir = await app(DRAFTS);
    const r = await acceptDrafts(dir, { allowChanges: true, spec: 'pay' });
    expect(r.exitCode, r.summary).toBe(0);
    expect(existsSync(path.join(dir, draft('link.ts')))).toBe(false);
    expect(existsSync(path.join(dir, locked('link.ts')))).toBe(true);
  });
  it('accepts one whose code cannot be followed: that is for the proof to say', async () => {
    const dir = await app({ ...DRAFTS, 'src/pay.ts': CODE.replace('return Math', 'if ([asked].filter((x) => x > 5).length > 0) return 5;\n  return Math') });
    const r = await accept(dir);
    expect(r.exitCode, r.summary).toBe(0);
  });

  it.each<[string, Record<string, string | null>, RegExp]>([
    ['no cases', { [draft('reference.ts')]: REFERENCE, [draft('link.ts')]: LINK }, /R-pay-001 has no case set/],
    ['no reference', { [draft('cases.json')]: CASES, [draft('link.ts')]: LINK }, /R-pay-001.*no reference/],
    ['a link that decides', { ...DRAFTS, [draft('link.ts')]: LINK.replace('pay(input.paid', 'pay(input.paid - 1') }, /link\.ts:4 .*before the call/],
    ['a link with a type error', { ...DRAFTS, [draft('link.ts')]: LINK.replace('pay(input.paid', "pay('1'") }, /link\.ts:4 .*not assignable/],
    ['a link of a rule that is not there', { ...DRAFTS, [draft('link.ts', 'R-pay-009')]: LINK }, /R-pay-009 is not a locked rule/],
    ['a link of a superseded rule', { ...DRAFTS, [draft('link.ts', 'R-pay-003')]: LINK }, /R-pay-003 is superseded/],
  ])('refuses %s, whatever the flag', async (_name, files, why) => {
    const dir = await app(files);
    const r = await accept(dir);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(why);
    expect(existsSync(path.join(dir, '.lemmata/conformance'))).toBe(false);
  });
  it('refuses cases of a rule with neither sites nor a link', async () => {
    const r = await accept(await app({ [draft('cases.json')]: CASES }));
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('R-pay-001 has no sites in conformance.rules and no link');
  });
  it('refuses a link of a rule in another suite', async () => {
    const dir = await app({ ...DRAFTS });
    put(dir, { '.lemmata/config.yaml': 'suites:\n  web:\n    evidenceDir: web/tests/lemmata\n    runner: vitest\n    root: web\n', 'web/package.json': '{"name":"web"}', 'web/tsconfig.json': '{}', '.lemmata/rules/pay.rules.yaml': RULES.replace('witness: null\n', 'witness: null\n    suite: web\n') });
    const r = await accept(dir);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/R-pay-001 is in suite web; only rules of the main suite can be proved/);
  });
});

describe('a locked link', () => {
  it('changed through a draft: needs approval', async () => {
    const dir = await linked();
    put(dir, { [draft('link.ts')]: `export const maxItems = 3;\n${LINK}` });
    const refused = await accept(dir, false);
    expect(refused.summary).toContain('proof: R-pay-001 link changed');
    expect(refused.exitCode).toBe(2);
    expect((await accept(dir)).exitCode).toBe(0);
    expect(readFileSync(path.join(dir, locked('link.ts')), 'utf8')).toMatch(/^export const maxItems/);
  });
  it('edited by hand: needs approval, and must still be a link', async () => {
    const dir = await linked();
    put(dir, { [locked('link.ts')]: `// note\n${LINK}` });
    expect((await accept(dir, false)).summary).toContain('R-pay-001.link.ts (modified)');
    expect((await accept(dir)).exitCode).toBe(0);
    put(dir, { [locked('link.ts')]: LINK.replace('pay(input.paid', 'pay(input.paid - 1') });
    const bad = await accept(dir);
    expect(bad.exitCode).toBe(2);
    expect(bad.summary).toMatch(/before the call/);
  });
  it('removed alone: refused, naming what else to remove; removed with its cases: approved', async () => {
    const dir = await linked();
    put(dir, { [locked('link.ts')]: null });
    const r = await accept(dir);
    expect(r.exitCode).toBe(2);
    expect(r.summary).toMatch(/R-pay-001 .*R-pay-001\.cases\.json.*R-pay-001\.reference\.ts/);
    put(dir, { [locked('cases.json')]: null, [locked('reference.ts')]: null });
    expect((await accept(dir, false)).exitCode).toBe(2);
    expect((await accept(dir)).exitCode).toBe(0);
  });
  it('does not stand in the way of other changes when its code changes, or when its rule is superseded', async () => {
    const dir = await linked();
    put(dir, { 'src/pay.ts': CODE.replace('asked: number)', 'asked: string)').replace('asked < 0', "asked === ''").replace('Math.min(paid, asked)', 'paid') });
    expect((await accept(dir, false)).exitCode).toBe(0);
    put(dir, { '.lemmata/rules/pay.rules.yaml': RULES.replace('witness: null\n', 'witness: null\n    supersededBy: { rules: [R-pay-002], reason: merged }\n') });
    const r = await accept(dir);
    expect(r.exitCode, r.summary).toBe(0);
  });
});
