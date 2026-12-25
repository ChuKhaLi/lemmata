import { z } from 'zod/v4';
import type { Rule } from '../rules/schema.js';
import { numbered } from '../specs/superpowers.js';
import type { PlanDoc } from '../specs/types.js';
import { MAIN_SUITE, type Suite } from '../suites.js';
import type { Contract } from './contract.js';
import type { SurvivorRecord } from './survivors.js';

/** LLM-facing (zod v4) shape of a contract entry; each entry is re-validated with the v3 `ContractEntrySchema`. */
export const ContractEntryOutSchema = z.object({
  module: z.string(),
  export: z.string(),
  signature: z.string(),
  rules: z.array(z.string()),
  origin: z.enum(['existing', 'plan', 'proposed']),
});

export const EvidenceOutputSchema = z.object({
  files: z.array(z.object({ path: z.string(), content: z.string() })),
  contract: z.array(ContractEntryOutSchema),
  skipped: z.array(z.object({ ruleId: z.string(), reason: z.string() })),
  codeBreaksRule: z.array(z.object({ ruleId: z.string(), reason: z.string() })).optional(),
  /** survivors mode: survivors no test could be written for (equivalent mutant, or outside the rule) */
  notAboutRule: z.array(z.object({ ruleId: z.string(), survivor: z.string(), reason: z.string() })).optional(),
});
export type EvidenceOutput = z.infer<typeof EvidenceOutputSchema>;

export const EVIDENCE_SYSTEM = `You write Vitest evidence tests for locked spec rules, before or alongside the implementation. You never see function bodies, only exported declarations, so test the behavior each rule demands through the public interface.

Layout:
- Exactly one test file per rule, with path "<ruleId>.test.ts" (for example "R-demo-001.test.ts"). Paths are relative to the spec's evidence directory.
- The declarations include the repository's own test harnesses (paths under testing/, test-support/ and the like). Use them to build the app's dependencies (database, job runner, fake providers) before deciding a rule cannot be reached, and prefer them over writing your own.
- Shared helper code may go in "helpers/<name>.ts" (no other directories, no "..", no absolute paths). Test setup (fixtures, fakes, harnesses, test environments) always goes in helpers/, never in a "proposed" or "plan" contract module: those are product interfaces someone must build. Helpers must not call witness() or checkProperty(), register tests (it/test/describe), or import 'vitest', '@vitest/*' or 'lemmata/witness'; keep every assertion in the rule's own .test.ts.
- Write files only for the rules you were given.

Conventions (mandatory):
- Every test name contains the rule id in brackets, for example it('caps at 36 clips [R-demo-001]', ...).
- Import witness and checkProperty from 'lemmata/witness': import { checkProperty, witness } from 'lemmata/witness';
- Call witness('<ruleId>') in the rule's own .test.ts file, exactly where the rule's condition actually occurs (for example right after building an input that exceeds the limit). Calls made inside helpers are ignored by lemmata, so the rule would never be proven.
- Rules with target_level L3 or higher need at least one property test, written in the rule's own .test.ts file as checkProperty('<ruleId>', fc, fc.property(...)) with import fc from 'fast-check'. Never use fc.assert; checkProperty runs the property and fails the test on a counterexample. checkProperty is synchronous: never pass fc.asyncProperty (its body would never run). For async work (HTTP calls, database reads), sample the inputs (fc.sample), await the results first, then check a synchronous fc.property over the collected results.
- Every test asserts something real (expect/assert). No .skip, .only, .todo, "as any" or double casts.
- No file snapshots (toMatchSnapshot, toMatchFileSnapshot, toThrowErrorMatchingSnapshot) and no __snapshots__ files. If a snapshot helps, use toMatchInlineSnapshot with the expected value written out; an empty inline snapshot fails.
- Never lose an assertion: no try block around one whose catch is empty or only logs (to test that something throws, use expect(() => ...).toThrow() or await expect(p).rejects.toThrow()), and await or return every promise whose callback asserts and every expect(...).resolves / .rejects.
- Never touch the test context's task (no ctx.task, ['task'], { task } destructuring, Reflect.get(ctx, 'task'), getCurrentTest/getCurrentSuite, 'vitest/suite' or '@vitest/runner'), and never write the word "lemmata" in a string other than the 'lemmata/witness' import: lemmata records witnesses there.
- Imports name repository files by literal relative paths that stay inside the repository, or packages by plain name. No computed import()/require() paths, no loader queries (?raw, ?url) or %-escapes, no absolute or file: paths, no "." or ".." segments after a package name, no import.meta.glob.
- Pinned values are binding: test the exact numbers the rule pins.
- Test the behavior where the user meets it: call the outermost entry point on the rule's path that the declarations offer (the view/query a screen reads, the route handler, the job handler, the command), not an internal helper it happens to use. A helper can pass while the entry point uses it wrongly (for example a sort function that is correct while the list view never calls it). Test a helper directly only when the rule is about that helper itself, and then also test through the entry point when one is declared.
- For each rule, besides the main case, test the edge cases the rule's wording implies, whenever the declarations make them reachable: empty or absent inputs (no items of a kind present, so the rule must still hold for the others), a referenced record or file that no longer exists (all files missing, source deleted), and two consumers of one shared resource (the second one must be handled too, not only the first).
- An edge-case test must actually create the condition its name states. Check what each helper or entry point does before the next step: if it waits for background work to finish (drains a queue, awaits a job, settles a promise), a test about "while X is still running" needs a step that does not wait, or it only repeats the plain case. When the declarations offer no way to create the condition, leave that case out instead of writing a test that only claims it. Once the condition exists, assert what the rule demands in that case (for example the minimum gap between two accents across a loop seam), not only that the output looks plausible: a test that sets up the edge case but checks something weaker passes when the rule is broken.
- Property-test generators must be able to produce collisions whenever inputs can collide: two items with the same key, id, name or target, duplicates, or two inputs mapping to one shared output. Assert what the rule says happens then. Never narrow a generator (unique arrays, fixtures with all-distinct values, filters) just so an invariant holds; if the invariant does not hold for colliding inputs, the invariant is wrong for the rule, so state the right one.

Interface contract ("contract"):
- List every export your tests use from repository code: module (repo-relative posix path of the .ts file, e.g. "src/covers/pick.ts"), export (the exported name), signature (a TypeScript declaration: either a type such as "(clips: string[]) => string[]", or a full declaration such as "interface Clip { id: string }" or "function pick(xs: string[]): string[]"), rules (the rule ids that use it) and origin.
- origin "existing": the export already exists (it appears in the declarations you were given); copy its signature.
- origin "plan": the module does not exist yet, but the plan names it and its shape.
- origin "proposed": neither the code nor the plan fixes it; you chose the interface. Keep proposals minimal.
- Reuse entries of the locked contract unchanged unless a rule forces a change.
- Import repository modules by relative path from the test file's location (given in the request).

If a rule cannot be tested through code at all, put it in "skipped" with a one-sentence reason instead of writing a file.`;

/** Appended to EVIDENCE_SYSTEM when the request carries surviving mutants of one rule. */
export const EVIDENCE_SURVIVORS_SYSTEM = `Survivors mode: you are given ONE rule, its existing tests (read-only) and a numbered list of surviving mutants. A surviving mutant is a small change to the code that the existing tests did not notice. Each entry shows the code location, the enclosing function and only the mutated snippet (the original text and its replacement); you still do not see function bodies.

Write additional tests for this one rule in its usual "<ruleId>.test.ts" path; it is saved as a new file next to the existing ones, so import everything it uses (do not rely on imports or locals of the existing files). Aim them at the listed survivors: each new test must fail when its survivor is applied, because the rule would then be broken. Derive every test from the rule's wording and pinned values, never from the mutated snippet: the snippet only tells you where the existing tests are blind.
- Use the same public entry points as the existing tests and the same conventions as above (rule id in each test name, witness, no snapshots).
- Mention a survivor's id (S1, S2, ...) in a comment above the test aimed at it.
- Kill survivors only through the rule: never assert something the rule does not require. A test that pins the implementation (an internal value, a call order, an incidental output) instead of the rule's behavior is wrong, even if it would kill the mutant.
- Import existing helpers; write no helpers and propose no new interfaces (no "plan" or "proposed" contract entries). List in "contract" the "existing" exports your new tests use, copying their signature from the declarations, and keep the locked contract's entries.
- Do not repeat the existing tests; add only what kills a survivor.
- Every survivor you wrote no test for goes in "notAboutRule" as { ruleId, survivor, reason } with a one-line reason: the mutant is equivalent (no observable behavior changes) or the code it changes lies outside what the rule demands. If every listed survivor goes in "notAboutRule", return no file at all.`;

const ruleLine = (r: Rule): string =>
  [
    `${r.id} [kind: ${r.kind}] [criticality: ${r.criticality}] [target_level: ${r.target_level}] ${r.statement}`,
    Object.keys(r.pinned).length > 0 ? `  pinned: ${JSON.stringify(r.pinned)}` : null,
    r.witness ? `  witness (an input where the condition occurs): ${r.witness}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');

const contractText = (c: Contract | null): string =>
  c && c.entries.length > 0
    ? c.entries
        .map((e) => `- ${e.module}#${e.export}: ${e.signature} (origin: ${e.origin}; rules: ${e.rules.join(', ') || '-'})`)
        .join('\n')
    : '(none)';

const mapText = (m: Map<string, string>): string =>
  m.size > 0 ? [...m].map(([p, t]) => `--- ${p}\n${t.trimEnd()}`).join('\n\n') : '(none)';

/** The function a rule's locked link calls, by the import that gives it (`default`: a default export). file: repo-relative. */
export type LinkedFunction = { ruleId: string; file: string; name: string; definedIn: string };

const linkedText = (linked: LinkedFunction[] | undefined): string =>
  linked === undefined || linked.length === 0
    ? ''
    : `
Functions that decide a rule (a person reviewed and locked this; the function exists in the code). Test the rule through the function given here, with an "existing" contract entry, besides any entry point that uses it; never propose another function for the same decision:
${linked.map((l) => `- ${l.ruleId}: ${l.file}#${l.name}${l.name === 'default' ? ' (its default export)' : ''}`).join('\n')}
`;

export type EvidencePromptContext = {
  specId: string;
  /** repo-relative posix dir of the spec's evidence, e.g. tests/lemmata/demo */
  specDir: string;
  rules: Rule[];
  plans: PlanDoc[];
  declarations: Map<string, string>;
  helpers: Map<string, string>;
  contract: Contract | null;
  /** the functions the rules' locked links call; absent or empty = none */
  linked?: LinkedFunction[];
  wiring: { path: string; text: string; truncated: boolean }[];
  /** maintainer-written testing guides (evidence.guides); absent = none */
  guides?: { path: string; text: string; truncated: boolean }[];
  /** the suite these tests run in; absent or main = the repository's own vitest run */
  suite?: Suite;
  /** setup files the suite's test target runs before every test (angular: `setupFiles`) */
  testSetup?: string[];
  /** survivors mode: one rule's surviving mutants and its existing tests (shown read-only) */
  survivors?: {
    ruleId: string;
    list: { id: string; record: SurvivorRecord }[];
    existing: { path: string; content: string }[];
  };
};

function survivorsText(s: EvidencePromptContext['survivors']): string {
  if (!s) return '';
  const existing = s.existing.map((f) => `--- ${f.path}\n${f.content.trimEnd()}`).join('\n\n') || '(none)';
  const list = s.list
    .map(
      ({ id, record: r }) =>
        `${id} ${r.file}:${r.line} in ${r.function} [${r.why}]: ${r.mutator} \`${r.original}\` → \`${r.replacement}\``,
    )
    .join('\n');
  return `

Existing tests of ${s.ruleId} (read-only; they stay as they are, do not repeat them):
${existing}

Surviving mutants of ${s.ruleId} (write tests that kill them):
${list || '(none)'}`;
}

/** How a non-main suite's tests run, so the writer targets that runner. Empty for main. */
function environmentText(suite: Suite | undefined, testSetup: string[]): string {
  if (!suite || suite.name === MAIN_SUITE) return '';
  const lines = [`Test environment (suite ${suite.name}):`];
  if (suite.description.trim() !== '') lines.push(suite.description.trim());
  if (suite.runner === 'angular') {
    const setup =
      testSetup.length === 0 ? '' : `; ${testSetup.join(', ')} already ${testSetup.length === 1 ? 'runs' : 'run'}`;
    lines.push(`Tests run with ng test (Vitest, jsdom, Angular TestBed)${setup}; name files R-<id>.test.ts`);
  } else if (suite.root !== null) {
    lines.push(
      `Tests run with vitest in the package ${suite.root} (its own vitest config, tsconfig and dependencies), not at the repository root; write imports relative to the test file: they resolve against that package`,
    );
  }
  return `\n${lines.join('\n')}\n`;
}

function guidesText(guides: EvidencePromptContext['guides']): string {
  if (!guides || guides.length === 0) return '';
  const files = guides.map((g) => `--- ${g.path}\n${g.text.trimEnd()}`).join('\n\n');
  return `\nHow to test this repository (written by its maintainers; follow it when you build state):\n${files}\n`;
}

function wiringText(wiring: EvidencePromptContext['wiring']): string {
  if (wiring.length === 0) return '';
  const files = wiring.map((w) => `--- ${w.path}\n${w.text.trimEnd()}`).join('\n\n');
  return `\nProduction wiring (how the application connects its services; build test harnesses the same way):\n${files}\n`;
}

export function evidenceUser(ctx: EvidencePromptContext): string {
  const up = '../'.repeat(ctx.specDir.split('/').length);
  const plans = ctx.plans.length
    ? ctx.plans.map((p) => `--- ${p.path} (each line prefixed with its number)\n${numbered(p.lines)}`).join('\n\n')
    : '(none)';
  return `Spec: ${ctx.specId}
Test files live in ${ctx.specDir}/ (so the repository root is "${up}" from a test file; e.g. src/a.ts is imported as "${up}src/a").
${environmentText(ctx.suite, ctx.testSetup ?? [])}
Rules to write evidence for:
${ctx.rules.map(ruleLine).join('\n')}

Plans:
${plans}

Exported declarations of existing modules (no bodies):
${mapText(ctx.declarations)}

Existing helpers in ${ctx.specDir}/helpers (declarations only; import them instead of duplicating):
${mapText(ctx.helpers)}
${guidesText(ctx.guides)}${wiringText(ctx.wiring)}${linkedText(ctx.linked)}

Contract so far:
${contractText(ctx.contract)}${survivorsText(ctx.survivors)}`;
}

export function evidenceRepairUser(
  ctx: EvidencePromptContext,
  files: { path: string; content: string }[],
  failures: string[],
): string {
  return `${evidenceUser(ctx)}

Your previous answer failed deterministic checks. Current files:
${files.map((f) => `--- ${f.path}\n${f.content.trimEnd()}`).join('\n\n') || '(none)'}

Failures:
${failures.map((f) => `- ${f}`).join('\n')}

Return corrected files for the failing rules (one "<ruleId>.test.ts" each, plus any helpers they need), the full contract, and "skipped" for any failing rule you cannot fix. Files of rules that passed are kept as they are.`;
}

export function evidenceTrialRepairUser(
  ctx: EvidencePromptContext,
  files: { path: string; content: string }[],
  failures: { ruleId: string; failure: string }[],
): string {
  return `${evidenceUser(ctx)}

Current files:
${files.map((f) => `--- ${f.path}\n${f.content.trimEnd()}`).join('\n\n') || '(none)'}

These tests failed when run against the current code. Failures:
${failures.map((f) => `- ${f.ruleId}: ${f.failure}`).join('\n')}

Most failures are a wrong test: a wrong setup, a wrong input value, or matching wording the code does not use. Fix the test so it checks exactly what the rule says.

Never weaken an assertion until it passes. If the failure shows the code really breaks the rule, leave that test unchanged and add it to "codeBreaksRule" with a one-sentence reason quoting the rule.

You may fix helpers of this batch; helpers of earlier batches are fixed: add a new helper instead.

Return corrected files for the failing rules (one "<ruleId>.test.ts" each, plus any helpers they need), the full contract, "skipped" for any failing rule you cannot test, and "codeBreaksRule" for rules the code really breaks. Files of rules that passed are kept as they are.`;
}
