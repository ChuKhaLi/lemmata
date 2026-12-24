import type { LanguageAdapter, LinkRun } from '../adapters/types.js';
import type { Config } from '../config.js';
import { probeStream } from '../conformance/probes.js';
import { satisfies } from '../conformance/reference.js';
import type { CaseFile, Expected } from '../conformance/schema.js';
import { execute, sameEnd, Stopped, type End } from './execute.js';
import { linkRel } from './link.js';
import type { ProofResult } from './prove.js';
import type { Code } from './tree.js';

/** failedCases: locked examples and probes the real code answers wrongly, whatever the proof says. */
export type Checked = ProofResult & { failedCases: { id: string; input: unknown; got: End; expect: Expected }[] };
export type CheckItem = { ruleId: string; /** null when lemmata cannot read it: its cases still count. */ code: Code | null; reference: Code; cases: CaseFile; proof: ProofResult };

/** Inputs drawn from the range besides, always the same ones: a path's one sample can hide a misreading by chance. */
const DRAWN = 200;
function drawn(c: CaseFile): unknown[] {
  const out: unknown[] = [];
  if (c.probes) for (const { input } of probeStream(c.probes)) if (out.push(input) === DRAWN) break;
  return out;
}

/**
 * Runs every link for real, on the locked cases, on inputs drawn from the range, on one input for each path the proof
 * followed and on the difference it found. The real answers are compared with the reference's, which tests the claim
 * itself, and with what lemmata expected. Where it expected something else, or read another file than the runner loads,
 * the proof counts for nothing.
 */
export async function checkProofs(root: string, config: Config, adapter: LanguageAdapter, items: CheckItem[], deps: { execute?: typeof execute } = {}): Promise<Map<string, Checked>> {
  const out = new Map<string, Checked>();
  if (items.length === 0) return out;
  const locked = (c: CaseFile): { id: string; input: unknown; expect: Expected }[] =>
    // A case for some sites only says nothing about the rule's function; that takes in every `offReference` one.
    [...c.examples, ...(c.probeInputs ?? [])].flatMap((x) => (x.sites !== undefined || x.expect === undefined ? [] : [{ id: x.id, input: x.input, expect: x.expect }]));
  const inputs = items.map((i) => [...locked(i.cases).map((c) => c.input), ...drawn(i.cases), ...(i.proof.result === 'proved' ? i.proof.samples : i.proof.result === 'wrong' ? [i.proof.input] : [])]);
  let run: LinkRun;
  try {
    if (!adapter.runLinks) throw new Error(`${adapter.name} cannot run linked code`);
    run = await adapter.runLinks(root, items.map((i, k) => ({ ruleId: i.ruleId, link: linkRel(i.ruleId, 'locked'), inputs: inputs[k]! })), {
      vitestConfig: config.verify.vitestConfig, evidenceDir: config.evidenceDir, buildOutputs: config.verify.buildOutputs, permissions: config.evidence.permissions,
    });
  } catch (e) {
    for (const i of items) out.set(i.ruleId, { result: 'unproved', why: `the code could not be run to check the proof: ${(e as Error).message}`, failedCases: [] });
    return out;
  }
  for (const [k, item] of items.entries()) {
    const got = run.ends.get(item.ruleId) ?? { failed: 'it gave no result' };
    if ('failed' in got) {
      out.set(item.ruleId, { result: 'unproved', why: `the linked code does not load: ${got.failed}`, failedCases: [] });
      continue;
    }
    const failedCases = locked(item.cases).flatMap((c, j) => (satisfies(got.ends[j]!, c.expect) ? [] : [{ ...c, got: got.ends[j]! }]));
    // Where the runner loads another file, what ran is not the code the rule is about: neither right nor wrong.
    const other = item.code && otherFile(item.code, run.imports);
    if (other) {
      out.set(item.ruleId, { result: 'unproved', why: other, failedCases: [] });
      continue;
    }
    const real = await realDifference(item, inputs[k]!, got.ends, locked(item.cases).length);
    if (real !== null) {
      out.set(item.ruleId, { ...real, failedCases });
      continue;
    }
    const why = item.proof.result === 'unproved' || item.code === null ? null : await disagreement(item.code, inputs[k]!, got.ends, deps.execute ?? execute);
    out.set(item.ruleId, { ...(why === null ? item.proof : { result: 'unproved' as const, why }), failedCases });
  }
  return out;
}

/**
 * An input of the range on which the code, run for real, answers otherwise than the reference: wrong, whatever a proof
 * says or whether there is one. from: where the inputs of the range start, after the locked cases.
 */
async function realDifference(item: CheckItem, inputs: unknown[], ends: End[], from: number): Promise<Extract<ProofResult, { result: 'wrong' }> | null> {
  // The solver's own difference is the last input; it is the one to show when it holds.
  const order = inputs.map((_, i) => i).slice(from);
  if (item.proof.result === 'wrong') order.unshift(order.pop()!);
  for (const i of order) {
    try {
      const reference = await execute(item.reference, inputs[i], 'reference', null);
      // An outcome the case set does not know is the reference's fault, which the proof reports.
      if ('error' in reference || !item.cases.outcomes.includes(reference.outcome)) continue;
      if (!sameEnd(ends[i]!, reference)) return { result: 'wrong', input: inputs[i], code: ends[i]!, reference };
    } catch (e) {
      // The reference has no answer here; that is no fault of the code.
      if (!(e instanceof Stopped)) throw e;
    }
  }
  return null;
}

/** An import the runner resolves to another file than lemmata read. */
function otherFile(code: Code, imports: LinkRun['imports']): string | null {
  const fold = (f: string): string => (process.platform === 'win32' ? f.toLowerCase() : f);
  for (const read of code.imports) {
    const loaded = imports.filter((i) => fold(i.from) === fold(read.from) && i.spec === read.spec);
    const other = loaded.find((i) => fold(i.to) !== fold(read.to));
    if (other) return `lemmata read ${read.to} for the import '${read.spec}' in ${read.from}, but vitest loads ${other.to}`;
    if (loaded.length === 0) return `lemmata read ${read.to} for the import '${read.spec}' in ${read.from}, but vitest never loaded it from there`;
  }
  return null;
}

async function disagreement(code: Code, inputs: unknown[], ends: End[], run: typeof execute): Promise<string | null> {
  for (const [i, input] of inputs.entries()) {
    let mine: End;
    try {
      mine = await run(code, input, 'code', null);
    } catch (e) {
      // lemmata says nothing about this input, a fraction in an example, say; the paths of a proof are all answered.
      if (e instanceof Stopped) continue;
      throw e;
    }
    const real = ends[i]!;
    if ('error' in mine ? 'error' in real : sameEnd(mine, real)) continue;
    const said = (e: End): string => ('error' in e ? `an error (${e.error})` : `${e.outcome}${e.outcome === 'value' ? ` ${JSON.stringify(e.value)}` : ''}`);
    return `lemmata and JavaScript disagree on ${JSON.stringify(input)}: ${said(mine)} and ${said(real)}; please report this`;
  }
  return null;
}
