import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod/v4';
import { draftsDir } from '../rules/store.js';
import type { SupersedeProposal } from './detect.js';

const SUFFIX = '.supersedes.yaml';

export const SupersedesFileSchema = z.object({
  specId: z.string().min(1),
  entries: z.array(z.object({ rule: z.string().min(1), by: z.array(z.string().min(1)).min(1), reason: z.string().trim().min(1) })),
});

export const supersedesDraftPath = (root: string, specId: string): string => join(draftsDir(root), `${specId}${SUFFIX}`);
/** Review file of `lock --check-superseded`, apart from `<specId>.review.md` so a pending rule draft's review stays. */
export const supersedesReviewPath = (root: string, specId: string): string => join(draftsDir(root), `${specId}.supersedes.review.md`);

/** Writes the proposals of one spec; no entries means no file (a stale one is removed). */
export async function saveSupersedesDraft(root: string, specId: string, entries: SupersedeProposal[]): Promise<void> {
  const path = supersedesDraftPath(root, specId);
  if (entries.length === 0) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(draftsDir(root), { recursive: true });
  await writeFile(path, stringify({ specId, entries }), 'utf8');
}

export async function loadSupersedesDrafts(root: string): Promise<{ specId: string; entries: SupersedeProposal[] }[]> {
  const dir = draftsDir(root);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: { specId: string; entries: SupersedeProposal[] }[] = [];
  for (const name of names.filter((n) => n.endsWith(SUFFIX)).sort()) {
    const file = join(dir, name);
    let raw: unknown;
    try {
      raw = parse(await readFile(file, 'utf8'));
    } catch (e) {
      throw new Error(`Invalid supersedes file ${file}: ${(e as Error).message}`);
    }
    const result = SupersedesFileSchema.safeParse(raw);
    if (!result.success) {
      const msg = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Invalid supersedes file ${file}: ${msg}`);
    }
    const expected = name.slice(0, -SUFFIX.length);
    if (result.data.specId !== expected) {
      throw new Error(`Invalid supersedes file ${file}: specId "${result.data.specId}" does not match the file name "${expected}"`);
    }
    out.push(result.data);
  }
  return out.sort((a, b) => (a.specId < b.specId ? -1 : a.specId > b.specId ? 1 : 0));
}
