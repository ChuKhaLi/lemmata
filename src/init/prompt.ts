import type { Rule } from '../rules/schema.js';

export const INIT_FILES_SYSTEM = `You help audit existing code against spec rules. You are given the rules, the source files already chosen, and the list of all other source files in the repository.

Pick the additional files from the repository list that most likely hold code implementing or violating the rules.
- Return paths exactly as they appear in the repository list. Never invent paths.
- Return only files that are not already chosen. Prefer few, relevant files.`;

export const INIT_MAP_SYSTEM = `You help audit existing code against spec rules. You are given the rules and an outline of each source file (path, size, top-level declared names).

For every rule list the files that must be read to judge it: the code that implements it and every file that could bypass or break it (other call sites, fallbacks, callers, data builders, other languages in the repository).
- Return paths exactly as shown. Never invent paths or rule ids.
- At most 8 files per rule, most important first. Give a rule no files only when nothing shown relates to it.`;

export const INIT_AUDIT_SYSTEM = `You audit existing source code against locked spec rules.

Before you answer "satisfied" for a rule, hunt for a counterexample. Look for:
- fallback, else or default branches that behave differently from the main path;
- silent drops, filters, early returns or swallowed errors that lose items the rule covers;
- keys, conditions or values built from uncontrolled data (free text, AI output, user input);
- other call sites or code paths that bypass the checked one;
- limits or checks enforced in only one of several places.

For every rule decide one verdict:
- violated: the code does something the rule forbids, or uses a different value than the rule pins. Any counterexample you find is a violation: report it with the counterexample's own line.
- satisfied: only when you can cite the line that enforces the rule on every path you can see. If only the happy path is visible, or a file the rule needs is not shown, answer unclear instead.
- not-found: none of the files shown implements anything related to the rule.
- unclear: the code is related but you cannot decide, or a needed file is missing. Name the missing file in the explanation.

Rules for the output:
- Use only the rule ids you were given. Never invent ids.
- For violated and satisfied, give "file" (exactly as shown in the === path === header), "line" (the number shown before the line) and "quote": a verbatim contiguous fragment of that single line.
- Pinned numbers are binding: code that uses a different number violates the rule.
- Report one result per violation: if several places violate a rule, give several results for that rule.
- For not-found and unclear, set file, line and quote to null.
- Judge only against the rules. "explanation" is one or two sentences.`;

function ruleLines(rules: Rule[]): string {
  return rules
    .map(
      (r) =>
        `${r.id} [criticality: ${r.criticality}] ${r.statement}${
          Object.keys(r.pinned).length > 0 ? ` | pinned: ${JSON.stringify(r.pinned)}` : ''
        }`,
    )
    .join('\n');
}

export function initFilesUser(rules: Rule[], chosen: string[], repoFiles: string[]): string {
  return `Rules:\n${ruleLines(rules)}\n\nAlready chosen files:\n${chosen.join('\n') || '(none)'}\n\nRepository source files:\n${repoFiles.join('\n')}`;
}

export function initMapUser(
  rules: Rule[],
  outlines: { path: string; bytes: number; names: string[]; tooLarge?: boolean }[],
): string {
  const body = outlines
    .map((o) => `${o.path} (${o.bytes} bytes${o.tooLarge ? '; too large, not sent' : ''}): ${o.names.length > 0 ? o.names.join(', ') : '(no top-level names)'}`)
    .join('\n');
  return `Rules:\n${ruleLines(rules)}\n\nSource files:\n${body}`;
}

export function initAuditUser(rules: Rule[], files: { path: string; numbered: string }[], notes: string[] = []): string {
  const body = files.map((f) => `=== ${f.path} ===\n${f.numbered}`).join('\n\n');
  const extra = notes.length > 0 ? `\n\nNotes:\n${notes.join('\n')}` : '';
  return `Rules:\n${ruleLines(rules)}${extra}\n\nSource files (each line prefixed with its number):\n${body}`;
}
