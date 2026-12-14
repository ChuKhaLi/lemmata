import { z } from 'zod/v4';
import type { LlmClient } from '../llm/types.js';
import {
  CRITICALITIES,
  LEVELS,
  RULE_KINDS,
  defaultTargetLevel,
  isUnpinned,
  type Level,
  type Rule,
  type RuleSet,
} from '../rules/schema.js';
import { locateQuote } from '../specs/quote.js';
import { numbered, rulePrefix } from '../specs/superpowers.js';
import type { SpecDoc } from '../specs/types.js';
import { MAIN_SUITE, type Suite } from '../suites.js';
import { EXTRACT_SYSTEM, extractUser } from './prompt.js';

const extractedRule = {
  existingId: z.string().nullable(),
  statement: z.string(),
  quote: z.string(),
  line: z.number().int(),
  kind: z.enum(RULE_KINDS),
  criticality: z.enum(CRITICALITIES),
  witness: z.string(),
  vague: z.array(z.object({ phrase: z.string(), question: z.string() })),
};

export const ExtractedSchema = z.object({ rules: z.array(z.object(extractedRule)) });
/** Offered only when there is more than one suite. */
const MultiSuiteSchema = z.object({ rules: z.array(z.object({ ...extractedRule, suite: z.string().optional() })) });

/** `citedLine` is the model's own, unverified line number. */
export type Rejected = { statement: string; citedLine: number; quote: string; reason: 'quote-not-found' };
export type Ambiguity = { ruleId: string; phrase: string; question: string };
export type Extraction = {
  set: RuleSet;
  rejected: Rejected[];
  ambiguities: Ambiguity[];
  /** model output that was repaired (e.g. an unknown suite fell back to main) */
  problems: string[];
  /** ids of existing rules absent from the new set (omitted by the model or quote rejected) */
  dropped: string[];
};

/** The higher of two levels (L0..L4 order); a raised criticality can never lower a kept level. */
function higherLevel(a: Level | undefined, b: Level): Level {
  return a !== undefined && LEVELS.indexOf(a) > LEVELS.indexOf(b) ? a : b;
}

/** Stores any key (even `__proto__`) as a normal own property. */
function setOwn(o: Rule['pinned'], key: string, value: string | number): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

function highestNumber(prefix: string, rules: Rule[]): number {
  let max = 0;
  for (const r of rules) {
    if (!r.id.startsWith(`${prefix}-`)) continue;
    const n = Number(r.id.slice(prefix.length + 1));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return max;
}

export async function extractRules(
  spec: SpecDoc,
  llm: LlmClient,
  existing: RuleSet | null,
  opts: { suites?: Suite[] } = {},
): Promise<Extraction> {
  const old = existing?.rules ?? [];
  const suites = opts.suites ?? [];
  const multi = suites.length > 1;
  const { data } = await llm.call({
    label: `extract:${spec.specId}`,
    system: EXTRACT_SYSTEM,
    user: extractUser(numbered(spec.lines), old, suites),
    schema: multi ? MultiSuiteSchema : ExtractedSchema,
  });

  const prefix = rulePrefix(spec.specId);
  const byId = new Map(old.map((r) => [r.id, r]));
  const claimed = new Set<string>();
  let next = Math.max(highestNumber(prefix, old), existing?.idHighWater ?? 0);
  const rules: Rule[] = [];
  const rejected: Rejected[] = [];
  const ambiguities: Ambiguity[] = [];
  const problems: string[] = [];

  for (const e of data.rules) {
    const line = locateQuote(spec.lines, e.line, e.quote);
    if (line === null) {
      rejected.push({ statement: e.statement, citedLine: e.line, quote: e.quote, reason: 'quote-not-found' });
      continue;
    }
    const prior = e.existingId !== null && !claimed.has(e.existingId) ? byId.get(e.existingId) : undefined;
    let id: string;
    if (prior) id = prior.id;
    else id = `${prefix}-${String(++next).padStart(3, '0')}`;
    claimed.add(id);

    const pinned: Rule['pinned'] = {};
    for (const [k, val] of Object.entries(prior?.pinned ?? {})) setOwn(pinned, k, val);
    const asked = new Set<string>();
    for (const v of e.vague) {
      if (!Object.hasOwn(pinned, v.phrase)) setOwn(pinned, v.phrase, 'TODO');
      const val = Object.getOwnPropertyDescriptor(pinned, v.phrase)?.value;
      if (isUnpinned(val) && !asked.has(v.phrase)) {
        asked.add(v.phrase);
        ambiguities.push({ ruleId: id, phrase: v.phrase, question: v.question });
      }
    }

    let named: Suite | undefined;
    if (multi) {
      const asked = (e as { suite?: string }).suite ?? prior?.suite;
      const found = asked === undefined ? undefined : suites.find((s) => s.name === asked);
      if (asked !== undefined && found === undefined) problems.push(`${id}: unknown suite "${asked}"; using ${MAIN_SUITE}`);
      if (found !== undefined && found.name !== MAIN_SUITE) named = found;
    }

    rules.push({
      id,
      statement: e.statement,
      source: { file: spec.path, line },
      kind: e.kind,
      criticality: e.criticality,
      pinned,
      target_level: higherLevel(prior?.target_level, named && !named.mutation ? 'L2' : defaultTargetLevel(e.criticality)),
      witness: e.witness.trim() || null,
      ...(named ? { suite: named.name } : {}),
      ...(prior?.supersededBy ? { supersededBy: prior.supersededBy } : {}),
    });
  }

  const kept = new Set(rules.map((r) => r.id));
  const dropped = old.map((r) => r.id).filter((i) => !kept.has(i));
  return {
    set: { spec: spec.path, specId: spec.specId, rules, idHighWater: next },
    rejected,
    ambiguities,
    problems,
    dropped,
  };
}
