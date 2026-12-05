import type { Config } from '../config.js';
import { createAnthropicClient } from './anthropic.js';
import { createClaudeCodeClient } from './claude-code.js';
import type { CostMeter } from './meter.js';
import type { LlmClient } from './types.js';

/**
 * `auto` uses the Messages API when an Anthropic credential is in the environment, and the local
 * Claude Code CLI (subscription login) otherwise. An `ant auth login` profile alone is not detected:
 * set `llmBackend: api` for that.
 */
export function resolveBackend(config: Config, env: NodeJS.ProcessEnv = process.env): 'api' | 'claude-code' {
  if (config.llmBackend !== 'auto') return config.llmBackend;
  return env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE ? 'api' : 'claude-code';
}

/** The Claude client for the configured backend. The API backend throws before any call when the model has no price. */
export function createClaudeClient(config: Config, meter: CostMeter): LlmClient {
  return resolveBackend(config) === 'api' ? createAnthropicClient(config, meter) : createClaudeCodeClient(config, meter);
}
