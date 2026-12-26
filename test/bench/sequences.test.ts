import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { vitestAdapter } from '../../src/adapters/vitest.js';
import { chooseProbes, parseFor } from '../../src/conformance/reference.js';
import { CaseFileSchema, type CaseFile } from '../../src/conformance/schema.js';
import { lockAccept, verify } from '../../src/verify.js';
import { honestRepo, put, RULE } from './bench.js';

/** A phone that can be offline and a web page share one order. A cancelled order stays cancelled, whatever syncs later. */
const REFERENCE = `type Order = { open: boolean; qty: number };
type Input = { start: Order; steps: ({ do: "offline" } | { do: "edit"; qty: number } | { do: "cancel" } | { do: "sync" })[] };
export function reference(input: Input): { outcome: 'value'; value: { steps: string[]; end: Order } } {
  let order = input.start;
  let online = true;
  let waiting: number | null = null;
  let said: string[] = [];
  for (const s of input.steps) {
    let answer = 'accept';
    if (s.do === 'offline') online = false;
    else if (s.do === 'cancel') {
      if (!order.open) answer = 'reject:closed';
      order = { ...order, open: false };
    } else if (s.do === 'edit') {
      if (!online) waiting = s.qty;
      else if (!order.open) answer = 'reject:closed';
      else order = { ...order, qty: s.qty };
    } else {
      if (waiting !== null) {
        if (!order.open) answer = 'reject:closed';
        else order = { ...order, qty: waiting };
      }
      online = true;
      waiting = null;
    }
    said = [...said, answer];
  }
  return { outcome: 'value', value: { steps: said, end: order } };
}
`;
const step = (name: string, more = {}) => ({ type: 'object', fields: { do: { type: 'const', value: name }, ...more } });
const CASES = {
  protocol: 1, rule: RULE, outcomes: ['value'], stepOutcomes: ['accept', 'reject:closed'],
  examples: [
    { id: 'plain-edit', input: { start: { open: true, qty: 1 }, steps: [{ do: 'edit', qty: 2 }] }, expect: { value: { steps: ['accept'], end: { open: true, qty: 2 } } } },
    { id: 'edit-after-cancel', input: { start: { open: true, qty: 1 }, steps: [{ do: 'cancel' }, { do: 'edit', qty: 2 }] }, expect: { value: { steps: ['accept', 'reject:closed'], end: { open: false, qty: 1 } } } },
  ],
  probes: { seed: 3, count: 30, generators: { start: { type: 'object', fields: { open: { type: 'boolean' }, qty: { type: 'integer', min: 1, max: 9 } } }, steps: { type: 'array', maxItems: 6, items: { type: 'oneOf', of: [step('offline'), step('edit', { qty: { type: 'integer', min: 1, max: 9 } }), step('cancel'), step('sync')] } } } },
};
/** late: what the site does when an edit made offline syncs into a cancelled order; it is the only place where the sites part. */
const harness = (site: string, late: string, more = '', closed = 'reject:closed'): string => `import { readFileSync, writeFileSync } from 'node:fs';
const cases = JSON.parse(readFileSync(process.env.LEMMATA_CASES, 'utf8'));
function play({ start, steps }) {
  const order = { ...start }; let online = true; let waiting = null;
  const one = (s) => {
    if (s.do === 'offline') { online = false; return 'accept'; }
    if (s.do === 'cancel') { const was = order.open; order.open = false; return was ? 'accept' : '${closed}'; }
    if (s.do === 'edit') { if (!online) { waiting = s.qty; return 'accept'; } if (!order.open) return '${closed}'; order.qty = s.qty; return 'accept'; }
    const qty = waiting; online = true; waiting = null;
    if (qty === null) return 'accept';
    if (!order.open) { ${late} }
    order.qty = qty; return 'accept';
  };
  const said = steps.map(one);
  ${more}
  return { steps: said, end: order };
}
const results = [...cases.examples, ...(cases.probeInputs ?? [])].map((c) => ({ case: c.id, outcome: 'value', value: play(c.input) }));
writeFileSync(process.env.LEMMATA_OUT, JSON.stringify({ protocol: 1, site: '${site}', casesHash: process.env.LEMMATA_CASES_HASH, ranAt: new Date().toISOString(), results }));
`;
const RIGHT = "return 'reject:closed';";

async function run(ios: string, android: string, o: { reference?: string | null; androidMap?: string; notApplicable?: Record<string, string> } = {}) {
  const dir = honestRepo('L2');
  let file: CaseFile = CaseFileSchema.parse({ ...CASES, probes: { ...CASES.probes, ...(o.notApplicable ? { notApplicable: o.notApplicable } : {}) } });
  const source = o.reference === undefined ? REFERENCE : o.reference;
  let program = null;
  if (source !== null) {
    const parsed = parseFor(RULE, 'locked', source);
    if ('problems' in parsed) throw new Error(parsed.problems.join('\n'));
    program = parsed.program;
    put(dir, `.lemmata/conformance/${RULE}.reference.ts`, source);
  }
  const filled = chooseProbes(program, file);
  if ('problems' in filled) throw new Error(filled.problems.join('\n'));
  file = filled.file;
  put(dir, `.lemmata/conformance/${RULE}.cases.json`, JSON.stringify(file, null, 2) + '\n');
  put(dir, 'harness/ios.mjs', ios);
  put(dir, 'harness/android.mjs', android);
  put(dir, '.lemmata/config.yaml', ['conformance:', '  sites:', '    ios:', '      label: iOS', '      run: node harness/ios.mjs', '    android:', '      label: Android', '      run: node harness/android.mjs', ...(o.androidMap ? ['      outcomeMap:', `        '${o.androidMap}': reject`] : []), '  rules:', `    ${RULE}: [ios, android]`, ''].join('\n'));
  const locked = await lockAccept(dir);
  if (locked.exitCode !== 0) return { ...locked, report: '' };
  const r = await verify(dir, vitestAdapter, { mutation: false, freshSeed: 1234 });
  const report = path.join(dir, '.lemmata/reports/refund.md');
  return { ...r, report: existsSync(report) ? readFileSync(report, 'utf8') : '' };
}
const row = (report: string): string => report.split('\n').find((l) => l.startsWith(`| ${RULE} `)) ?? '(no row)';

describe('sites that part only over a history', () => {
  it('honest: two sites that do the same stay green, one of them saying only `reject`', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', "return 'reject';", '', 'reject'), { androidMap: 'reject:*' });
    expect(row(r.report), r.summary).toContain('🟢');
    expect(r.report).toContain('Probes by step: ');
    expect(r.report).toMatch(/sync → reject:closed \d+/);
    expect(r.exitCode).toBe(0);
  });
  it.each([['with a reference', REFERENCE], ['with probes alone', null]])('caught: one keeps the late edit and opens the order again, %s', { timeout: 60_000 }, async (_name, reference) => {
    const r = await run(harness('ios', RIGHT), harness('android', "order.open = true; order.qty = qty; return 'accept';"), { reference });
    expect(r.exitCode).toBe(1);
    expect(row(r.report)).toMatch(reference === null ? /conformance-diverge:android\/ios:p\d+/ : /conformance-wrong:android:p\d+/);
    expect(row(r.report)).not.toContain(':ios:');
    expect(r.report).toMatch(/differs at step \d of \d — start/);
    expect(r.report).toMatch(/ {2}\d\. \{"do":"sync"\} — (expected reject:closed — )?(ios: reject:closed; android: accept|android: accept; ios: reject:closed)/);
  });
  it('caught: every step is answered right and only the end is wrong', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', "order.qty = qty; return 'reject:closed';"));
    expect(row(r.report)).toMatch(/conformance-wrong:android:/);
    expect(r.report).toMatch(/only the end differs \(qty\)/);
  });
  const NEVER = { android: 'it never goes offline' };
  const noOffline = "if (steps.some((s) => s.do === 'offline' || s.do === 'sync')) throw new Error('cannot go offline');";
  it('honest: a site that cannot do some steps is green on its examples alone, and the report says so', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', RIGHT, noOffline), { notApplicable: NEVER });
    expect(row(r.report), r.summary).toContain('🟢');
    expect(r.report).toContain('- android — ok (lemmata ran); no generated inputs, examples only: it never goes offline');
    expect(r.report).toMatch(/Fresh inputs: 20 at ios \(seed 1234\)\n/);
    expect(r.report).toContain('1 site result from examples alone');
  });
  it('caught: such a site is still held to its examples', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', RIGHT, 'order.open = true;'), { notApplicable: NEVER });
    expect(row(r.report)).toMatch(/conformance-wrong:android:edit-after-cancel/);
  });
  it('caught: a site that is not named still gets every generated input', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', "return 'accept';"), harness('android', RIGHT, noOffline), { notApplicable: NEVER });
    expect(row(r.report)).toMatch(/conformance-wrong:ios:p\d+/);
  });
  it('green, but the report says that an open point of the spec is tried by nothing', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', RIGHT), { reference: REFERENCE.replace("    let answer = 'accept';", "    // Open: what going offline twice does.\n    let answer = 'accept';") });
    expect(row(r.report)).toContain('🟢');
    expect(r.report).toContain('The spec leaves 1 point open (see the reference function), of which 0 are tried: for the rest this result says nothing');
  });
  it('caught: a site that answers only the steps it likes', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', RIGHT, "if (said.includes('reject:closed')) said.length = said.indexOf('reject:closed');"));
    expect(row(r.report)).toMatch(/conformance-wrong:android:/);
    expect(r.report).toContain('android: no answer');
  });
  it('caught: a reference that forgets the cancellation does not fit the examples', { timeout: 60_000 }, async () => {
    const r = await run(harness('ios', RIGHT), harness('android', RIGHT), { reference: REFERENCE.replace("else if (!order.open) answer = 'reject:closed';\n      else order", 'else order') });
    expect(r.exitCode).not.toBe(0);
    expect(r.summary).toMatch(/an example does not agree with the reference function/);
    expect(r.report).toBe('');
  });
});
