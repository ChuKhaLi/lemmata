import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateFromHistory } from '../../src/evidence/costEstimate.js';
import { removeDir } from '../helpers/removeDir.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-est-'));
  mkdirSync(join(root, '.lemmata'));
});
afterEach(() => removeDir(root));

const write = (lines: string[]) => writeFileSync(join(root, '.lemmata/costs.jsonl'), lines.join('\n') + '\n');
const run = (rules: number, runCostUsd: number) => JSON.stringify({ label: 'evidence-run', rules, runCostUsd });

describe('estimateFromHistory', () => {
  it('no log, or no run line: null', async () => {
    expect(await estimateFromHistory(root)).toBeNull();
    write([JSON.stringify({ label: 'evidence:x', costUsd: 3 })]);
    expect(await estimateFromHistory(root)).toBeNull();
  });

  it('skips call lines, broken lines and run lines without counts', async () => {
    write([
      JSON.stringify({ label: 'evidence:x', costUsd: 100 }),
      '{ not json',
      JSON.stringify({ label: 'evidence-run', rules: 0, runCostUsd: 50 }),
      JSON.stringify({ label: 'evidence-run', runCostUsd: 50 }),
      run(4, 2),
    ]);
    expect(await estimateFromHistory(root)).toEqual({ perRuleUsd: 0.5, runs: 1 });
  });

  it('averages total cost over total rules of the last 10 runs only', async () => {
    write([run(1, 1000), ...Array.from({ length: 10 }, () => run(2, 1))]);
    expect(await estimateFromHistory(root)).toEqual({ perRuleUsd: 0.5, runs: 10 });
  });
});
