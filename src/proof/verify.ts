import type { LanguageAdapter } from '../adapters/types.js';
import type { Config } from '../config.js';
import { lockedReference, readReference } from '../conformance/reference.js';
import type { CaseFile, Expected, Gen } from '../conformance/schema.js';
import { loadCases } from '../conformance/store.js';
import type { RuleSet } from '../rules/schema.js';
import { activeRules, type SupersedeState } from '../rules/supersede.js';
import { MAIN_SUITE, suiteOfRule } from '../suites.js';
import { castsIn, sharedNames } from './casts.js';
import { checkProofs, type CheckItem, type Checked } from './check.js';
import { linkedRules, loadLink, readLinkText } from './link.js';
import { callOf } from './linkRules.js';
import type { ProofResult } from './prove.js';
import { inRange, rangeLines } from './range.js';
import { referenceCode } from './read.js';
import { runProofs, type ProofJob, type RunDeps } from './run.js';
import type { Code } from './tree.js';

/** What `verify` found out about a rule's linked function. */
export type ProofStatus = {
  /** unavailable: nothing could be proved here, whatever the code is like. */
  state: 'proved' | 'wrong' | 'unproved' | 'unavailable';
  why?: string;
  /** The function the link calls; null when the link could not be read. */
  fn: { file: string; name: string } | null;
  range: string[];
  /** Input fields that some example leaves out; no range does. */
  missingFields: string[];
  /** Where some example holds null and the range does not. */
  missingNulls: string[];
  /** The difference found as an example to add; its expected outcome is the reference's. */
  example: { id: string; input: unknown; expect: Expected } | null;
  proof: Checked | null;
  /** The functions of the repo the proof followed, the linked one included, as `file#name`. */
  followed: string[];
  /** Where those have code Stryker cannot change, as `file:line` (see `castsIn`). */
  casts: string[];
  /** Those whose name is not theirs alone in their file (see `sharedNames`). */
  twice: string[];
};

type Item = CheckItem & { unavailable?: string };
const bare = { fn: null, range: [], missingFields: [], missingNulls: [], example: null, proof: null, followed: [], casts: [], twice: [] };

/** Proves every active rule that has a locked link. A broken case file or reference stops the run, as it does for sites. */
export async function proveRules(
  root: string,
  config: Config,
  sets: RuleSet[],
  state: SupersedeState,
  opts: { only?: string[]; adapter: LanguageAdapter; onProgress?: (line: string) => void; deps?: RunDeps },
): Promise<Map<string, ProofStatus>> {
  const out = new Map<string, ProofStatus>();
  const rules = new Map(sets.flatMap((s) => activeRules(s, state).map((r) => [r.id, r] as const)));
  const items: Item[] = [];
  const jobs: ProofJob[] = [];
  for (const id of await linkedRules(root, 'locked')) {
    const rule = rules.get(id);
    if (!rule || (opts.only !== undefined && !opts.only.includes(id))) continue;
    // Mutation testing, and with it L3, exists only for a main suite that runs in Node.
    if (suiteOfRule(config, rule).name !== MAIN_SUITE || config.verify.witness === 'meta') {
      out.set(id, { ...bare, state: 'unavailable', why: 'suite' });
      continue;
    }
    const cases = await loadCases(root, id, 'locked');
    const reference = await lockedReference(root, id, cases);
    if (cases === null || reference === null) {
      out.set(id, { ...bare, state: 'unproved', why: `the rule has no locked ${cases === null ? 'case set' : 'reference function'}` });
      continue;
    }
    const link = (await loadLink(root, id, 'locked', config, { types: false }))!;
    if ('problems' in link && link.link.length > 0) {
      out.set(id, { ...bare, state: 'unproved', why: link.link.join('; ') });
      continue;
    }
    const code = 'code' in link ? link.code : null;
    const first: ProofResult = { result: 'unproved', why: 'problems' in link ? link.problems.join('; ') : 'the proof did not run' };
    items.push({ ruleId: id, code, reference: referenceCode(reference), cases, proof: first });
    if (code) jobs.push({ ruleId: id, dir: root, link: (await readLinkText(root, id, 'locked'))!, reference: (await readReference(root, id, 'locked'))!, cases, tsconfig: config.verify.tsconfig, buildOutputs: config.verify.buildOutputs });
  }
  const proofs = await runProofs(root, jobs, config.proof.effort, (id, r, ms) => opts.onProgress?.(`proof ${id}: ${r.result === 'unproved' ? 'not proved' : r.result} in ${Math.round(ms / 1000)}s`), opts.deps);
  for (const i of items) {
    if (!i.code) continue;
    if ('unavailable' in proofs) i.unavailable = proofs.unavailable;
    else i.proof = proofs.get(i.ruleId) ?? i.proof;
  }
  const checked = await checkProofs(root, config, opts.adapter, items);
  for (const i of items) {
    const status = statusOf(i.cases, i.code, checked.get(i.ruleId)!, i.unavailable);
    out.set(i.ruleId, { ...status, casts: castsIn(root, status.followed), twice: sharedNames(root, status.followed) });
  }
  return out;
}

/** unavailable: why no proof could be tried, whatever the code is like. */
export function statusOf(cases: CaseFile, code: Code | null, proof: Checked, unavailable?: string): ProofStatus {
  const why = unavailable ?? (proof.result === 'unproved' ? proof.why : undefined);
  return {
    state: proof.failedCases.length > 0 || proof.result === 'wrong' ? 'wrong' : unavailable !== undefined ? 'unavailable' : proof.result,
    ...(why === undefined ? {} : { why }),
    fn: code && callOf(code),
    range: rangeLines(cases.probes?.generators ?? {}, code?.maxItems ?? null),
    missingFields: missingFields(cases),
    missingNulls: uncoveredNulls(cases),
    example: exampleOf(proof, cases),
    proof,
    followed: code ? [...code.functions.keys()].filter((id) => !id.startsWith(code.entry.slice(0, code.entry.lastIndexOf('#') + 1))).sort() : [],
    casts: [],
    twice: [],
  };
}

function exampleOf(proof: Checked, cases: CaseFile): ProofStatus['example'] {
  if (proof.result !== 'wrong' || 'error' in proof.reference) return null;
  const taken = new Set([...cases.examples, ...(cases.probeInputs ?? [])].map((c) => c.id));
  let n = 1;
  while (taken.has(`proof-${n}`)) n++;
  const { outcome, value } = proof.reference;
  return { id: `proof-${n}`, input: proof.input, expect: outcome === 'value' ? { value } : outcome };
}

const sameFields = (g: Gen, v: unknown): boolean => g.type === 'object' && typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === Object.keys(g.fields).length && Object.keys(v).every((k) => Object.hasOwn(g.fields, k));

/** Where an example holds null and no input of the range does, such as `prev` or `xs[].note`. */
export function uncoveredNulls(cases: CaseFile): string[] {
  const out = new Set<string>();
  const fields = (gens: Record<string, Gen>, v: unknown, prefix: string): void => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return;
    for (const [f, x] of Object.entries(v)) if (Object.hasOwn(gens, f)) look(gens[f]!, x, prefix + f);
  };
  const nulls = (v: unknown, at: string): string[] =>
    v === null ? [at] : Array.isArray(v) ? v.flatMap((x) => nulls(x, `${at}[]`)) : typeof v === 'object' ? Object.entries(v as object).flatMap(([f, x]) => nulls(x, `${at}.${f}`)) : [];
  const look = (g: Gen, v: unknown, at: string): void => {
    if (v === null) {
      if (!inRange({ v: g }, null, { v })) out.add(at);
    } else if (g.type === 'nullable') look(g.of, v, at);
    // The member the value is made after; for one that fits none, the first with the same fields says most.
    else if (g.type === 'oneOf') look(g.of.find((x) => inRange({ v: x }, null, { v })) ?? g.of.find((x) => sameFields(x, v)) ?? g.of[0]!, v, at);
    else if (g.type === 'object') fields(g.fields, v, `${at}.`);
    else if (g.type === 'array' && Array.isArray(v)) for (const x of v) look(g.items, x, `${at}[]`);
    else if (g.type === 'enum' || g.type === 'const') {
      const held = new Set((g.type === 'enum' ? g.values : [g.value]).flatMap((x) => nulls(x, at)));
      for (const n of nulls(v, at)) if (!held.has(n)) out.add(n);
    }
  };
  for (const e of cases.examples) fields(cases.probes?.generators ?? {}, e.input, '');
  return [...out];
}

function missingFields(cases: CaseFile): string[] {
  const inputs = cases.examples.map((e) => e.input).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x));
  return Object.keys(cases.probes?.generators ?? {}).filter((f) => inputs.some((x) => !Object.hasOwn(x, f)));
}
