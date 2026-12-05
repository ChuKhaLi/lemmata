import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';

/** One reviewed "bring the bug back" patch, kept in the target repo under .lemmata/seeds/. */
export const SeedEntrySchema = z
  .object({
    id: z.string().regex(/^[0-9a-f]{8}$/, 'id must be the 8-char commit SHA'),
    commit: z.string().regex(/^[0-9a-f]{40}$/, 'commit must be a full SHA'),
    subject: z.string(),
    files: z.array(z.string().min(1)).min(1),
    description: z.string(),
    origin: z.enum(['reverse', 'ai']),
    status: z.enum(['draft', 'approved', 'rejected']),
    typecheck: z.enum(['passed', 'skipped']),
    createdAt: z.string(),
  })
  .strict();
export type SeedEntry = z.infer<typeof SeedEntrySchema>;

const ManifestSchema = z.object({ seeds: z.array(SeedEntrySchema) }).strict();

export const seedsDir = (root: string): string => path.join(root, '.lemmata', 'seeds');
export const patchFile = (root: string, id: string): string => path.join(seedsDir(root), `${id}.patch`);
const manifestPath = (root: string, file?: string): string =>
  file === undefined ? path.join(seedsDir(root), 'seeds.yaml') : path.resolve(root, file);

/** The manifest's entries; [] when the file does not exist. Throws naming the file for any problem. */
export async function loadManifest(root: string, file?: string): Promise<SeedEntry[]> {
  const p = manifestPath(root, file);
  let text: string;
  try {
    text = await readFile(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new Error(`invalid seed manifest ${p}: ${(e as Error).message}`);
  }
  const parsed = ManifestSchema.safeParse(raw ?? { seeds: [] });
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ');
    throw new Error(`invalid seed manifest ${p}: ${why}`);
  }
  const seen = new Set<string>();
  for (const e of parsed.data.seeds) {
    if (seen.has(e.id)) throw new Error(`invalid seed manifest ${p}: duplicate seed id ${e.id}`);
    seen.add(e.id);
  }
  return parsed.data.seeds;
}

export async function saveManifest(root: string, entries: SeedEntry[], file?: string): Promise<void> {
  const p = manifestPath(root, file);
  await mkdir(path.dirname(p), { recursive: true });
  const seeds = [...entries].sort((a, b) => a.id.localeCompare(b.id)).map((e) => SeedEntrySchema.parse(e));
  await writeFile(p, stringify({ seeds }), 'utf8');
}
