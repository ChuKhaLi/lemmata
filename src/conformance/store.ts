import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CaseFileSchema, type CaseFile } from './schema.js';

export const casesPath = (root: string, ruleId: string): string => join(root, '.lemmata', 'conformance', `${ruleId}.cases.json`);
export const caseDraftPath = (root: string, ruleId: string): string => join(root, '.lemmata', 'drafts', `${ruleId}.cases.json`);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isRecord(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sortKeys(v[k])]),
  );
}

/** JSON with every object's keys sorted, so equal content gives equal text whatever order a writer used. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeys(v) ?? null);
}

/** What a harness result names to say which case set it ran: sha256 hex of the canonical JSON. */
export function casesHash(file: CaseFile): string {
  return createHash('sha256').update(canonicalJson(file)).digest('hex');
}

/** The rule's case set, locked or drafted; null when there is none. */
export async function loadCases(root: string, ruleId: string, where: 'locked' | 'draft'): Promise<CaseFile | null> {
  const file = where === 'locked' ? casesPath(root, ruleId) : caseDraftPath(root, ruleId);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid case file ${file}: ${(e as Error).message}`);
  }
  const result = CaseFileSchema.safeParse(raw);
  if (!result.success) {
    const msg = result.error.issues
      .map((i) => (i.code === 'unrecognized_keys' ? `unknown key(s) ${i.keys.join(', ')}` : `${i.path.join('.')}: ${i.message}`))
      .join('; ');
    throw new Error(`Invalid case file ${file}: ${msg}`);
  }
  if (result.data.rule !== ruleId) throw new Error(`Invalid case file ${file}: it is for rule ${result.data.rule}, not ${ruleId}`);
  return result.data;
}
