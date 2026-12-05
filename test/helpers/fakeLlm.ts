import type { CostMeter } from '../../src/llm/meter.js';
import { LlmError, type LlmCall, type LlmClient } from '../../src/llm/types.js';

/** Scripted LlmClient: returns `script[label]` validated through the call's schema; an Error value is thrown. */
export function fakeLlm(
  script: Record<string, unknown | Error>,
  opts: { costUsd?: number; meter?: CostMeter; vendor?: LlmClient['vendor']; model?: string } = {},
): LlmClient & { calls: LlmCall<unknown>[] } {
  const calls: LlmCall<unknown>[] = [];
  const costUsd = opts.costUsd ?? 0.01;
  return {
    vendor: opts.vendor ?? 'anthropic',
    model: opts.model ?? 'fake',
    calls,
    async call<T>(c: LlmCall<T>) {
      opts.meter?.guard(c.label);
      calls.push(c as LlmCall<unknown>);
      if (!(c.label in script)) throw new LlmError(`${c.label}: fakeLlm has no scripted response`);
      const value = script[c.label];
      if (value instanceof Error) throw value;
      const parsed = c.schema.safeParse(value);
      if (!parsed.success) {
        throw new LlmError(`${c.label}: response does not match schema: ${parsed.error.message}`);
      }
      const usage = { model: 'fake', inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd };
      await opts.meter?.record(c.label, usage);
      return { data: parsed.data, usage };
    },
  };
}
