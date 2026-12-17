import { z } from 'zod';

const ResultSchema = z
  .object({
    case: z.string().min(1),
    outcome: z.string().min(1).optional(),
    value: z.unknown().optional(),
    error: z.string().min(1).optional(),
  })
  .strict();

export const ResultFileSchema = z
  .object({
    protocol: z.literal(1),
    site: z.string().min(1),
    casesHash: z.string().min(1),
    commit: z.string().min(1).optional(),
    ranAt: z.string().datetime({ offset: true }),
    results: z.array(ResultSchema),
  })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.results.forEach((r, i) => {
      if (r.outcome === undefined && r.error === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['results', i], message: `case "${r.case}" needs an outcome or an error` });
      }
      if ('value' in r && r.outcome !== 'value') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['results', i, 'value'], message: `case "${r.case}" gives a value but its outcome is not "value"` });
      }
      if (seen.has(r.case)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['results', i, 'case'], message: `duplicate case id "${r.case}"` });
      seen.add(r.case);
    });
  });

export type ResultFile = z.infer<typeof ResultFileSchema>;

export function parseResultFile(text: string, file: string): ResultFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid result file ${file}: ${(e as Error).message}`);
  }
  const result = ResultFileSchema.safeParse(raw);
  if (!result.success) {
    const msg = result.error.issues
      .map((i) => (i.code === 'unrecognized_keys' ? `unknown key(s) ${i.keys.join(', ')}` : `${i.path.join('.')}: ${i.message}`))
      .join('; ');
    throw new Error(`Invalid result file ${file}: ${msg}`);
  }
  return result.data;
}

/** Exact key first, then the longest `prefix*` key; anything unmatched passes through unchanged. */
export function normaliseOutcome(outcome: string, map: Record<string, string> | undefined): string {
  if (!map) return outcome;
  if (Object.prototype.hasOwnProperty.call(map, outcome)) return map[outcome]!;
  let best: string | undefined;
  for (const key of Object.keys(map)) {
    if (!key.endsWith('*')) continue;
    const prefix = key.slice(0, -1);
    if (prefix.length > 0 && outcome.startsWith(prefix) && (best === undefined || prefix.length > best.length - 1)) best = key;
  }
  return best === undefined ? outcome : map[best]!;
}
