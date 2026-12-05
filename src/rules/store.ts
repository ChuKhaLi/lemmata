import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { RuleSetSchema, type RuleSet } from './schema.js';

const rulesDir = (root: string) => join(root, '.lemmata', 'rules');
export const draftsDir = (root: string) => join(root, '.lemmata', 'drafts');

export const loadRuleSets = (root: string): Promise<RuleSet[]> => loadFrom(rulesDir(root));
/** Draft rule sets (`.lemmata/drafts`); same validation as locked rules, `pinned` may still hold TODO. */
export const loadDraftSets = (root: string): Promise<RuleSet[]> => loadFrom(draftsDir(root));

async function loadFrom(dir: string): Promise<RuleSet[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const sets: RuleSet[] = [];
  const fileBySpecId = new Map<string, string>();
  for (const name of names.filter((n) => n.endsWith('.rules.yaml')).sort()) {
    const text = await readFile(join(dir, name), 'utf8');
    const file = join(dir, name);
    let raw: unknown;
    try {
      raw = parse(text);
    } catch (e) {
      throw new Error(`Invalid rules file ${file}: ${(e as Error).message}`);
    }
    const result = RuleSetSchema.safeParse(raw);
    if (!result.success) {
      const msg = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Invalid rules file ${file}: ${msg}`);
    }
    const prev = fileBySpecId.get(result.data.specId);
    if (prev) {
      throw new Error(`Duplicate specId "${result.data.specId}" in rules files ${prev} and ${file}`);
    }
    fileBySpecId.set(result.data.specId, file);
    sets.push(result.data);
  }
  return sets;
}

export async function saveRuleSet(root: string, set: RuleSet): Promise<string> {
  const dir = rulesDir(root);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${set.specId}.rules.yaml`);
  await writeFile(path, stringify(set), 'utf8');
  return path;
}
