// LLM-facing schemas use zod v4 (`import { z } from 'zod/v4'`) because the Anthropic SDK's
// zodOutputFormat requires it. Plan 1 schemas stay on the v3 API (`import { z } from 'zod'`).
import type { z } from 'zod/v4';

export type LlmUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  costUsd: number;
};

export type LlmCall<T> = { label: string; system: string; user: string; schema: z.ZodType<T> };

export interface LlmClient {
  readonly vendor: 'anthropic' | 'google';
  readonly model: string;
  call<T>(c: LlmCall<T>): Promise<{ data: T; usage: LlmUsage }>;
}

/** Refusal, max_tokens, schema failure or API error. The message names the call label and the cause. */
export class LlmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LlmError';
  }
}

export class CostCeilingError extends Error {
  constructor(
    readonly spentUsd: number,
    readonly ceilingUsd: number,
    label?: string,
  ) {
    super(
      `cost ceiling reached${label ? ` before "${label}"` : ''}: spent $${spentUsd.toFixed(4)} of $${ceilingUsd.toFixed(2)} (config costCeilingUsd)`,
    );
    this.name = 'CostCeilingError';
  }
}
