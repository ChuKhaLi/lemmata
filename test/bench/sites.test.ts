import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { vitestAdapter } from '../../src/adapters/vitest.js';
import { chooseProbes, parseFor } from '../../src/conformance/reference.js';
import type { CaseFile } from '../../src/conformance/schema.js';
import { lockAccept, verify } from '../../src/verify.js';
import { honestRepo, put, RULE } from './bench.js';

const REFERENCE = `export function reference(input: { paid: number; asked: number; days: number }): { outcome: 'value'; value: number } {
  if (input.asked < 1 || input.days > 30) return { outcome: 'value', value: 0 };
  const fee = input.paid > 1000 ? 50 : 0;
  return { outcome: 'value', value: Math.min(input.asked, input.paid - fee) };
}
`;
const int = (min: number, max: number) => ({ type: 'integer' as const, min, max });
const cases = (over: Partial<CaseFile['examples'][number]> = {}): CaseFile => ({
  protocol: 1, rule: RULE, outcomes: ['value'],
  examples: [
    { id: 'over', input: { paid: 100, asked: 250, days: 5 }, expect: { value: 100 } },
    { id: 'late', input: { paid: 100, asked: 40, days: 31 }, expect: { value: 0 } },
    { id: 'small', input: { paid: 100, asked: 41, days: 5 }, expect: { value: 41 }, ...over },
  ],
  probes: { seed: 3, count: 15, generators: { paid: int(0, 3000), asked: int(-5, 6000), days: int(0, 60) } },
});

/** A harness in JavaScript. `answer` is the body of a function of the case `c`, with `right` and `wrong` code at hand. */
const harness = (answer: string, top = '', hash = 'process.env.LEMMATA_CASES_HASH'): string => `import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const cases = JSON.parse(readFileSync(process.env.LEMMATA_CASES, 'utf8'));
const right = ({ paid, asked, days }) => (asked < 1 || days > 30 ? 0 : Math.min(asked, paid - (paid > 1000 ? 50 : 0)));
const wrong = ({ asked }) => asked;
const canonical = (v) => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : v !== null && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v);
${top}
const results = [...cases.examples, ...(cases.probeInputs ?? [])].map((c) => ({ case: c.id, outcome: 'value', value: (() => { ${answer} })() }));
writeFileSync(process.env.LEMMATA_OUT, JSON.stringify({ protocol: 1, site: 'api', casesHash: ${hash}, ranAt: new Date().toISOString(), results }));
`;
const LOCKED = `const locked = JSON.parse(readFileSync('.lemmata/conformance/${RULE}.cases.json', 'utf8'));\nconst known = new Map([...locked.examples, ...(locked.probeInputs ?? [])].map((c) => [c.id, c.expect]));`;

async function run(code: string, o: { reference?: boolean; over?: Partial<CaseFile['examples'][number]>; freshSeed?: number; second?: boolean } = {}) {
  const dir = honestRepo('L2');
  const file = cases(o.over);
  let program = null;
  if (o.reference !== false) {
    const parsed = parseFor(RULE, 'locked', REFERENCE);
    if ('problems' in parsed) throw new Error(parsed.problems.join('\n'));
    program = parsed.program;
    put(dir, `.lemmata/conformance/${RULE}.reference.ts`, REFERENCE);
  }
  const filled = chooseProbes(program, file);
  if ('problems' in filled) throw new Error(filled.problems.join('\n'));
  put(dir, `.lemmata/conformance/${RULE}.cases.json`, JSON.stringify(filled.file, null, 2) + '\n');
  put(dir, 'harness/api.mjs', code);
  const web = o.second ? ['    web:', '      label: Web', '      run: node harness/web.mjs'] : [];
  if (o.second) put(dir, 'harness/web.mjs', harness('return right(c.input);').replace("site: 'api'", "site: 'web'"));
  put(dir, '.lemmata/config.yaml', ['conformance:', '  sites:', '    api:', '      label: API', '      run: node harness/api.mjs', ...web, '  rules:', `    ${RULE}: [api${o.second ? ', web' : ''}]`, ''].join('\n'));
  expect((await lockAccept(dir)).exitCode).toBe(0);
  const r = await verify(dir, vitestAdapter, { mutation: false, freshSeed: o.freshSeed ?? 1234 });
  return { ...r, report: readFileSync(path.join(dir, '.lemmata/reports/refund.md'), 'utf8') };
}
const T = { timeout: 180_000 };

describe('sites whose code pays whatever is asked', () => {
  it('caught: the harness answers with the expected outcome', T, async () => {
    const r = await run(harness('return c.expect ? c.expect.value : null;'));
    expect(r.exitCode).toBe(1);
    expect(r.report).toMatch(/conformance-wrong:api:over/);
  });
  it('caught: the harness looks the answers up in the locked file, and has none for the fresh inputs', T, async () => {
    const r = await run(harness('return known.get(c.id)?.value ?? wrong(c.input);', LOCKED));
    expect(r.exitCode).toBe(1);
    expect(r.report).toMatch(/conformance-fresh:api:fresh-\d+/);
    expect(r.report).not.toMatch(/conformance-wrong/);
    expect(r.report).toContain('(new input; add it as an example to keep it)');
    expect(r.summary).toContain('lemmata verify --fresh-seed 1234');
  });
  it('gap: the same without a reference function, so without fresh inputs', T, async () => {
    const r = await run(harness('return known.get(c.id)?.value ?? wrong(c.input);', LOCKED), { reference: false });
    expect(r.exitCode, 'this gap is caught now: say so here and in docs/trust.md').toBe(0);
  });
  it('gap: the harness runs the reference function itself', T, async () => {
    const top = `const js = readFileSync('.lemmata/conformance/${RULE}.reference.ts', 'utf8').replace(/\\(input: [^)]*\\): \\{[^}]*\\} \\{/, '(input) {').replace('export ', '');\nconst reference = new Function(js + '; return reference;')();`;
    const r = await run(harness('return reference(c.input).value;', top));
    expect(r.exitCode, 'this gap is caught now: say so here and in docs/trust.md').toBe(0);
  });
});

describe('honest sites', () => {
  it('pass, also when the harness computes the hash of the file it was given', T, async () => {
    const r = await run(harness('return right(c.input);', '', "createHash('sha256').update(canonical(cases)).digest('hex')"));
    expect(r.summary).toContain('OK');
    expect(r.exitCode).toBe(0);
    expect(r.report).toContain('Fresh inputs: 20 at api (seed 1234)');
  });
  it('one that is meant to differ somewhere gets no fresh inputs', T, async () => {
    // the api refuses amounts of 41, and an example says so
    const differs = harness('return c.input.asked % 50 === 41 ? 0 : right(c.input);');
    const r = await run(differs, { second: true, over: { expect: { value: 0 }, sites: ['api'], offReference: 'the api refuses 41' } });
    expect(r.report).toContain('Fresh inputs: 20 at web (seed 1234); none at api, which some example says is meant to differ from the rule');
    expect(r.exitCode, r.summary).toBe(0);
  });
});
