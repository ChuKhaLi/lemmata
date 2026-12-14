import { z } from 'zod';

export const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
export const RULE_KINDS = [
  'behavior',
  'data',
  'limit',
  'flow',
  'structure',
  'external-contract',
  'global',
] as const;
/** Kinds that stand for assumptions outside the repository: `evidence` never writes a test for them. */
export const NO_EVIDENCE_KINDS: ReadonlySet<RuleKind> = new Set<RuleKind>(['external-contract', 'global']);
export const CRITICALITIES = ['money', 'security', 'data-loss', 'normal'] as const;

export type Level = (typeof LEVELS)[number];
export type RuleKind = (typeof RULE_KINDS)[number];
export type Criticality = (typeof CRITICALITIES)[number];

export function defaultTargetLevel(c: Criticality): Level {
  return c === 'normal' ? 'L2' : 'L3';
}

/** The one definition of a valid rule id; reused by evidence rule-id extraction. */
export const RULE_ID_PATTERN = /^R-[a-z0-9-]+-\d{3}$/;

export const SPEC_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

const RuleBase = z.object({
  id: z.string().regex(RULE_ID_PATTERN, 'id must match ^R-[a-z0-9-]+-\d{3}$'),
  statement: z.string().min(1),
  source: z.object({ file: z.string(), line: z.number().int() }),
  kind: z.enum(RULE_KINDS),
  criticality: z.enum(CRITICALITIES),
  pinned: z.record(z.union([z.string(), z.number()])),
  target_level: z
    .enum(LEVELS)
    .refine((l) => l !== 'L0' && l !== 'L1', {
      message: 'target_level must be L2 or higher (an AI verdict, L1, can never make a rule green)',
    })
    .optional(),
  witness: z.string().nullable(),
  suite: z.string().min(1).optional(),
  supersededBy: z
    .object({ rules: z.array(z.string().regex(RULE_ID_PATTERN)).min(1), reason: z.string().min(1) })
    .optional(),
});

/** `suite: main` and an absent suite are the same rule: the key is kept only for another suite. */
const RuleSchema = RuleBase.transform(({ suite, ...r }) => ({
  ...r,
  ...(suite !== undefined && suite !== 'main' ? { suite } : {}),
  target_level: r.target_level ?? defaultTargetLevel(r.criticality),
}));

export const RuleSetSchema = z
  .object({
    spec: z.string(),
    // Used as a file name (.lemmata/reports/<specId>.md): no separators, no traversal.
    specId: z
      .string()
      .regex(SPEC_ID_PATTERN, 'specId must match ^[a-z0-9][a-z0-9._-]*$')
      .refine((s) => !s.includes('..'), { message: 'specId must not contain ".."' }),
    rules: z.array(RuleSchema),
    /** Highest rule number ever assigned for this spec; retired ids are never reused. */
    idHighWater: z.number().int().min(0).optional(),
  })
  .superRefine((set, ctx) => {
    const seen = new Set<string>();
    set.rules.forEach((rule, i) => {
      if (seen.has(rule.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rules', i, 'id'],
          message: `duplicate rule id ${rule.id}`,
        });
      }
      seen.add(rule.id);
    });
  });

/** A newer rule (or rules) took over this one: the rule stays in the lock but is no longer graded. */
export type SupersededBy = { rules: string[]; reason: string };

export type Rule = {
  id: string;
  statement: string;
  source: { file: string; line: number };
  kind: RuleKind;
  criticality: Criticality;
  pinned: Record<string, string | number>;
  target_level: Level;
  witness: string | null;
  /** Evidence suite; absent means `main`. */
  suite?: string;
  supersededBy?: SupersededBy;
};

export type RuleSet = { spec: string; specId: string; rules: Rule[]; idHighWater?: number };

/** A pinned value that still needs a human: `TODO` (any case/padding) or blank. */
export function isUnpinned(v: string | number): boolean {
  const s = String(v).trim();
  return s === '' || s.toUpperCase() === 'TODO';
}
