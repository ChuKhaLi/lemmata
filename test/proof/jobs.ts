import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import type { Gen } from '../../src/conformance/schema.js';
import type { ProofResult } from '../../src/proof/prove.js';
import { runProofs, type ProofJob } from '../../src/proof/run.js';
import { repo } from './helpers.js';

export type Try = { code: string; reference: string; gens: Record<string, Gen>; outcomes?: string[]; link?: string; more?: Record<string, string> };
const HEAD = 'type Outcome = { outcome: string; value?: any };\n';
export const linkTo = (args: string, top = ''): string => `import { f } from '../../src/f.js';\n${top}\nexport function link(input: any): any { return { outcome: 'value', value: f(${args}) }; }\n`;
/** `reference(input)` with the body given; `input` has any type, as the type check is for the draft. */
const reference = (body: string): string => (body.includes('function reference') ? body : `${HEAD}export function reference(input: any): Outcome { ${body} }`);

export const int = (min: number, max: number, edge?: number[]): Gen => ({ type: 'integer', min, max, ...(edge ? { edge } : {}) });

/** Every try proved in a repo of its own, by id, in as few child processes as runProofs uses. */
export async function proveAll(tries: Record<string, Try>, deps: Parameters<typeof runProofs>[4] = {}): Promise<Map<string, ProofResult>> {
  const root = repo({ 'package.json': '{"type":"module"}' });
  const jobs = Object.entries(tries).map(([id, t]): ProofJob => {
    const dir = path.join(root, id);
    for (const [f, text] of Object.entries({ 'src/f.ts': t.code, ...t.more })) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), text);
    }
    return {
      ruleId: id, dir, link: (t.link ?? linkTo('input')), reference: reference(t.reference), tsconfig: null, buildOutputs: [],
      cases: { protocol: 1, rule: 'R-x-001', outcomes: t.outcomes ?? ['value'], examples: [], probes: { seed: 1, count: 1, generators: t.gens } },
    };
  });
  const r = await runProofs(root, jobs, 1, undefined, deps);
  if ('unavailable' in r) throw new Error(r.unavailable);
  return r;
}

const js = (text: string): string => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
/** Runs code and reference in plain Node on inputs a script makes (`inputs`, a JavaScript expression); where they differ. */
export function differIn(tries: Record<string, { code: string; reference: string; link?: string; inputs: string }>): Record<string, unknown[]> {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-node-'));
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const [id, t] of Object.entries(tries)) {
      for (const [f, text] of Object.entries({ 'src/f.js': js(t.code), 'x/y/link.js': js(t.link ?? linkTo('input')), 'x/y/reference.js': js(reference(t.reference)) })) {
        mkdirSync(path.dirname(path.join(dir, id, f)), { recursive: true });
        writeFileSync(path.join(dir, id, f), text);
      }
    }
    const list = Object.entries(tries).map(([id, t]) => `[${JSON.stringify(id)}, (rnd) => (${t.inputs})]`);
    writeFileSync(path.join(dir, 'main.js'), `
let a = 7; const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const run = (f, x) => { try { return JSON.stringify(f(structuredClone(x))); } catch (e) { return 'error ' + Math.random(); } };
const out = {};
for (const [id, make] of [${list.join(',\n')}]) {
  const { link } = await import('./' + id + '/x/y/link.js'); const { reference } = await import('./' + id + '/x/y/reference.js');
  out[id] = [...make(rnd)].filter((x) => run(link, x) !== run(reference, x)).slice(0, 3);
}
process.stdout.write(JSON.stringify(out));`);
    const r = spawnSync(process.execPath, [path.join(dir, 'main.js')], { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout) as Record<string, unknown[]>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
