import { z } from 'zod/v4';

/** LLM-facing (zod v4) shape of a seed answer: whole edited files, never a diff. */
export const SeedOutputSchema = z.object({
  status: z.enum(['ok', 'cannot']),
  reason: z.string(),
  description: z.string(),
  files: z.array(z.object({ path: z.string(), content: z.string() })),
});
export type SeedOutput = z.infer<typeof SeedOutputSchema>;

export const SEED_SYSTEM = `You bring an old bug back into today's code, so a test suite can be checked for whether it would have caught it.

You get a fix commit (its message, its source diff and its own test changes) and the current content of the source files it touched. Write the current files again with the fix undone: the behaviour the fix removed comes back, and nothing else changes.

Rules:
- Change only the files you were given, and only as much as undoing the fix needs. Keep every later change to those files (new features, renames, refactors) as it is today.
- The code must still compile: keep imports, exports and types valid. A bug that only breaks compilation proves nothing.
- Never remove or rename an export, even one the fix added: other code and tests may import it. Bring the old behaviour back through the code that uses it (for example keep a constant but stop using it).
- Never touch tests, docs, configuration or package files.
- Return each changed file whole, with its path exactly as given, in "files". Leave unchanged files out.
- "description": one plain sentence saying what behaviour comes back (for example "the cover list is no longer capped at 36").
- If the fixed behaviour can no longer be brought back in today's code (the code it lived in was rewritten or removed), answer status "cannot" with a one-sentence "reason" and no files. Otherwise status "ok" and reason "".`;

export type SeedPromptContext = {
  subject: string;
  message: string;
  sourceDiff: string;
  testDiff: string;
  files: { path: string; content: string }[];
  /** Source files the fix touched that no longer exist at HEAD: the part of the fix that lived there cannot come back. */
  gone: string[];
};

export function seedUser(ctx: SeedPromptContext): string {
  return `Fix commit: ${ctx.subject}

Commit message:
${ctx.message.trim() || '(none)'}

Source diff of the fix (what to undo):
${ctx.sourceDiff.trimEnd()}

The fix's own test changes (context only; never edit tests):
${ctx.testDiff.trimEnd() || '(none)'}

${
    ctx.gone.length > 0
      ? `Files in the diff that no longer exist at HEAD (never recreate them; undo only the part of the fix in the files below):\n${ctx.gone.map((p) => `- ${p}`).join('\n')}\n\n`
      : ''
  }Current content of the files you may change:
${ctx.files.map((f) => `--- ${f.path}\n${f.content.trimEnd()}`).join('\n\n')}`;
}

export function seedRepairUser(ctx: SeedPromptContext, previous: { path: string; content: string }[], problems: string[]): string {
  return `${seedUser(ctx)}

Your previous answer failed these checks:
${problems.map((p) => `- ${p}`).join('\n')}

Your previous files:
${previous.map((f) => `--- ${f.path}\n${f.content.trimEnd()}`).join('\n\n') || '(none)'}

Answer again with corrected whole files, or status "cannot".`;
}
