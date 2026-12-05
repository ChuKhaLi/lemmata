import type { Config, Price } from '../config.js';
import type { LlmUsage } from './types.js';

/** USD per 1M tokens. */
export const BUILTIN_PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};

export function hasPrice(model: string, config: Config): boolean {
  return model in config.prices || model in BUILTIN_PRICES;
}

export function priceFor(model: string, config: Config): Price {
  const price = config.prices[model] ?? BUILTIN_PRICES[model];
  if (!price) throw new Error(`no price for model ${model}; set prices.${model} in .lemmata/config.yaml`);
  return price;
}

/** Cache tokens without an explicit cache price are billed at the input price. */
export function costOf(usage: Omit<LlmUsage, 'costUsd'>, price: Price): number {
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      usage.cacheWriteTokens * (price.cacheWrite ?? price.input) +
      usage.cacheReadTokens * (price.cacheRead ?? price.input)) /
    1_000_000
  );
}
