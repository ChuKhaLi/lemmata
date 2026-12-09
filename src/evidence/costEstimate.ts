import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** The `costs.jsonl` label of the line a finished plain `evidence` run writes: its rule count and what it cost. */
export const EVIDENCE_RUN_LABEL = 'evidence-run';
/** The estimate averages over at most this many of the latest recorded runs. */
export const ESTIMATE_RUNS = 10;

export type CostEstimate = { perRuleUsd: number; runs: number };

/**
 * Cost per rule of the latest recorded `evidence` runs (total cost / total rules), or null when none is recorded.
 * Lines that do not parse or lack the counts are skipped: the log is append-only and written by older versions too.
 */
export async function estimateFromHistory(root: string): Promise<CostEstimate | null> {
  let text: string;
  try {
    text = await readFile(path.join(root, '.lemmata', 'costs.jsonl'), 'utf8');
  } catch {
    return null;
  }
  const runs: { rules: number; cost: number }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { label?: unknown; rules?: unknown; runCostUsd?: unknown };
      if (o.label !== EVIDENCE_RUN_LABEL) continue;
      if (typeof o.rules !== 'number' || o.rules <= 0 || typeof o.runCostUsd !== 'number' || o.runCostUsd < 0) continue;
      runs.push({ rules: o.rules, cost: o.runCostUsd });
    } catch {
      // not a JSON line
    }
  }
  const last = runs.slice(-ESTIMATE_RUNS);
  if (last.length === 0) return null;
  const rules = last.reduce((a, r) => a + r.rules, 0);
  const cost = last.reduce((a, r) => a + r.cost, 0);
  return { perRuleUsd: cost / rules, runs: last.length };
}
