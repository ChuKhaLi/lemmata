import type { PartialNote, SupersedeProposal } from './detect.js';

type Statements = Map<string, { statement: string; specPath: string }>;

const describe = (id: string, statements: Statements): string => {
  const s = statements.get(id);
  return s ? `${id} (${s.specPath}): ${s.statement}` : id;
};

/** Review-file lines for the superseded-rule check; empty when there is nothing to say. */
export function renderSupersedeSection(
  specId: string,
  proposals: SupersedeProposal[],
  partial: PartialNote[],
  statements: Statements,
  notRun?: string,
): string[] {
  const lines: string[] = [];
  if (notRun !== undefined) lines.push(`Superseded-rule check did not run: ${notRun}`, '');
  if (proposals.length > 0) {
    lines.push('## Rules this spec replaces', '');
    lines.push(
      `Keep an entry in .lemmata/drafts/${specId}.supersedes.yaml to confirm it, delete it to reject it; accepting needs --allow-changes.`,
      '',
    );
    for (const p of proposals) {
      lines.push(`- ${describe(p.rule, statements)}`);
      for (const id of p.by) lines.push(`  - replaced by ${describe(id, statements)}`);
      lines.push(`  - why: ${p.reason}`);
    }
    lines.push('');
  }
  if (partial.length > 0) {
    lines.push('## Rules to edit by hand', '');
    for (const p of partial) {
      lines.push(`- ${describe(p.rule, statements)}`);
      for (const id of p.by) lines.push(`  - partly covered by ${describe(id, statements)}`);
      lines.push(`  - why: ${p.reason}`);
    }
    lines.push('');
  }
  return lines;
}
