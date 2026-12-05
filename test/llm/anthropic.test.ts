import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthenticationError } from '@anthropic-ai/sdk';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod/v4';
import { createAnthropicClient } from '../../src/llm/anthropic.js';
import { CostMeter } from '../../src/llm/meter.js';
import { CostCeilingError, LlmError } from '../../src/llm/types.js';
import type { Config } from '../../src/config.js';

const config = { model: 'claude-opus-5-5', effort: 'high', prices: {} } as unknown as Config;
const schema = z.object({ ok: z.boolean(), n: z.number() });
const call = { label: 'L', system: 'sys', user: 'usr', schema };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-anth-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function costLines() {
  return (await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8')).trim().split(String.fromCharCode(10));
}

function message(over: Record<string, unknown> = {}) {
  return {
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify({ ok: true, n: 3 }) }],
    usage: { input_tokens: 1_000_000, output_tokens: 500_000, cache_creation_input_tokens: null, cache_read_input_tokens: null },
    ...over,
  };
}

function stub(msg: unknown | (() => Promise<unknown>)) {
  const stream = vi.fn((_params: Record<string, any>) => ({
    finalMessage: typeof msg === 'function' ? (msg as () => Promise<unknown>) : async () => msg,
  }));
  return { sdk: { beta: { messages: { stream } } } as unknown as Anthropic, stream };
}

describe('createAnthropicClient', () => {
  it('sends model, effort, fallbacks default, beta header, output_config.format', async () => {
    const { sdk, stream } = stub(message());
    const llm = createAnthropicClient(config, new CostMeter(root, 5), sdk);
    await llm.call(call);
    const p = stream.mock.calls[0]![0];
    expect(p.model).toBe('claude-opus-5-5');
    expect(p.max_tokens).toBe(64000);
    expect(p.output_config.effort).toBe('high');
    expect(p.output_config.format.type).toBe('json_schema');
    expect(p.fallbacks).toBe('default');
    expect(p.betas).toContain('server-side-fallback-2026-07-01');
    expect(p.system).toBe('sys');
    expect(p.messages).toEqual([{ role: 'user', content: 'usr' }]);
    expect(p.thinking?.type).not.toBe('disabled');
    expect(p).not.toHaveProperty('temperature');
    expect(p).not.toHaveProperty('tool_choice');
  });

  it('parses and validates JSON text block, computes cost, logs it', async () => {
    const { sdk } = stub(message());
    const meter = new CostMeter(root, 5);
    const r = await createAnthropicClient(config, meter, sdk).call(call);
    expect(r.data).toEqual({ ok: true, n: 3 });
    expect(r.usage.costUsd).toBeCloseTo(4 + 10, 10);
    expect(meter.spentUsd).toBeCloseTo(14, 10);
    const row = JSON.parse((await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8')).trim());
    expect(row).toMatchObject({ label: 'L', model: 'claude-opus-5-5', inputTokens: 1_000_000 });
    expect(row.priceEstimated).toBeUndefined();
  });

  it('joins multiple text blocks and ignores non-text blocks', async () => {
    const { sdk } = stub(
      message({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '{"ok":tr' }, { type: 'text', text: 'ue,"n":1}' }] }),
    );
    const r = await createAnthropicClient(config, new CostMeter(root, 5), sdk).call(call);
    expect(r.data).toEqual({ ok: true, n: 1 });
  });

  it('fallback model without a price is costed at the configured model price and flagged', async () => {
    const { sdk } = stub(message({ model: 'claude-other' }));
    const meter = new CostMeter(root, 50);
    const r = await createAnthropicClient(config, meter, sdk).call(call);
    expect(r.usage.model).toBe('claude-other');
    expect(r.usage.costUsd).toBeCloseTo(14, 10);
    const row = JSON.parse((await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8')).trim());
    expect(row.priceEstimated).toBe(true);
  });

  it('prices by the answering model when config has its price', async () => {
    const cfg = { ...config, prices: { 'claude-other': { input: 1, output: 1 } } } as Config;
    const { sdk } = stub(message({ model: 'claude-other' }));
    const r = await createAnthropicClient(cfg, new CostMeter(root, 50), sdk).call(call);
    expect(r.usage.costUsd).toBeCloseTo(1.5, 10);
  });

  it.each([['refusal'], ['max_tokens']])('stop_reason %s → LlmError naming the label', async (reason) => {
    const { sdk } = stub(message({ stop_reason: reason }));
    const p = createAnthropicClient(config, new CostMeter(root, 5), sdk).call(call);
    await expect(p).rejects.toBeInstanceOf(LlmError);
    await expect(p).rejects.toThrow(new RegExp(`L.*${reason}`));
  });

  it('JSON not matching schema → LlmError', async () => {
    const { sdk } = stub(message({ content: [{ type: 'text', text: '{"ok":"yes"}' }] }));
    await expect(createAnthropicClient(config, new CostMeter(root, 5), sdk).call(call)).rejects.toBeInstanceOf(LlmError);
  });

  it('non-JSON text → LlmError', async () => {
    const { sdk } = stub(message({ content: [{ type: 'text', text: 'sorry' }] }));
    await expect(createAnthropicClient(config, new CostMeter(root, 5), sdk).call(call)).rejects.toThrow(/not valid JSON/);
  });

  it('unpriced config.model throws at creation naming the model; stub never called', () => {
    const { sdk, stream } = stub(message());
    const cfg = { ...config, model: 'foo' } as Config;
    expect(() => createAnthropicClient(cfg, new CostMeter(root, 5), sdk)).toThrow(/no price for model foo; set prices\.foo/);
    expect(stream).not.toHaveBeenCalled();
  });

  it.each(['refusal', 'max_tokens'])('usage is recorded even when stop_reason is %s', async (reason) => {
    const { sdk } = stub(message({ stop_reason: reason }));
    const meter = new CostMeter(root, 50);
    await expect(createAnthropicClient(config, meter, sdk).call(call)).rejects.toBeInstanceOf(LlmError);
    expect(meter.spentUsd).toBeCloseTo(14, 10);
    expect(await costLines()).toHaveLength(1);
  });

  it.each([
    ['not JSON', 'nope'],
    ['schema mismatch', '{"ok":"yes"}'],
  ])('usage is recorded when the response is %s', async (_n, text) => {
    const { sdk } = stub(message({ content: [{ type: 'text', text }] }));
    const meter = new CostMeter(root, 50);
    await expect(createAnthropicClient(config, meter, sdk).call(call)).rejects.toBeInstanceOf(LlmError);
    expect(meter.spentUsd).toBeCloseTo(14, 10);
    expect(await costLines()).toHaveLength(1);
  });

  it('guard is called before the request', async () => {
    const { sdk, stream } = stub(message());
    const meter = new CostMeter(root, 1);
    await meter.record('x', { model: 'm', inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 1 });
    await expect(createAnthropicClient(config, meter, sdk).call(call)).rejects.toBeInstanceOf(CostCeilingError);
    expect(stream).not.toHaveBeenCalled();
  });

  it('SDK errors become LlmError with the class name; auth error explains credentials', async () => {
    const auth = new AuthenticationError(401, undefined, 'invalid x-api-key', new Headers());
    const a = stub(async () => {
      throw auth;
    });
    const p = createAnthropicClient(config, new CostMeter(root, 5), a.sdk).call(call);
    await expect(p).rejects.toBeInstanceOf(LlmError);
    await expect(p).rejects.toThrow(/AuthenticationError.*ANTHROPIC_API_KEY.*ant auth login/);

    const b = stub(async () => {
      throw new TypeError('socket hang up');
    });
    await expect(createAnthropicClient(config, new CostMeter(root, 5), b.sdk).call(call)).rejects.toThrow(/L: TypeError: socket hang up/);
  });
});
