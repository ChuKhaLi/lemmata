import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod/v4';
import type { Config } from '../config.js';
import type { CostMeter } from './meter.js';
import { CostCeilingError, LlmError, type LlmCall, type LlmClient, type LlmUsage } from './types.js';

export type ClaudeRunner = (
  args: string[],
  input: string,
  opts: { cwd: string },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** One evidence batch can write ~90k output tokens (13 min seen on 2026-11-16); 15 min killed the next one. */
const TIMEOUT_MIN = 40;
const TIMEOUT_MS = TIMEOUT_MIN * 60_000;

/** Spawns the Claude Code CLI (`LEMMATA_CLAUDE_BIN`, default `claude`) and feeds the prompt on stdin. */
export const spawnClaude: ClaudeRunner = (args, input, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.env.LEMMATA_CLAUDE_BIN || 'claude', args, {
      cwd: opts.cwd,
      env: process.env,
      windowsHide: true,
      timeout: TIMEOUT_MS,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {}); // the CLI may exit before reading stdin; the exit code reports why
    child.stdin.end(input);
  });

type CliResult = {
  subtype?: string;
  is_error?: boolean;
  stop_reason?: string | null;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  modelUsage?: Record<string, unknown>;
};

/** The CLI's validator rejects zod's draft 2020-12 `$schema` URI, so the key is dropped. */
function cliSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

const clip = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s).trim();

const AUTH_HINT =
  'log in with `claude auth login`, or run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN; ' +
  'or set ANTHROPIC_API_KEY and llmBackend: api';

/**
 * LlmClient over headless Claude Code (`claude -p`), so a Claude subscription login works without an API key.
 * One structured call per invocation: no tools, no MCP, no session saved, run from a temp dir so the
 * target repo's CLAUDE.md and project settings stay out of the prompt.
 */
export function createClaudeCodeClient(config: Config, meter: CostMeter, run: ClaudeRunner = spawnClaude): LlmClient {
  return {
    vendor: 'anthropic',
    model: config.model,
    async call<T>(c: LlmCall<T>) {
      // The CLI's total_cost_usd is a list-price estimate, not a charge, under a subscription login, but it tracks
      // the quota a run uses: the ceiling applies as on the API (decided 2026-12-06, a run reached $9.88 of $5).
      meter.guard(c.label);
      const dir = await mkdtemp(join(tmpdir(), 'lemmata-cc-'));
      let out: { code: number | null; stdout: string; stderr: string };
      try {
        const systemFile = join(dir, 'system.txt');
        await writeFile(systemFile, c.system, 'utf8');
        const args = [
          '-p',
          '--output-format', 'json',
          '--json-schema', JSON.stringify(cliSchema(c.schema)),
          '--model', config.model,
          '--effort', config.effort,
          '--tools', '',
          '--system-prompt-file', systemFile,
          '--strict-mcp-config',
          '--disable-slash-commands',
          '--no-session-persistence',
        ];
        out = await run(args, c.user, { cwd: dir });
      } catch (e) {
        if (e instanceof CostCeilingError || e instanceof LlmError) throw e;
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new LlmError(
            `${c.label}: claude CLI not found on PATH; install Claude Code or set LEMMATA_CLAUDE_BIN to its path`,
            { cause: e },
          );
        }
        throw new LlmError(`${c.label}: claude CLI failed: ${(e as Error).message}`, { cause: e });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }

      let res: CliResult;
      try {
        res = JSON.parse(out.stdout) as CliResult;
      } catch {
        const tail = clip(out.stderr || out.stdout) || '(no output)';
        throw new LlmError(
          out.code === null
            ? `${c.label}: claude CLI was killed before it answered (no exit code; the time limit is ${TIMEOUT_MIN} minutes): ${tail}`
            : `${c.label}: claude CLI exited ${out.code} without a JSON result: ${tail}`,
        );
      }

      // The call may have been billed: record usage before any check can throw.
      const u = res.usage ?? {};
      const usage: LlmUsage = {
        model: Object.keys(res.modelUsage ?? {})[0] ?? config.model,
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        costUsd: res.total_cost_usd ?? 0,
      };
      await meter.record(c.label, usage, { backend: 'claude-code' });

      if (res.is_error) {
        const text = clip(res.result ?? out.stderr ?? '');
        const hint = /authenticat|log ?in|oauth|token/i.test(text) ? `; ${AUTH_HINT}` : '';
        throw new LlmError(`${c.label}: claude CLI error: ${text}${hint}`);
      }
      if (res.stop_reason === 'refusal') throw new LlmError(`${c.label}: model refused the request (stop_reason refusal)`);
      if (res.subtype !== 'success') throw new LlmError(`${c.label}: claude CLI ${res.subtype ?? 'returned no subtype'}`);

      let json = res.structured_output;
      if (json === undefined) {
        try {
          json = JSON.parse(res.result ?? '');
        } catch (e) {
          throw new LlmError(`${c.label}: response is not valid JSON: ${(e as Error).message}`, { cause: e });
        }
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
