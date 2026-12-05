import { join } from 'node:path';
import { trialEnv } from '../evidence/trialEnv.js';
import type { Config } from '../config.js';
import { runInstall } from '../invert/install.js';

const NL = String.fromCharCode(10);
/** Output lines a verify/evidence failure message keeps. */
const TAIL_LINES = 20;

/**
 * Runs `verify.prepare` (for example a build the tests need) in `dir` with the scrubbed environment.
 * Null when nothing is configured or it succeeded; otherwise the bare reason (`exit 1: npm run build`, then
 * the output tail), which `prepareFailed` words. Never called inside verifyRun: invert calls that several
 * times per tree and a build each time would cost minutes.
 */
export async function runPrepare(dir: string, config: Config, command: string | null = config.verify.prepare): Promise<string | null> {
  if (command === null) return null;
  const r = await runInstall(dir, command, config.invert.timeoutMs, trialEnv(process.env));
  if (r.ok) return null;
  // runInstall words its errors as "install ..."; keep only the reason.
  return r.error
    .replace(/^install failed \(exit ([^)]*)\): /, 'exit $1: ')
    .replace(/^install timed out/, 'timed out')
    .replace(/^failed to start install: /, 'failed to start: ');
}

/**
 * `verify.prepare` in `dir`, then each vitest suite's `prepare` in `join(dir, suite.root)` (config order).
 * Stops at the first failure: a suite's error is prefixed `suite <name>: `. Null when all pass or none is configured.
 */
export async function runAllPrepares(dir: string, config: Config, run: typeof runPrepare = runPrepare): Promise<string | null> {
  if (config.verify.prepare !== null) {
    const err = await run(dir, config);
    if (err !== null) return err;
  }
  for (const [name, suite] of Object.entries(config.suites)) {
    if (suite.runner !== 'vitest' || suite.prepare === null) continue;
    const err = await run(join(dir, suite.root), config, suite.prepare);
    if (err !== null) return `suite ${name}: ${err}`;
  }
  return null;
}

/** `prepare failed<suffix>: <first line of reason>`, plus (with `tail`) the last output lines after it. */
export function prepareFailed(reason: string, opts: { suffix?: string; tail?: boolean } = {}): string {
  const [first = '', ...rest] = reason.trim().split(NL);
  const head = `prepare failed${opts.suffix ?? ''}: ${first}`;
  const tail = opts.tail ? rest.filter((l) => l.trim() !== '').slice(-TAIL_LINES) : [];
  return [head, ...tail].join(NL);
}
