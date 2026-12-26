import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CaseFileSchema, noGenerated, type CaseFile } from './schema.js';

export const casesPath = (root: string, ruleId: string): string => join(root, '.lemmata', 'conformance', `${ruleId}.cases.json`);
export const caseDraftPath = (root: string, ruleId: string): string => join(root, '.lemmata', 'drafts', `${ruleId}.cases.json`);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * JSON with every object's keys sorted by UTF-16 code unit, so equal content gives equal text whatever order a writer
 * used. Written out by hand: a rebuilt JS object would list integer-like keys ("9", "10") first, whatever the sort.
 */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  if (isRecord(v)) {
    const parts = Object.keys(v)
      .sort()
      // JSON.stringify drops a key whose value is undefined; so does the canonical form.
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** What a harness result names to say which case set it ran: sha256 hex of the canonical JSON. */
export function casesHash(file: CaseFile): string {
  return createHash('sha256').update(canonicalJson(file)).digest('hex');
}

/**
 * The case file as a `run` site's harness gets it: the inputs without the answers (`expect`, `offReference`) or the
 * generators, plus this run's fresh inputs; no generated ones for a site the case set keeps them from. hash: of the file as handed out, for a harness that computes it itself.
 */
export function handedCases(file: CaseFile, fresh: readonly { id: string; input: unknown }[] = [], site?: string): { bytes: Buffer; hash: string } {
  const examples = file.examples.map(({ expect: _e, offReference: _o, ...e }) => e);
  const none = site !== undefined && noGenerated(file, site) !== undefined;
  const probeInputs = none ? [] : [...(file.probeInputs ?? []).map(({ expect: _e, open: _open, ...p }) => p), ...fresh.map(({ id, input }) => ({ id, input }))];
  const { probes: _p, probeInputs: _i, openPoints: _o, ...rest } = file;
  const handed = { ...rest, examples, ...(probeInputs.length > 0 ? { probeInputs } : {}) };
  return { bytes: Buffer.from(JSON.stringify(handed, null, 2) + '\n', 'utf8'), hash: createHash('sha256').update(canonicalJson(handed)).digest('hex') };
}

/** The rule's case set, locked or drafted; null when there is none. */
export async function loadCases(root: string, ruleId: string, where: 'locked' | 'draft'): Promise<CaseFile | null> {
  return (await readCases(root, ruleId, where))?.file ?? null;
}

/** loadCases, plus the bytes the case set was parsed from (what a `run` site's harness is handed). */
export async function readCases(root: string, ruleId: string, where: 'locked' | 'draft'): Promise<{ file: CaseFile; bytes: Buffer } | null> {
  const file = where === 'locked' ? casesPath(root, ruleId) : caseDraftPath(root, ruleId);
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const text = bytes.toString('utf8');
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
  return { file: result.data, bytes };
}
