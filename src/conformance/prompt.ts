import type { Rule } from '../rules/schema.js';

export const CASES_SYSTEM = `You write the shared test cases for one rule that several implementations ("sites") of the same behavior must all pass. Each site runs every case through its real code and reports an outcome; lemmata compares them.

Outcomes:
- "outcomes" lists the outcomes this rule uses: "accept", "reject", "reject:<code>" (a short reason code, e.g. reject:too-long) or "value" (the rule computes a result).
- An example's "expect" is one of those outcomes, or "value:<JSON>" for a computed result (then list "value" in outcomes; give "tolerance" for floating-point results, else null).
- "valueMeaning" says in one short sentence what that result is, with its unit, e.g. "the amount paid back, in cents" or "true when the change may be saved, false when it is refused"; null without "value". Others write code from this sentence without seeing your examples, so every example must fit it. Say only what the result is: never when it is which, no limits and no example values.
- Prefer reason codes where the rule has distinct ways to reject; a site that only knows accept/reject (a form, say) maps the codes down, so an example may also expect plain "reject" with "sites" naming only such sites.

Examples (the oracle; a person reviews them):
- Cover both sides: inputs that must be accepted and inputs that must be rejected, and each boundary of the rule exactly at, just inside and just outside it.
- For each condition of the rule, give a pair of examples whose inputs differ only in that condition, one where it holds and one where it does not, so that an implementation missing the condition fails one of them.
- "inputJson" is the input as JSON text (an object with the fields the behavior takes; add context such as caller or role as fields when the rule depends on it).
- "sites" lists the site ids a case applies to; empty means every site. "notApplicable" names sites the case does not apply to, each with a short reason.
- Every site must be reached by at least one example. Use only the site ids shown to you. Case ids are short, unique and readable.

Probes (no expected outcome; every site must agree on them):
- "generatorsJson" is a JSON object, one generator per input field, matching the shape of the example inputs. Generators: {"type":"string","minLength","maxLength","chars":"alnum|ascii|unicode|email","edge":[...]}, {"type":"integer","min","max","edge":[...]}, {"type":"number","min","max","edge":[...]}, {"type":"boolean"}, {"type":"enum","values":[...]}, {"type":"object","fields":{...}}, {"type":"array","items":<generator>,"minItems","maxItems"}, {"type":"const","value":...}, {"type":"nullable","of":<generator>} for a value that may also be null, {"type":"oneOf","of":[<generator>, ...]} for one of several kinds of value. Optional keys may be left out; put the rule's boundaries in "edge".
- "count" is how many probe inputs to make, 20 to 100. Use null for probes only when the input cannot be generated.`;

export const REFERENCE_SYSTEM = `You write the reference function for one rule: a short TypeScript function that says exactly what the rule means. It is the measure that every real implementation is compared with, and a person reads it line by line. Clear beats clever: follow the wording and order of the rule, use its pinned values as named constants, and add nothing the spec does not say.

The file:
- Declares "type Input" (given to you) and "type Outcome", a union of object types, one per outcome the function returns: { outcome: 'accept' }, { outcome: 'reject:<code>' } or { outcome: 'value'; value: <type> }. Use only the outcome names given to you, and the finest reject code that applies.
- Exports exactly one function: "export function reference(input: Input): Outcome". No imports.

Only this syntax exists; anything else is refused:
- type aliases, top-level "const", other functions in the file (no recursion, plain parameters);
- const, let, assignment to a variable (also +=, -=, *=), if/else, return, "for (const x of listOrText)", the conditional operator;
- integers (no fractions), strings, booleans, null, undefined, object and array literals, field access, array index;
- ===, !==, <, <=, >, >=, &&, ||, !, ??; + - * % on integers; + on two strings;
- Math.floor(a / b), Math.ceil(a / b), Math.trunc(a / b) (the only divisions), Math.min, Math.max, Math.abs;
- .length, .includes, .startsWith, .endsWith on text; .length and .includes on arrays.
Not allowed, among others: regular expressions, arrow functions, array methods such as map or filter, spread, destructuring, template strings with values, ?., typeof, casts, dates.
Conditions must be true or false, never a number or text: write "text.length > 0", not "text". An array index out of range is an error. The file must pass TypeScript's strict check.

Where the spec leaves something open, take the plainest reading and say so in a one-line comment. Answer with the whole file in "source".`;

/** For everyone who writes code that gives or reads the rule's value. */
export const meaningLine = (meaning: string | undefined): string[] => (meaning === undefined ? [] : [`What the value is: ${meaning}`]);

export function referenceUser(rule: Rule, spec: { path: string; text: string }, outcomes: string[], input: string, meaning?: string): string {
  const pins = Object.entries(rule.pinned).map(([k, v]) => `${k}=${v}`);
  return [
    `Rule ${rule.id} (criticality ${rule.criticality}): ${rule.statement}`,
    ...(pins.length > 0 ? [`Pinned values: ${pins.join(', ')}`] : []),
    '',
    `Outcomes: ${outcomes.join(', ')}`,
    ...meaningLine(meaning),
    `type Input = ${input};`,
    '',
    `Its spec, ${spec.path}:`,
    spec.text,
  ].join('\n');
}

export const referenceRetry = (source: string, problems: string[]): string =>
  ['', '', 'Your last file was refused:', '```ts', source, '```', 'Problems:', ...problems.map((p) => `- ${p}`), 'Write the whole file again with these fixed.'].join('\n');

export type SiteLabel = { id: string; label: string };

export function casesUser(rule: Rule, spec: { path: string; text: string }, sites: SiteLabel[], signature?: string): string {
  const pins = Object.entries(rule.pinned).map(([k, v]) => `${k}=${v}`);
  return [
    `Rule ${rule.id} (criticality ${rule.criticality}): ${rule.statement}`,
    ...(pins.length > 0 ? [`Pinned values: ${pins.join(', ')}`] : []),
    '',
    ...(signature === undefined
      ? []
      : [
          'The function that decides this rule takes:',
          signature,
          'Give the input the same fields: one per parameter, or, where it takes a single object, the fields of that object. Use the same names, nesting and values ("cancelled" stays "cancelled", never true), and null for a value that may be missing. This is about the shape only: what the outcome must be comes from the rule and the spec, whatever the names suggest.',
          '',
        ]),
    ...(sites.length > 0
      ? ['Sites implementing it:', ...sites.map((s) => `- ${s.id}: ${s.label}`)]
      : [
          'It has no sites: the cases are for one function of the repo, so leave "sites" and "notApplicable" empty in every example.',
          'The probe generators matter more than usual here: the function will be proved right for every input they can make. Always give them, make them as wide as the rule is meant to hold, give every field that can be null a "nullable" generator, or null is left out of the proof, and use no "number" generator: only whole numbers can be proved.',
        ]),
    '',
    `Its spec, ${spec.path}:`,
    spec.text,
  ].join('\n');
}
