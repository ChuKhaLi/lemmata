import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import { z } from 'zod/v4';
import { createGeminiClient } from '../../src/llm/gemini.js';
import { CostMeter } from '../../src/llm/meter.js';
import { LlmError } from '../../src/llm/types.js';
import type { Config } from '../../src/config.js';

const config = {
  geminiModel: 'gem-x',
  prices: { 'gem-x': { input: 1, output: 10 } },
} as unknown as Config;
const schema = z.object({ ok: z.boolean() });
const call = { label: 'L', system: 'sys', user: 'usr', schema };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-gem-'));
  vi.stubEnv('GEMINI_API_KEY', 'test-key');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function stub(resp: unknown) {
  const generateContent = vi.fn(async (_p: Record<string, any>) => resp);
  return { sdk: { models: { generateContent } } as unknown as GoogleGenAI, generateContent };
}
const ok = (text = '{"ok":true}') => ({
  text,
  usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 500_000 },
});

describe('createGeminiClient', () => {
  it('returns null without GEMINI_API_KEY', () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    expect(createGeminiClient(config, new CostMeter(root, 5), stub(ok()).sdk)).toBeNull();
  });

  it('fails at creation when the model has no price', () => {
    const c = { geminiModel: 'nope', prices: {} } as unknown as Config;
    expect(() => createGeminiClient(c, new CostMeter(root, 5), stub(ok()).sdk)).toThrow(/prices\.nope/);
  });

  it('sends responseMimeType application/json and the JSON schema', async () => {
    const { sdk, generateContent } = stub(ok());
    const llm = createGeminiClient(config, new CostMeter(root, 5), sdk)!;
    expect(llm.vendor).toBe('google');
    expect(llm.model).toBe('gem-x');
    await llm.call(call);
    const p = generateContent.mock.calls[0]![0];
    expect(p.model).toBe('gem-x');
    expect(p.contents).toBe('usr');
    expect(p.config.systemInstruction).toBe('sys');
    expect(p.config.responseMimeType).toBe('application/json');
    expect(p.config.responseJsonSchema.properties.ok.type).toBe('boolean');
  });

  it('prices usage from config.prices and logs it', async () => {
    const { sdk } = stub(ok());
    const meter = new CostMeter(root, 5);
    const r = await createGeminiClient(config, meter, sdk)!.call(call);
    expect(r.data).toEqual({ ok: true });
    expect(r.usage).toMatchObject({ model: 'gem-x', inputTokens: 1_000_000, outputTokens: 500_000, costUsd: 6 });
    const lines = (await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8')).trim().split('\n');
    expect(JSON.parse(lines[0]!)).toMatchObject({ label: 'L', costUsd: 6 });
  });

  it('bills thinking tokens as output', async () => {
    const { sdk } = stub({
      text: '{"ok":true}',
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 1_000_000 },
    });
    const r = await createGeminiClient(config, new CostMeter(root, 50), sdk)!.call(call);
    expect(r.usage.costUsd).toBe(10);
  });

  it('splits cached tokens out of input', async () => {
    const { sdk } = stub({
      text: '{"ok":true}',
      usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 0, cachedContentTokenCount: 400_000 },
    });
    const r = await createGeminiClient(config, new CostMeter(root, 50), sdk)!.call(call);
    expect(r.usage).toMatchObject({ inputTokens: 600_000, cacheReadTokens: 400_000 });
  });

  it('SDK load failure (old Node) -> LlmError mentioning Node >= 22', async () => {
    const loader = async () => {
      throw new Error('unsupported engine');
    };
    const llm = createGeminiClient(config, new CostMeter(root, 5), undefined, loader)!;
    const err = await llm.call(call).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toMatch(/Node >= 22/);
  });

  it('lazy loader builds the client with the API key', async () => {
    const generateContent = vi.fn(async () => ok());
    const ctor = vi.fn(() => ({ models: { generateContent } }));
    const loader = async () => ({ GoogleGenAI: ctor as unknown as new (o: { apiKey: string }) => GoogleGenAI });
    const llm = createGeminiClient(config, new CostMeter(root, 5), undefined, loader)!;
    await llm.call(call);
    expect(ctor).toHaveBeenCalledWith({ apiKey: 'test-key' });
  });

  it('invalid JSON -> LlmError, spend still recorded', async () => {
    const { sdk } = stub(ok('not json'));
    const meter = new CostMeter(root, 50);
    await expect(createGeminiClient(config, meter, sdk)!.call(call)).rejects.toBeInstanceOf(LlmError);
    expect(meter.spentUsd).toBe(6);
  });

  it('schema mismatch and SDK errors -> LlmError', async () => {
    const bad = createGeminiClient(config, new CostMeter(root, 50), stub(ok('{"ok":1}')).sdk)!;
    await expect(bad.call(call)).rejects.toThrow(/does not match schema/);
    const generateContent = vi.fn(async () => {
      throw new Error('network down');
    });
    const sdk = { models: { generateContent } } as unknown as GoogleGenAI;
    const err = await createGeminiClient(config, new CostMeter(root, 50), sdk)!.call(call).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toMatch(/network down/);
  });
});
