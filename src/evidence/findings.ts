/**
 * Fingerprints for reached-module findings. A finding is identified by (file, code, hash of the normalized source of
 * the whole flagged construct: every line from its start to its end), not by line number, so moving it keeps it
 * approved while changing a token on any of its lines makes it fresh. A one-line construct hashes its line, as before.
 */
import { createHash } from 'node:crypto';
import type { Cheat, CheatCode } from './cheats.js';

export type ApprovedFinding = { file: string; code: CheatCode; hash: string; count: number; text: string };

/** The codes scanReachedModule raises, which a baseline may approve. */
export const APPROVABLE: ReadonlySet<CheatCode> = new Set<CheatCode>([
  'helper-registers-test',
  'helper-imports-test-runtime',
  'source-map-comment',
  'test-aware-code',
]);

/** Whitespace collapsed to single spaces, trimmed. */
export function normalizeFindingText(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
/** Only reached-module findings that carry their source line can be fingerprinted. */
const fingerprintable = (c: Cheat): boolean => APPROVABLE.has(c.code) && !!c.text;
/** Display text: the first line (with ` …` for a multi-line construct). */
const textOf = (c: Cheat): string => normalizeFindingText(c.text ?? '');
/** What the fingerprint covers: the whole construct's text when it spans lines, else its line. */
const fingerprintOf = (c: Cheat): string => hashOf(normalizeFindingText(c.span ?? c.text ?? ''));
const keyOf = (file: string, code: string, hash: string): string => `${file}\0${code}\0${hash}`;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function toBaseline(findings: Cheat[]): ApprovedFinding[] {
  const groups = new Map<string, ApprovedFinding>();
  for (const c of findings) {
    if (!fingerprintable(c)) continue;
    const text = textOf(c);
    const hash = fingerprintOf(c);
    const key = keyOf(c.file, c.code, hash);
    const g = groups.get(key);
    if (g) g.count++;
    else groups.set(key, { file: c.file, code: c.code, hash, count: 1, text });
  }
  return [...groups.values()].sort((a, b) => cmp(a.file, b.file) || cmp(a.code, b.code) || cmp(a.hash, b.hash));
}

export function matchFindings(current: Cheat[], approved: readonly ApprovedFinding[]): { approved: Cheat[]; fresh: Cheat[] } {
  const budget = new Map<string, number>();
  for (const a of approved) {
    const key = keyOf(a.file, a.code, a.hash);
    budget.set(key, (budget.get(key) ?? 0) + a.count);
  }
  const out = { approved: [] as Cheat[], fresh: [] as Cheat[] };
  for (const c of [...current].sort((a, b) => a.line - b.line)) {
    if (!fingerprintable(c)) {
      out.fresh.push(c);
      continue;
    }
    const key = keyOf(c.file, c.code, fingerprintOf(c));
    const left = budget.get(key) ?? 0;
    if (left > 0) {
      budget.set(key, left - 1);
      out.approved.push(c);
    } else out.fresh.push(c);
  }
  return out;
}
