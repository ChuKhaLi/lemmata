import { describe, expect, it } from 'vitest';
import { trialEnv } from '../../src/evidence/trialEnv.js';

describe('trialEnv', () => {
  it('trial env drops tokens and keys', () => {
    const out = trialEnv({
      CLAUDE_CODE_OAUTH_TOKEN: 'x',
      ANTHROPIC_API_KEY: 'x',
      GEMINI_API_KEY: 'x',
      OPENAI_API_KEY: 'x',
      GITHUB_TOKEN: 'x',
      my_secret_value: 'x',
      DB_PASSWORD: 'x',
      AWS_CREDENTIALS: 'x',
      STRIPE_KEY: 'x',
      PATH: '/bin',
      TEMP: 't',
      HOME: 'h',
    });
    expect(Object.keys(out).sort()).toEqual(['HOME', 'PATH', 'TEMP']);
  });

  it('keeps only basic system variables: connection strings and cloud keys go', () => {
    const out = trialEnv({
      DATABASE_URL: 'postgres://u:p@h/db',
      AWS_ACCESS_KEY_ID: 'AKIA',
      npm_config__authToken: 'x',
      KEYBOARD: 'k',
      PATH: '/bin',
      SystemRoot: 'C:\\Windows',
    });
    expect(Object.keys(out).sort()).toEqual(['PATH', 'SystemRoot']);
  });

  it('compares names case-insensitively and keeps the LC_ family', () => {
    const out = trialEnv({ Path: 'p', tmp: 't', LC_ALL: 'C', LC_TIME: 'C', LANG: 'en', 'ProgramFiles(x86)': 'pf', NODE_OPTIONS: '' });
    expect(Object.keys(out).sort()).toEqual(['LANG', 'LC_ALL', 'LC_TIME', 'NODE_OPTIONS', 'Path', 'ProgramFiles(x86)', 'tmp']);
  });

  it('drops a secret-looking name even when it would be allowed', () => {
    expect(trialEnv({ LC_SECRET: 'x', LC_API_KEY: 'x', LC_CTYPE: 'C' })).toEqual({ LC_CTYPE: 'C' });
  });
});
