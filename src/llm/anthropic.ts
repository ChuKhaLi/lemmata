import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  NotFoundError,
  OverloadedError,
  PermissionDeniedError,
  RateLimitError,
} from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { Config } from '../config.js';
import type { CostMeter } from './meter.js';
import { costOf, hasPrice, priceFor } from './pricing.js';
import { CostCeilingError, LlmError, type LlmCall, type LlmClient, type LlmUsage } from './types.js';

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

// Most specific classes first; names are reported so the user can tell what failed.
const SDK_ERRORS: Array<[abstract new (...a: never[]) => Error, string]> = [
  [AuthenticationError, 'AuthenticationError'],
  [PermissionDeniedError, 'PermissionDeniedError'],
  [RateLimitError, 'RateLimitError'],
  [BadRequestError, 'BadRequestError'],
  [NotFoundError, 'NotFoundError'],
  [OverloadedError, 'OverloadedError'],
  [InternalServerError, 'InternalServerError'],
  [APIConnectionTimeoutError, 'APIConnectionTimeoutError'],
  [APIConnectionError, 'APIConnectionError'],
  [APIError, 'APIError'],
];

function describeError(label: string, e: unknown): LlmError {
  const msg = e instanceof Error ? e.message : String(e);
  const name = SDK_ERRORS.find(([cls]) => e instanceof cls)?.[1] ?? (e instanceof Error ? e.name : 'Error');
  if (e instanceof AuthenticationError) {
    return new LlmError(
      `${label}: ${name}: no valid Anthropic credentials; set ANTHROPIC_API_KEY, run \`ant auth login\`, or use a Claude subscription with llmBackend: claude-code (${msg})`,
      { cause: e },
    );
  }
  return new LlmError(`${label}: ${name}: ${msg}`, { cause: e });
}

export function createAnthropicClient(config: Config, meter: CostMeter, sdk?: Anthropic): LlmClient {
  // Fail before any spend if the configured model has no price (callers map this to exit 2).
  const configPrice = priceFor(config.model, config);
  // `new Anthropic()` resolves ANTHROPIC_API_KEY / profile itself; we never read a key.
  const client = sdk ?? new Anthropic();
  return {
    vendor: 'anthropic',
    model: config.model,
    async call<T>(c: LlmCall<T>) {
      meter.guard(c.label);
      let msg;
      try {
        msg = await client.beta.messages
          .stream({
            model: config.model,
            max_tokens: 64000,
            betas: [FALLBACK_BETA],
            fallbacks: 'default',
            output_config: { effort: config.effort, format: zodOutputFormat(c.schema) },
            system: c.system,
            messages: [{ role: 'user', content: c.user }],
          })
          .finalMessage();
      } catch (e) {
        if (e instanceof CostCeilingError || e instanceof LlmError) throw e;
        throw describeError(c.label, e);
      }

      // The request is paid for: record usage before any validation can throw.
      // A fallback model without a price is costed at the configured model's price and flagged.
      const priceEstimated = !hasPrice(msg.model, config);
      const base = {
        model: msg.model,
        inputTokens: msg.usage.input_tokens,
        outputTokens: msg.usage.output_tokens,
        cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
        cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
      };
      const price = priceEstimated ? configPrice : priceFor(msg.model, config);
      const usage: LlmUsage = { ...base, costUsd: costOf(base, price) };
      await meter.record(c.label, usage, priceEstimated ? { priceEstimated: true } : {});

      if (msg.stop_reason === 'refusal') throw new LlmError(`${c.label}: model refused the request (stop_reason refusal)`);
      if (msg.stop_reason === 'max_tokens') {
        throw new LlmError(`${c.label}: output truncated at max_tokens (stop_reason max_tokens)`);
      }
      const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      let json: unknown;
      try {
        json = JSON.parse(text);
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
