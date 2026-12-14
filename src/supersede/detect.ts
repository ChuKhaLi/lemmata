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
    into.set(rule, { rule, by: [...by], reason });
    return;
  }
  for (const b of by) if (!seen.by.includes(b)) seen.by.push(b);
  seen.by.sort();
}

export async function detectSuperseded(
  newSpec: SpecDoc,
  newRules: Rule[],
  older: Candidate[],
  llm: LlmClient,
): Promise<{ proposals: SupersedeProposal[]; partial: PartialNote[]; problems: string[] }> {
  const full = new Map<string, SupersedeProposal>();
  const part = new Map<string, PartialNote>();
  const problems: string[] = [];
  const newIds = new Set(newRules.map((r) => r.id));

  for (const cand of older) {
    const rules = cand.rules.filter((r) => r.supersededBy === undefined);
    if (rules.length === 0 || newRules.length === 0) continue;
    const oldIds = new Set(rules.map((r) => r.id));
    const { data } = await llm.call({
      label: `supersede:${cand.specId}`,
      system: SUPERSEDE_SYSTEM,
      user: supersedeUser(newSpec.path, newRules, cand.specPath, rules),
      schema: SupersedeAnswerSchema,
    });
    for (const a of data.answers) {
      if (!oldIds.has(a.oldId)) {
        problems.push(`${cand.specId}: the model named ${a.oldId}, which is not an active rule of that spec; ignored`);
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
      merge(a.kind === 'full' ? full : part, a.oldId, a.newIds, a.reason);
    }
  }
  return { proposals: [...full.values()], partial: [...part.values()], problems };
}
