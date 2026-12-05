import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { killTree } from '../adapters/stryker.js';

const OUTPUT_TAIL = 1500;
const KILL_GRACE_MS = 5000;

/** The install command for a worktree: the configured one, else inferred from the lockfile, else none. */
export function detectInstall(dir: string, configured: string | null): string | null {
  if (configured) return configured;
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile --prefer-offline';
  if (existsSync(path.join(dir, 'package-lock.json'))) return 'npm ci';
  if (existsSync(path.join(dir, 'yarn.lock'))) return 'yarn install --frozen-lockfile';
  return null;
}

/** Run an install command through the shell in `dir`; kill its process tree on timeout. */
export function runInstall(
  dir: string,
  command: string,
  timeoutMs: number,
  /** The child's whole environment; the parent's when omitted. */
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: dir,
      ...(env ? { env } : {}),
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    let timedOut = false;
    let done = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const tail = (): string => buf.slice(-OUTPUT_TAIL);
    const settle = (r: { ok: true } | { ok: false; error: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve(r);
    };
    const timeoutError = (): { ok: false; error: string } => ({
      ok: false,
      error: `install timed out after ${timeoutMs} ms and was killed: ${command}\n${tail()}`.trimEnd(),
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      graceTimer = setTimeout(() => settle(timeoutError()), KILL_GRACE_MS);
    }, timeoutMs);
    child.stdout?.on('data', (d) => (buf += String(d)));
    child.stderr?.on('data', (d) => (buf += String(d)));
    child.on('error', (e) => settle({ ok: false, error: `failed to start install: ${e.message}` }));
    child.on('close', (code) => {
      if (timedOut) return settle(timeoutError());
      if (code === 0) return settle({ ok: true });
      settle({ ok: false, error: `install failed (exit ${code}): ${command}\n${tail()}`.trimEnd() });
    });
  });
}
