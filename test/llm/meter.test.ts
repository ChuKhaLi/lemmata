import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CostMeter } from '../../src/llm/meter.js';
import { costOf, priceFor } from '../../src/llm/pricing.js';
import { CostCeilingError, type LlmUsage } from '../../src/llm/types.js';
import type { Config } from '../../src/config.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { z } from 'zod/v4';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-meter-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const usage = (costUsd: number): LlmUsage => ({
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  costUsd,
});

describe('CostMeter', () => {
  it('guard throws once spent reaches ceiling', async () => {
    const m = new CostMeter(root, 0.05);
    await m.record('a', usage(0.03));
    m.guard('b');
    await m.record('b', usage(0.03));
    let err: unknown;
    try {
      m.guard('c');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CostCeilingError);
    expect((err as CostCeilingError).spentUsd).toBeCloseTo(0.06, 10);
    expect((err as CostCeilingError).ceilingUsd).toBe(0.05);
  });

  it('record appends one JSON line per call', async () => {
    const m = new CostMeter(root, 5);
    await m.record('a', usage(0.01));
    await m.record('b', usage(0.02), { priceEstimated: true });
    const lines = (await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const rows = lines.map((l) => JSON.parse(l));
    expect(rows.map((r) => r.label)).toEqual(['a', 'b']);
    expect(rows[0].ts).toBeTypeOf('string');
    expect(rows[1].priceEstimated).toBe(true);
    expect(m.spentUsd).toBeCloseTo(0.03, 10);
  });
});

describe('pricing', () => {
  const cfg = { model: 'claude-opus-5-5', prices: {} } as unknown as Config;

  it('costOf for 1M input + 1M output on opus-5-5 = 24', () => {
    const u = { model: 'claude-opus-5-5', inputTokens: 1e6, outputTokens: 1e6, cacheWriteTokens: 0, cacheReadTokens: 0 };
    expect(costOf(u, priceFor('claude-opus-5-5', cfg))).toBe(24);
  });

  it('cache tokens use cache prices', () => {
    const u = { model: 'x', inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1e6, cacheReadTokens: 1e6 };
    expect(costOf(u, priceFor('claude-opus-5-5', cfg))).toBeCloseTo(5.2, 10);
  });

  it('unknown model without config price throws naming the model', () => {
    expect(() => priceFor('claude-zzz', cfg)).toThrow(/no price for model claude-zzz; set prices\.claude-zzz in \.lemmata\/config\.yaml/);
  });

  it('config prices are merged over built-ins', () => {
    const c = { prices: { 'claude-zzz': { input: 1, output: 2 }, 'claude-opus-5-5': { input: 9, output: 9 } } } as unknown as Config;
    expect(priceFor('claude-zzz', c)).toEqual({ input: 1, output: 2 });
    expect(priceFor('claude-opus-5-5', c).input).toBe(9);
  });
});

describe('CostMeter runId', () => {
  it('every costs.jsonl line carries the meter runId; two meters differ', async () => {
    const a = new CostMeter(root, 5);
    const b = new CostMeter(root, 5);
    await a.record('x', usage(0.01));
    await a.record('y', usage(0.01));
    await b.record('z', usage(0.01));
    const rows = (await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { runId: string });
    expect(typeof rows[0]!.runId).toBe('string');
    expect(rows[0]!.runId.length).toBeGreaterThan(0);
    expect(rows[1]!.runId).toBe(rows[0]!.runId);
    expect(rows[2]!.runId).not.toBe(rows[0]!.runId);
    expect(a.runId).toBe(rows[0]!.runId);
  });
});

describe('fakeLlm', () => {
  const schema = z.object({ n: z.number() });

  it('returns validated script, records calls, charges the meter', async () => {
    const meter = new CostMeter(root, 5);
    const llm = fakeLlm({ a: { n: 1 } }, { meter, costUsd: 0.5 });
    const r = await llm.call({ label: 'a', system: 's', user: 'u', schema });
    expect(r.data).toEqual({ n: 1 });
    expect(llm.calls).toHaveLength(1);
    expect(meter.spentUsd).toBe(0.5);
  });

  it('schema mismatch throws LlmError; Error values are thrown', async () => {
    const llm = fakeLlm({ a: { n: 'x' }, b: new Error('boom') });
    await expect(llm.call({ label: 'a', system: '', user: '', schema })).rejects.toMatchObject({ name: 'LlmError' });
    await expect(llm.call({ label: 'b', system: '', user: '', schema })).rejects.toThrow('boom');
  });
});
