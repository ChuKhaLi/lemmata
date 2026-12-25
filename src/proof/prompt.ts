import { meaningLine } from '../conformance/prompt.js';
import type { Rule } from '../rules/schema.js';

export const LINK_SYSTEM = `You connect one rule to the function of a repository that decides it. lemmata will prove that function equal to the rule's reference for every input in a range. You write the link: a very small TypeScript file that hands the rule's input to the function and says how its result, or the error it throws, reads as an outcome.

The file:
- imports the function (and the error classes it throws) from the repo, with a path relative to .lemmata/conformance/, e.g. import { refund, NegativeAmount } from '../../src/refund.js';
- declares "type Input" (given to you);
- exports exactly one function: "export function link(input: Input): { outcome: string; value?: <type> }".

The link must not decide anything itself; lemmata refuses a file that breaks one of these:
- exactly one call, in one place, to a function imported from the repo's own source, never under a condition or in a loop;
- before the call, only fields of the input, constants, and objects or lists of these; the only condition is a check for null or undefined, e.g. input.note === null ? undefined : input.note. No arithmetic, no comparison, no cleaning up;
- after the call, only the result, the caught error and constants; never the input again;
- a catch names each error it reads with "e instanceof <error class>", may also compare e.message or a field such as e.code with a text, and ends with "throw e;". Never catch TypeError; "e instanceof Error" alone is refused too, since it also takes crashes: for a plain Error add e.message === '<its text>'.

Outcomes are { outcome: 'accept' }, { outcome: 'reject:<code>' } or { outcome: 'value', value: ... }. Use only the outcome names given to you. A function that returns nothing and throws when it refuses gives 'accept' after the call. The file must pass TypeScript's strict check.

Where you are told what the value is, give exactly that. When the function's result means something else, turn it into that with a comparison of the result and constants, e.g. value: result === null; if that is not enough, answer with "source": null.

Pick the function that makes the rule's decision, not one that only calls it among other work. If none of the candidates can be linked this way (it needs something the input does not hold, does the decision in the middle of other work, or is async), answer with "source": null and say why in "reason", in one or two sentences a developer can act on. Otherwise give the whole file in "source" and leave "reason" empty.`;

export type Candidate = { file: string; names: string[]; text: string };

export function linkUser(rule: Rule, outcomes: string[], input: string, candidates: Candidate[], errors: Candidate[], meaning?: string): string {
  const pins = Object.entries(rule.pinned).map(([k, v]) => `${k}=${v}`);
  return [
    `Rule ${rule.id} (criticality ${rule.criticality}): ${rule.statement}`,
    ...(pins.length > 0 ? [`Pinned values: ${pins.join(', ')}`] : []),
    '',
    `Outcomes: ${outcomes.join(', ')}`,
    ...meaningLine(meaning),
    `type Input = ${input};`,
    '',
    ...candidates.flatMap((c) => [`Candidate ${c.names.join(', ')} in ${c.file}:`, '```ts', c.text, '```', '']),
    ...errors.flatMap((c) => [`${c.file}, which it imports (error classes; look here for the field that tells refusals apart):`, '```ts', c.text, '```', '']),
  ].join('\n');
}

export const linkRetry = (source: string, problems: string[]): string =>
  ['', 'Your last file was refused:', '```ts', source, '```', 'Problems:', ...problems.map((p) => `- ${p}`), 'Write the whole file again with these fixed.'].join('\n');
