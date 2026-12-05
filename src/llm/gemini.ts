import type { GoogleGenAI } from '@google/genai';
import { z } from 'zod/v4';
import type { Config } from '../config.js';
import type { CostMeter } from './meter.js';
import { costOf, priceFor } from './pricing.js';
import { CostCeilingError, LlmError, type LlmCall, type LlmClient, type LlmUsage } from './types.js';

type GenAiModule = { GoogleGenAI: new (o: { apiKey: string }) => GoogleGenAI };

// @google/genai needs Node >= 22; load it lazily so lemmata itself keeps running on Node 20.
const loadGenAi = (): Promise<GenAiModule> => import('@google/genai');

/** Returns null when GEMINI_API_KEY is unset (cross-vendor review is optional). */
export function createGeminiClient(config: Config, meter: CostMeter, sdk?: GoogleGenAI,
  loadSdk: () => Promise<GenAiModule> = loadGenAi,
): LlmClient | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  // Fail before any spend if the configured model has no price (callers map this to exit 2).
  const price = priceFor(config.geminiModel, config);
  let client: GoogleGenAI | undefined = sdk;
  return {
    vendor: 'google',
    model: config.geminiModel,
    async call<T>(c: LlmCall<T>) {
      meter.guard(c.label);
      if (!client) {
        try {
          client = new (await loadSdk()).GoogleGenAI({ apiKey });
        } catch (e) {
          throw new LlmError(`${c.label}: the Gemini reviewer needs Node >= 22 (could not load @google/genai: ${(e as Error).message})`, { cause: e });
        }
      }
      let resp;
      try {
        resp = await client.models.generateContent({
          model: config.geminiModel,
          contents: c.user,
          config: {
            systemInstruction: c.system,
            responseMimeType: 'application/json',
            responseJsonSchema: z.toJSONSchema(c.schema),
          },
        });
      } catch (e) {
        if (e instanceof CostCeilingError || e instanceof LlmError) throw e;
        const name = e instanceof Error ? e.name : 'Error';
        throw new LlmError(`${c.label}: ${name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }

      // The request is paid for: record usage before any validation can throw.
      // Thinking tokens are billed as output; cached prompt tokens are split out as cache reads.
      const u = resp.usageMetadata;
      const cached = u?.cachedContentTokenCount ?? 0;
      const base = {
        model: config.geminiModel,
        inputTokens: Math.max(0, (u?.promptTokenCount ?? 0) - cached),
        outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0),
        cacheWriteTokens: 0,
        cacheReadTokens: cached,
      };
      const usage: LlmUsage = { ...base, costUsd: costOf(base, price) };
      await meter.record(c.label, usage);

      let json: unknown;
      try {
        json = JSON.parse(resp.text ?? '');
      } catch (e) {
        throw new LlmError(`${c.label}: response is not valid JSON: ${(e as Error).message}`, { cause: e });
      }
      const parsed = c.schema.safeParse(json);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
        throw new LlmError(`${c.label}: response does not match schema: ${issues}`);
      }
      return { data: parsed.data, usage };
    },
  };
}
