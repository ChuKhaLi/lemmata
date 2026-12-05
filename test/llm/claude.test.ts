import { describe, it, expect } from 'vitest';
import { resolveBackend } from '../../src/llm/claude.js';
import type { Config } from '../../src/config.js';

const cfg = (llmBackend: Config['llmBackend']) => ({ llmBackend }) as Config;

describe('resolveBackend', () => {
  it('explicit api / claude-code win regardless of env', () => {
    expect(resolveBackend(cfg('api'), {})).toBe('api');
    expect(resolveBackend(cfg('claude-code'), { ANTHROPIC_API_KEY: 'k' })).toBe('claude-code');
  });

  it('auto -> api when an Anthropic credential env var is set', () => {
    expect(resolveBackend(cfg('auto'), { ANTHROPIC_API_KEY: 'k' })).toBe('api');
    expect(resolveBackend(cfg('auto'), { ANTHROPIC_AUTH_TOKEN: 't' })).toBe('api');
    expect(resolveBackend(cfg('auto'), { ANTHROPIC_PROFILE: 'p' })).toBe('api');
  });

  it('auto -> claude-code when no Anthropic credential env var is set (empty counts as unset)', () => {
    expect(resolveBackend(cfg('auto'), {})).toBe('claude-code');
    expect(resolveBackend(cfg('auto'), { ANTHROPIC_API_KEY: '' })).toBe('claude-code');
  });
});
