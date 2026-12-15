import type { Rule } from '../rules/schema.js';

export const SUPERSEDE_SYSTEM = `You compare the rules of a newer spec with the rules of an older spec and find old rules that the newer spec replaces.

For each old rule that a newer rule touches, give one answer:
- kind "full": only when the newer rules together make the old rule wrong or unnecessary (for example the newer rule sets a different limit for the same thing, or removes the behavior). Code that satisfies the newer rules would break or no longer need the old rule.
- kind "partial": when part of the old rule still holds and only part of it is replaced.
- A newer rule that only renames something the old rule mentions (a program name, command name or file path) is not a partial change: the old rule still holds under the new name, so say nothing. Exception: when the old rule pins exact user-visible text or a file path that the rename changes (for example an exact message "run specproof verify --cache first", or "config-verify.md must document ..."), the rename does change it: answer "partial" (or "full" when the old rule is only about that name or text).
- Say nothing for old rules that do not conflict with any newer rule. Rules about different things are not in conflict, even when they look alike.

Rules for the output:
- "oldId" is the id of an old rule and "newIds" lists the ids of the newer rules that replace it. Use only ids shown to you; never invent ids.
- "reason" is one short sentence saying what changed.
- Return an empty list when nothing is replaced.`;

function show(r: Rule): string {
  const pins = Object.entries(r.pinned).map(([k, v]) => `${k}=${v}`);
  return `${r.id}: ${r.statement}${pins.length ? `\n  pinned: ${pins.join(', ')}` : ''}`;
}

export function supersedeUser(
  newSpecPath: string,
  newRules: Rule[],
  older: { specPath: string; rules: Rule[] }[],
): string {
  const olds = older.map((o) => `Older spec ${o.specPath}, its rules:\n${o.rules.map(show).join('\n')}`).join('\n\n');
  return `Newer spec ${newSpecPath}, its rules:\n${newRules.map(show).join('\n')}\n\n${olds}`;
}
