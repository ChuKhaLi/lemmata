import { z } from 'zod/v4';
import type { LlmClient } from '../llm/types.js';
import type { Rule } from '../rules/schema.js';
import type { SpecDoc } from '../specs/types.js';
import { SUPERSEDE_SYSTEM, supersedeUser } from './prompt.js';

/** The active rules of one older spec. */
export type Candidate = { specId: string; specPath: string; rules: Rule[] };
export type SupersedeProposal = { rule: string; by: string[]; reason: string };
export type PartialNote = { rule: string; by: string[]; reason: string };

export const SupersedeAnswerSchema = z.object({
  answers: z.array(
    z.object({
      oldId: z.string(),
      newIds: z.array(z.string()),
      kind: z.enum(['full', 'partial']),
      reason: z.string(),
    }),
  ),
});

function merge(into: Map<string, SupersedeProposal>, rule: string, by: string[], reason: string): void {
  const seen = into.get(rule);
  if (!seen) {
    into.set(rule, { rule, by: [...new Set(by)].sort(), reason });
    return;
  }
  seen.by = [...new Set([...seen.by, ...by])].sort();
}

export async function detectSuperseded(
  newSpec: SpecDoc,
  newRules: Rule[],
  older: Candidate[],
  llm: LlmClient,
): Promise<{ proposals: SupersedeProposal[]; partial: PartialNote[]; problems: string[] }> {
  // candidates are already the active rules (a rule whose marker dangles is active): never re-filter on the raw marker
  const groups = older.map((c) => ({ specPath: c.specPath, rules: c.rules })).filter((g) => g.rules.length > 0);
  if (groups.length === 0 || newRules.length === 0) return { proposals: [], partial: [], problems: [] };

  const full = new Map<string, SupersedeProposal>();
  const part = new Map<string, PartialNote>();
  const problems: string[] = [];
  const newIds = new Set(newRules.map((r) => r.id));
  const oldIds = new Set(groups.flatMap((g) => g.rules.map((r) => r.id)));
  const { data } = await llm.call({
    label: `supersede:${newSpec.specId}`,
    system: SUPERSEDE_SYSTEM,
    user: supersedeUser(newSpec.path, newRules, groups),
    schema: SupersedeAnswerSchema,
  });
  for (const a of data.answers) {
    if (!oldIds.has(a.oldId)) {
      problems.push(`${a.oldId}: the model named it, but it is not an active rule of an older spec; ignored`);
      continue;
    }
    const unknown = a.newIds.filter((i) => !newIds.has(i));
    if (unknown.length > 0) {
      problems.push(`${a.oldId}: the model named ${unknown.join(', ')}, which is not a rule of ${newSpec.specId}; ignored`);
      continue;
    }
    if (a.newIds.length === 0) {
      problems.push(`${a.oldId}: the model gave no replacing rule; ignored`);
      continue;
    }
    if (a.reason.trim() === '') {
      problems.push(`${a.oldId}: the model gave no reason; ignored`);
      continue;
    }
    merge(a.kind === 'full' ? full : part, a.oldId, a.newIds, a.reason);
  }
  for (const k of full.keys()) part.delete(k);
  return { proposals: [...full.values()], partial: [...part.values()], problems };
}
