import { z } from 'zod/v4';
import type { Config } from '../config.js';
import { createClaudeClient } from '../llm/claude.js';
import { createGeminiClient } from '../llm/gemini.js';
import type { CostMeter } from '../llm/meter.js';
import { CostCeilingError, LlmError, type LlmClient } from '../llm/types.js';
import type { RuleSet } from '../rules/schema.js';
import { locateQuote } from '../specs/quote.js';
import { numbered } from '../specs/superpowers.js';
import type { SpecDoc } from '../specs/types.js';

export type ReviewFinding = {
  ruleId: string | null;
  problem: 'vacuous' | 'too-weak' | 'misread' | 'missing' | 'wrong-criticality';
  detail: string;
  /** spec line verified by locating `quote`; null when unverified or not given */
  line: number | null;
  /** the reviewer's own, unverified line number */
  citedLine: number | null;
  reviewer: string;
};
export type ReviewResult = { findings: ReviewFinding[]; skipped: string[] };

const PROBLEMS = ['vacuous', 'too-weak', 'misread', 'missing', 'wrong-criticality'] as const;

const ReviewSchema = z.object({
  findings: z.array(
    z.object({
      ruleId: z.string().nullable(),
      problem: z.enum(PROBLEMS),
      detail: z.string(),
      line: z.number().int().nullable(),
      quote: z.string(),
    }),
  ),
});

const REVIEW_SYSTEM = `You independently review rules that were extracted from a software design spec. You see only the spec and the rules.

Report a finding only when you are sure of a problem. Problems:
- "vacuous": the rule is always true or cannot be violated by any code, so checking it proves nothing.
- "too-weak": the rule is looser than the spec line it cites (drops a number, a condition or a "never").
- "misread": the rule says something different from the spec line it cites.
- "missing": the spec states a checkable requirement that no rule covers. Set "ruleId" to null and "line" to the spec line.
- "wrong-criticality": the rule spends money, touches security, or can lose data, but its criticality says otherwise (or the reverse).

"ruleId" is an id from the rule list (null only for "missing"). "line" is the spec line number the problem concerns, or null. "quote" is copied verbatim from that spec line (a contiguous fragment of it), or "" when "line" is null. "detail" is one or two sentences. Return an empty findings list when the rules are sound.`;

function reviewUser(spec: SpecDoc, set: RuleSet): string {
  const rules = set.rules
    .map((r) => `${r.id} [${r.kind}, ${r.criticality}] (line ${r.source.line}): ${r.statement}`)
    .join('\n');
  return `Rules:\n${rules || '(none)'}\n\nSpec (each line prefixed with its number):\n${numbered(spec.lines)}`;
}

export async function reviewRules(spec: SpecDoc, set: RuleSet, reviewers: LlmClient[]): Promise<ReviewResult> {
  const known = new Set(set.rules.map((r) => r.id));
  const findings: ReviewFinding[] = [];
  const skipped: string[] = [];
  for (const llm of reviewers) {
    const name = `${llm.vendor}:${llm.model}`;
    try {
      const { data } = await llm.call({
        label: `review:${spec.specId}:${llm.vendor}`,
        system: REVIEW_SYSTEM,
        user: reviewUser(spec, set),
        schema: ReviewSchema,
      });
      for (const f of data.findings) {
        if (f.ruleId === null ? f.problem !== 'missing' : !known.has(f.ruleId)) continue;
        const { quote, line: cited, ...rest } = f;
        const line = cited === null ? null : locateQuote(spec.lines, cited, quote);
        findings.push({ ...rest, line, citedLine: cited, reviewer: name });
      }
    } catch (e) {
      if (e instanceof CostCeilingError || !(e instanceof LlmError)) throw e;
      skipped.push(`review by ${name} skipped: ${e.message}`);
    }
  }
  return { findings, skipped };
}

export function defaultReviewers(config: Config, meter: CostMeter): { reviewers: LlmClient[]; skipped: string[] } {
  const reviewers: LlmClient[] = [createClaudeClient(config, meter)];
  const gemini = createGeminiClient(config, meter);
  if (gemini) return { reviewers: [...reviewers, gemini], skipped: [] };
  return { reviewers, skipped: ['cross-vendor review skipped: GEMINI_API_KEY not set'] };
}
