import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { createClaudeCodeClient, type ClaudeRunner } from '../../src/llm/claude-code.js';
import { CostMeter } from '../../src/llm/meter.js';
import { CostCeilingError, LlmError } from '../../src/llm/types.js';
import type { Config } from '../../src/config.js';

const config = { model: 'claude-opus-5-5', effort: 'high', prices: {} } as unknown as Config;
const schema = z.object({ ok: z.boolean(), n: z.number() });
const call = { label: 'L', system: 'sys prompt', user: 'usr prompt', schema };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-cc-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function costLines() {
  return (await readFile(join(root, '.lemmata', 'costs.jsonl'), 'utf8')).trim().split(String.fromCharCode(10));
}

function result(over: Record<string, unknown> = {}) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'tool_use',
    result: '{"ok":true,"n":3}',
    structured_output: { ok: true, n: 3 },
    total_cost_usd: 0.25,
    usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 },
    modelUsage: { 'claude-opus-5-5': { costUSD: 0.25 } },
    ...over,
  };
}

type Seen = { args: string[]; input: string; cwd: string; systemFileText?: string };

function runner(out: unknown, code = 0, stderr = ''): ClaudeRunner & { seen: Seen[] } {
  const seen: Seen[] = [];
  const fn = vi.fn(async (args: string[], input: string, opts: { cwd: string }) => {
    const i = args.indexOf('--system-prompt-file');
    const s: Seen = { args, input, cwd: opts.cwd };
    if (i >= 0) s.systemFileText = await readFile(args[i + 1]!, 'utf8');
    seen.push(s);
    return { code, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr };
  });
  return Object.assign(fn, { seen });
}

describe('createClaudeCodeClient', () => {
  it('runs claude -p with model, effort, schema, no tools, system prompt file, prompt on stdin', async () => {
    const run = runner(result());
    const llm = createClaudeCodeClient(config, new CostMeter(root, 5), run);
    expect(llm.vendor).toBe('anthropic');
    expect(llm.model).toBe('claude-opus-5-5');
    await llm.call(call);
    const { args, input, cwd, systemFileText } = run.seen[0]!;
    expect(args[0]).toBe('-p');
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(flag('--output-format')).toBe('json');
    expect(flag('--model')).toBe('claude-opus-5-5');
    expect(flag('--effort')).toBe('high');
    expect(flag('--tools')).toBe('');
    const sent = JSON.parse(flag('--json-schema')!);
    expect(sent).toMatchObject({ type: 'object', required: ['ok', 'n'] });
    // The CLI's validator rejects zod's draft 2020-12 meta-schema URI.
    expect(sent).not.toHaveProperty('$schema');
    expect(args).toContain('--no-session-persistence');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(systemFileText).toBe('sys prompt');
    expect(input).toBe('usr prompt');
    // Never run inside the target repo: its CLAUDE.md and project settings must not leak in.
    expect(cwd).not.toBe(process.cwd());
  });

  it('returns structured_output and records usage with the CLI cost, tagged claude-code', async () => {
    const meter = new CostMeter(root, 5);
    const r = await createClaudeCodeClient(config, meter, runner(result())).call(call);
    expect(r.data).toEqual({ ok: true, n: 3 });
    expect(r.usage).toEqual({
      model: 'claude-opus-5-5',
      inputTokens: 10,
      outputTokens: 20,
      cacheWriteTokens: 30,
      cacheReadTokens: 40,
      costUsd: 0.25,
    });
    expect(meter.spentUsd).toBe(0.25);
    const line = JSON.parse((await costLines())[0]!);
    expect(line).toMatchObject({ label: 'L', backend: 'claude-code', costUsd: 0.25 });
  });

  it('falls back to parsing result text when structured_output is absent', async () => {
    const r = await createClaudeCodeClient(config, new CostMeter(root, 5), runner(result({ structured_output: undefined }))).call(call);
    expect(r.data).toEqual({ ok: true, n: 3 });
  });

  it('removes the temp system prompt file after the call', async () => {
    const run = runner(result());
    await createClaudeCodeClient(config, new CostMeter(root, 5), run).call(call);
    const args = run.seen[0]!.args;
    expect(existsSync(args[args.indexOf('--system-prompt-file') + 1]!)).toBe(false);
  });

  it('is_error with an auth message -> LlmError with a login hint, usage still recorded', async () => {
    const meter = new CostMeter(root, 5);
    const out = result({ is_error: true, total_cost_usd: 0, result: 'Failed to authenticate: login expired' });
    const err = await createClaudeCodeClient(config, meter, runner(out, 1)).call(call).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toMatch(/^L: claude CLI error: Failed to authenticate/);
    expect(err.message).toMatch(/claude auth login|CLAUDE_CODE_OAUTH_TOKEN/);
    expect(await costLines()).toHaveLength(1);
  });

  it('non-success subtype -> LlmError naming it', async () => {
    const out = result({ subtype: 'error_max_structured_output_retries', structured_output: undefined, result: '' });
    await expect(createClaudeCodeClient(config, new CostMeter(root, 5), runner(out)).call(call)).rejects.toThrow(
      /L: claude CLI error_max_structured_output_retries/,
    );
  });

  it('refusal -> LlmError, after recording usage', async () => {
    const meter = new CostMeter(root, 5);
    const out = result({ stop_reason: 'refusal', structured_output: undefined, result: '' });
    await expect(createClaudeCodeClient(config, meter, runner(out)).call(call)).rejects.toThrow(/refused/);
    expect(meter.spentUsd).toBe(0.25);
  });

  it('schema mismatch -> LlmError listing the issue', async () => {
    const out = result({ structured_output: { ok: 'yes', n: 3 } });
    await expect(createClaudeCodeClient(config, new CostMeter(root, 5), runner(out)).call(call)).rejects.toThrow(
      /L: response does not match schema: ok:/,
    );
  });

  it('stdout that is not JSON -> LlmError with exit code and stderr', async () => {
    const err = await createClaudeCodeClient(config, new CostMeter(root, 5), runner('Error: boom', 1, 'bad flag'))
      .call(call)
      .catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toMatch(/L: claude CLI exited 1/);
    expect(err.message).toMatch(/bad flag|boom/);
  });

  it('a CLI killed with no exit code -> LlmError saying it was killed and naming the time limit', async () => {
    const err = await createClaudeCodeClient(config, new CostMeter(root, 5), runner('', null as unknown as number))
      .call(call)
      .catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.message).toMatch(/L: claude CLI was killed before it answered \(no exit code; the time limit is 40 minutes\)/);
  });

  it('runner throwing ENOENT -> LlmError saying the claude CLI was not found', async () => {
    const run: ClaudeRunner = async () => {
      throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
    };
    await expect(createClaudeCodeClient(config, new CostMeter(root, 5), run).call(call)).rejects.toThrow(
      /claude CLI not found.*LEMMATA_CLAUDE_BIN/,
    );
  });

  it('stops at the cost ceiling before running the CLI: the estimate stands for subscription quota', async () => {
    const meter = new CostMeter(root, 0.1);
    await meter.record('prev', { model: 'm', inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 0.1 });
    const run = runner(result());
    const err = await createClaudeCodeClient(config, meter, run).call(call).catch((e) => e);
    expect(err).toBeInstanceOf(CostCeilingError);
    expect(err.message).toMatch(/cost ceiling reached before "L"/);
    expect(run.seen).toHaveLength(0);
  });

  it('a call under the ceiling runs and may overshoot it (checked before each call, not during)', async () => {
    const meter = new CostMeter(root, 0.3);
    await meter.record('prev', { model: 'm', inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 0.1 });
    const run = runner(result());
    await createClaudeCodeClient(config, meter, run).call(call);
    expect(meter.spentUsd).toBeCloseTo(0.35, 10);
    await expect(createClaudeCodeClient(config, meter, run).call(call)).rejects.toBeInstanceOf(CostCeilingError);
    expect(run.seen).toHaveLength(1);
  });
});
