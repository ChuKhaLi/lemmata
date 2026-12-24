import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod/v4';
import { loadConfig, type Config } from '../config.js';
import { draftCases } from '../conformance/draft.js';
import { inputShape } from '../conformance/inputShape.js';
import { parseFor, readReference } from '../conformance/reference.js';
import type { CaseFile } from '../conformance/schema.js';
import { loadCases } from '../conformance/store.js';
import { loadContract, parseScopeEntry } from '../evidence/contract.js';
import { relatedSources } from '../evidence/imports.js';
import type { CostMeter } from '../llm/meter.js';
import { CostCeilingError, LlmError, type LlmClient } from '../llm/types.js';
import { proofLines, unnamedError } from '../report/render.js';
import type { Rule, RuleSet } from '../rules/schema.js';
import { draftsDir, loadRuleSets } from '../rules/store.js';
import { MAIN_SUITE, suiteOfRule } from '../suites.js';
import type { CliResult } from '../verify.js';
import { checkLink, linkRel, loadLink, readLinkText, type Where } from './link.js';
import { LINK_SYSTEM, linkRetry, linkUser, type Candidate } from './prompt.js';
import type { ProofResult } from './prove.js';
import { runProofs, type RunDeps } from './run.js';
import { signatureOf } from './signature.js';
import { statusOf } from './verify.js';

const NL = '\n';
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const reviewRel = (id: string): string => `.lemmata/drafts/${id}.cases.review.md`;
const MAX_SOURCE = 60_000;

export const LinkAnswerSchema = z.object({ source: z.string().nullable(), reason: z.string() });

/** signature: what the candidates take and give; errors: files they import that declare classes. */
type Target = { rule: Rule; candidates: Candidate[]; errors: Candidate[]; signature: string };

/**
 * Drafts what is missing of a rule's case set, reference and link, then tries the proof and puts its result at the top
 * of the review. Nothing a model wrote is run: the code is read, and only `verify` runs a link, once it is locked.
 */
export async function draftProofs(root: string, deps: { llm: LlmClient; meter: CostMeter; run?: RunDeps }, ruleIds: string[], opts: { function?: string } = {}): Promise<CliResult> {
  const ids = [...new Set(ruleIds)];
  if (opts.function !== undefined && ids.length !== 1) return fail('lemmata: --function names the function of one rule; pass a single --rule with it');
  let config: Config;
  const targets: Target[] = [];
  try {
    config = await loadConfig(root);
    const sets = await loadRuleSets(root);
    for (const id of ids) targets.push(await target(root, config, sets, id, opts.function));
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
  const cases = await draftCases(root, deps, ids, { reference: true, withoutSites: true, signatures: new Map(targets.map((t) => [t.rule.id, t.signature])) });
  if (cases.exitCode === 2) return cases;

  // What draftCases says next comes at the end here, once the links are there too.
  const lines = cases.summary.trimEnd().split(NL).filter((l) => !l.startsWith('Next: ') && !l.startsWith('cost: '));
  let missing = cases.exitCode !== 0;
  for (const [i, t] of targets.entries()) {
    try {
      if (!(await one(root, config, deps, t, lines))) missing = true;
    } catch (e) {
      if (!(e instanceof LlmError || e instanceof CostCeilingError)) throw e;
      return fail([`lemmata: ${e.message}`, ...lines, `no link drafted for: ${targets.slice(i).map((x) => x.rule.id).join(', ')}`, `cost so far: $${deps.meter.spentUsd.toFixed(2)}`].join(NL));
    }
  }
  return {
    exitCode: missing ? 1 : 0,
    summary: [...lines, 'Next: review .lemmata/drafts/*.cases.review.md, then run `lemmata lock --accept --allow-changes`.', `cost: $${deps.meter.spentUsd.toFixed(2)}`].join(NL) + NL,
  };
}

/** The rule and the functions its link may call: --function, else the contract entries for the rule, else its scope. */
async function target(root: string, config: Config, sets: RuleSet[], id: string, given: string | undefined): Promise<Target> {
  const set = sets.find((s) => s.rules.some((r) => r.id === id));
  if (!set) throw new Error(`${id} is not a locked rule`);
  const rule = set.rules.find((r) => r.id === id)!;
  const suite = suiteOfRule(config, rule).name;
  if (suite !== MAIN_SUITE) throw new Error(`${id} is in suite ${suite}; only rules of the main suite can be proved`);
  if (config.verify.witness === 'meta') throw new Error(`${id} cannot be proved: its suite runs in the Workers pool (verify.witness: meta), which has no mutation testing for L4 to build on`);
  const contract = await loadContract(root, set.specId, 'locked');
  const entries = (contract?.entries ?? []).filter((e) => e.rules.includes(id)).map((e) => ({ file: e.module, name: e.export }));
  const scope = (contract?.scopes?.[id] ?? []).flatMap((s) => parseScopeEntry(s) ?? []);
  const named = given === undefined ? null : parseScopeEntry(given);
  if (given !== undefined && !named) throw new Error(`--function ${given} must be <file>#<function>, such as src/refund.ts#refund`);
  const list = named ? [named] : entries.length > 0 ? entries : scope;
  if (list.length === 0) throw new Error(`the contract names no function for ${id}; say which one with --function <file>#<function>`);
  const byFile = new Map<string, string[]>();
  for (const { file, name } of list) byFile.set(file, [...(byFile.get(file) ?? []), name]);
  const candidates: Candidate[] = [];
  for (const [file, names] of byFile) {
    const rel = path.relative(root, path.resolve(root, file));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${file} is outside the repo`);
    let text: string;
    try {
      text = await readFile(path.join(root, file), 'utf8');
    } catch {
      throw new Error(`${file}, which should hold ${names.join(', ')} for ${id}, cannot be read`);
    }
    candidates.push({ file, names, text: text.length > MAX_SOURCE ? `${text.slice(0, MAX_SOURCE)}\n// ... (cut)` : text });
  }
  const signatures: string[] = [];
  const errors = new Map<string, Candidate>();
  for (const c of candidates) {
    const imported: { file: string; text: string }[] = [];
    for (const f of await relatedSources(root, [c.file], config.evidenceDir, config.verify.tsconfig)) {
      if (/\.[cm]?tsx?$/.test(f) && f !== c.file) imported.push({ file: f, text: await readFile(path.join(root, f), 'utf8') });
    }
    for (const name of c.names) signatures.push(signatureOf(name, [{ file: c.file, text: c.text }, ...imported]) ?? name);
    for (const { file, text } of imported) if (!byFile.has(file) && /\bclass\s+\w+\s+extends\b/.test(text) && text.length <= MAX_SOURCE) errors.set(file, { file, names: [], text });
  }
  return { rule, candidates, errors: [...errors.values()], signature: signatures.join('\n') };
}

/** One rule: its link, the proof and the review. False when something is still missing. */
async function one(root: string, config: Config, deps: { llm: LlmClient; run?: RunDeps }, t: Target, lines: string[]): Promise<boolean> {
  const { id } = t.rule;
  const cases = (await loadCases(root, id, 'draft')) ?? (await loadCases(root, id, 'locked'));
  const reference = (await readReference(root, id, 'draft')) ?? (await readReference(root, id, 'locked'));
  if (cases === null || reference === null || 'problems' in parseFor(id, 'draft', reference, { types: false })) {
    lines.push(`${id}: no link drafted: the rule needs a case set and a reference first`);
    return false;
  }
  let where: Where | null = null;
  for (const w of ['draft', 'locked'] as const) if (where === null && (await readLinkText(root, id, w)) !== null) where = w;
  const fresh = where === null;
  if (where !== null) lines.push(`link kept: ${linkRel(id, where)}`);
  else {
    const got = await askLink(root, config, deps.llm, t, cases);
    if ('none' in got) {
      lines.push(`${id}: no link drafted; see ${reviewRel(id)}`);
      await review(root, id, ['## No link', '', ...got.none, '']);
      return false;
    }
    await mkdir(draftsDir(root), { recursive: true });
    await writeFile(path.join(root, linkRel(id, 'draft')), got.source, 'utf8');
    where = 'draft';
    lines.push(`${id}: link -> ${linkRel(id, 'draft')}`);
  }

  let text = (await readLinkText(root, id, where))!;
  let loaded = (await loadLink(root, id, where, config))!;
  const attempt = (link: string) => runProofs(root, [{ ruleId: id, dir: root, link, reference, cases, tsconfig: config.verify.tsconfig, buildOutputs: config.verify.buildOutputs }], config.proof.effort, undefined, deps.run);
  let proof: ProofResult = { result: 'unproved', why: 'problems' in loaded ? loaded.problems.join('; ') : 'the proof did not run' };
  let unavailable: string | undefined;
  if ('code' in loaded) {
    let r = await attempt(text);
    const first = 'unavailable' in r ? undefined : r.get(id);
    // A new link that lets an error of the code through: most often it looks for the wrong field or text. Said once more,
    // with the input and the error, never with what the reference answers.
    if (fresh && first?.result === 'wrong' && unnamedError(first.code) !== null && 'error' in first.code) {
      const better = await askLink(root, config, deps.llm, t, cases, { source: text, said: `on the input ${JSON.stringify(first.input)} the function threw ${first.code.error}, and no branch of the catch took it. Read the error class again: which field or text tells its cases apart? If this error is a refusal the outcomes know, name it.` });
      if ('source' in better && better.source !== text) {
        await writeFile(path.join(root, linkRel(id, 'draft')), better.source, 'utf8');
        text = better.source;
        loaded = (await loadLink(root, id, where, config))!;
        if ('code' in loaded) r = await attempt(text);
      }
    }
    if ('unavailable' in r) unavailable = r.unavailable;
    else if ('code' in loaded) proof = r.get(id)!;
    else proof = { result: 'unproved', why: loaded.problems.join('; ') };
  }
  const status = statusOf(cases, 'code' in loaded ? loaded.code : null, { ...proof, failedCases: [] }, unavailable);
  lines.push(`${id}: ${{ proved: 'proved', wrong: 'the code differs from the reference', unproved: `not proved: ${status.why}`, unavailable: `proof not run: ${status.why}` }[status.state]}`);
  await review(root, id, [
    '## Proof', ...proofLines(id, status, { checked: false }), '',
    'Not checked in JavaScript yet: the link is not locked, so nothing of it has run.', '',
    `## Link (${linkRel(id, where)})`, '',
    'It says which function the rule is about and how its result reads as an outcome. Check both: a proof is only about the function called here.', '',
    '```ts', text.trimEnd(), '```', '',
  ]);
  return !('problems' in loaded && loaded.link.length > 0);
}

async function askLink(root: string, config: Config, llm: LlmClient, t: Target, cases: CaseFile, again?: { source: string; said: string }): Promise<{ source: string } | { none: string[] }> {
  const { id } = t.rule;
  const shape = inputShape(cases);
  if ('problem' in shape) return { none: [shape.problem] };
  const user = linkUser(t.rule, cases.outcomes, shape.type, t.candidates, t.errors);
  let problems: string[] = [];
  let extra = again ? linkRetry(again.source, [again.said]) : '';
  for (const label of again ? [`link:${id}:error`] : [`link:${id}`, `link:${id}:retry`]) {
    const { data } = await llm.call({ label, system: LINK_SYSTEM, user: user + extra, schema: LinkAnswerSchema });
    if (data.source === null) return { none: [`No function fits the rule: ${data.reason.trim() || 'the model gave no reason'}`] };
    const source = data.source.trimEnd() + NL;
    const read = checkLink(root, id, source, config);
    // Only what is wrong with the link itself goes back: the code it calls is not the model's to change.
    problems = 'problems' in read ? read.link : [];
    if (problems.length === 0) return { source };
    extra = linkRetry(source, problems);
  }
  return { none: ["The model's link cannot be used:", '', ...problems.map((p) => `- ${p}`)] };
}

/** Puts the part about the proof on top of the review draftCases has just written. */
async function review(root: string, id: string, part: string[]): Promise<void> {
  const file = path.join(root, reviewRel(id));
  const text = (await readFile(file, 'utf8')).replace(/\r\n/g, NL);
  const end = text.indexOf(NL) + 1;
  await writeFile(file, `${text.slice(0, end)}${NL}${part.join(NL)}${text.slice(end)}`, 'utf8');
}
