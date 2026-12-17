import { z } from 'zod';

const ResultSchema = z
  .object({
    case: z.string().min(1),
    outcome: z.string().min(1).optional(),
    value: z.unknown().optional(),
    error: z.string().min(1).optional(),
  })
  .strict();

const ISO_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:([Zz])|([+-]\d{2})(?::?(\d{2}))?)?$/;

function ranAtToMs(s: string): number | undefined {
  const m = ISO_DATE_TIME.exec(s);
  if (!m) return undefined;
  const offset = m[3] ? 'Z' : m[4] ? `${m[4]}:${m[5] ?? '00'}` : 'Z';
  const ms = Date.parse(`${m[1]}T${m[2]}${offset}`);
  return Number.isNaN(ms) ? undefined : ms;
}

export const ResultFileSchema = z
  .object({
    protocol: z.literal(1),
    site: z.string().min(1),
    casesHash: z.string().min(1),
    commit: z.string().min(1).optional(),
    // Harnesses in Dart and Python write no UTC offset; such a time is read as UTC.
    ranAt: z.string().refine((s) => ranAtToMs(s) !== undefined, 'ranAt must be an ISO date-time'),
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

/** When the harness ran, in epoch milliseconds (an offset-less ranAt counts as UTC). */
export function ranAtMs(file: ResultFile): number {
  return ranAtToMs(file.ranAt)!;
}

export function parseResultFile(text: string, file: string): ResultFile {
  let raw: unknown;
  try {
    // C# and PowerShell write a BOM, which JSON.parse rejects.
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    throw new Error(`Invalid result file ${file}: ${(e as Error).message}`);
  }
  const result = ResultFileSchema.safeParse(raw);
  if (!result.success) {
    const msg = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.code === 'unrecognized_keys' ? `unknown key(s) ${i.keys.join(', ')}` : i.message}`)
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
