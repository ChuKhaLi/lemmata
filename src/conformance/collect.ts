import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { glob } from 'tinyglobby';
import type { Site } from '../config.js';
import { forwardSignals, killTree } from '../adapters/stryker.js';
import { parseResultFile, type ResultFile } from './results.js';

/**
 * A site's result, or why there is none. `file` is the file read (for a `ran` site, its temp out file, removed after
 * reading); `mtimeMs` is that file's modification time.
 */
export type SiteResult =
  | { site: string; via: 'ran' | 'reported'; file: string; result: ResultFile; mtimeMs: number }
  | { site: string; problem: 'missing' | 'error'; detail: string };

const MAX_DETAIL = 200;
/** Output kept per stream: the message that explains a failure is at the end. */
const MAX_OUTPUT = 64 * 1024;

/**
 * What a site is collected for. cases: the file a `run` harness gets (see `handedCases`), the locked case set's hash
 * (handed as LEMMATA_CASES_HASH) and the hash of the file itself; absent when the rule has no locked cases.
 */
export type SiteInput = { ruleId: string; cases?: { bytes: Buffer; hash: string; handedHash?: string } };

/** Never throws for a site's own problems (bad command, timeout, unreadable file): those become `error` results. */
export async function collectSite(root: string, siteId: string, site: Site, input: SiteInput, timeoutMs: number): Promise<SiteResult> {
  try {
    if (site.run !== undefined) {
      // With no locked cases a harness has nothing to run.
      if (input.cases === undefined) return { site: siteId, problem: 'missing', detail: 'no locked cases to run' };
      return await runSite(root, siteId, site.run, site.cwd, input.ruleId, input.cases, timeoutMs);
    }
    if (site.report !== undefined) return await reportedSite(root, siteId, site.report.replaceAll('{rule}', input.ruleId));
    return { site: siteId, problem: 'error', detail: 'site has neither run nor report' };
  } catch (e) {
    return { site: siteId, problem: 'error', detail: oneLine((e as Error).message) };
  }
}

function oneLine(s: string): string {
  // Control characters too: this ends up on a terminal.
  const line = s.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
}

function lastLine(s: string): string | undefined {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .pop();
}

/**
 * The command line names the paths by env var, never literally: cmd.exe expands `%VAR%` even inside double quotes, so
 * a literal path holding `%PATH%` would be rewritten. Each shell expands the reference once and leaves the value as is.
 */
function envRef(name: string): string {
  return process.platform === 'win32' ? `"%${name}%"` : `"$${name}"`;
}

/**
 * `{name}`, `"{name}"` and `'{name}'` all become the quoted env reference: a quote kept around it would double the
 * quoting, and POSIX shells do not expand `$VAR` inside single quotes.
 */
function placeholder(command: string, name: string, env: string): string {
  return command.replace(new RegExp(`(["'])\\{${name}\\}\\1|\\{${name}\\}`, 'g'), () => envRef(env));
}

function removeDir(dir: string, readOnly?: string): void {
  try {
    // A read-only file can stop the removal on Windows.
    if (readOnly !== undefined) chmodSync(readOnly, 0o644);
  } catch {
    // Already gone, or the harness changed it: the removal below says whether it matters.
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A leftover temp dir must not replace the site's result with an error.
  }
}

type Exit = { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string; spawnError?: Error };

async function runSite(
  root: string,
  siteId: string,
  run: string,
  cwdRel: string | undefined,
  ruleId: string,
  cases: NonNullable<SiteInput['cases']>,
  timeoutMs: number,
): Promise<SiteResult> {
  const cwd = path.resolve(root, cwdRel ?? '.');
  if (!isDir(cwd)) return { site: siteId, problem: 'error', detail: `cwd not found: ${cwd}` };
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-site-'));
  // A harness gets its own read-only copy of the cases: one writing to the file it was handed (a bug)
  // must not change the oracle of the sites after it, nor the locked file.
  const casesFile = path.join(dir, `${ruleId}.cases.json`);
  try {
    writeFileSync(casesFile, cases.bytes);
    chmodSync(casesFile, 0o444);
    const out = path.join(dir, `${siteId}.result.json`);
    const command = placeholder(placeholder(run, 'cases', 'LEMMATA_CASES'), 'out', 'LEMMATA_OUT');
    // The hash saves each harness from reimplementing lemmata's canonical JSON to fill in its result header.
    const env = { ...harnessEnv(), LEMMATA_CASES: casesFile, LEMMATA_OUT: out, LEMMATA_CASES_HASH: cases.hash };
    const exit = await spawnHarness(command, cwd, env, timeoutMs, () => removeDir(dir, casesFile));
    if (exit.spawnError) return { site: siteId, problem: 'error', detail: oneLine(`could not start: ${exit.spawnError.message}`) };
    if (exit.timedOut) return { site: siteId, problem: 'error', detail: `timed out after ${timeoutMs / 1000} s` };
    if (exit.code !== 0) {
      const why = lastLine(exit.stderr) ?? lastLine(exit.stdout) ?? (exit.code === null ? `killed by ${exit.signal}` : `exit ${exit.code}`);
      return { site: siteId, problem: 'error', detail: oneLine(why) };
    }
    let text: string;
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(out)).mtimeMs;
      text = await readFile(out, 'utf8');
    } catch {
      return { site: siteId, problem: 'error', detail: 'the harness exited 0 but wrote no result file' };
    }
    const result = parseResultFile(text, `from site ${siteId}`);
    // A harness that hashed the file it was given ran the locked cases just as well as one that copied their hash.
    if (result.casesHash === cases.handedHash) result.casesHash = cases.hash;
    return { site: siteId, via: 'ran', file: out, result, mtimeMs };
  } finally {
    removeDir(dir, casesFile);
  }
}

/** lemmata's own model credentials: a harness runs another repo's code and has no use for them. */
const CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY'];

function harnessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Windows names are case-insensitive, and the copy keeps whatever case the variable was set with.
  for (const name of Object.keys(env)) if (CREDENTIALS.includes(name.toUpperCase())) delete env[name];
  return env;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function spawnHarness(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, cleanup: () => void): Promise<Exit> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      // On POSIX killTree kills the process group, which needs the child to lead its own.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const unforward = forwardSignals(child, { cleanup });
    let stdout = '';
    let stderr = '';
    // setEncoding decodes across chunk boundaries, so a split multi-byte character stays whole.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => (stdout = (stdout + c).slice(-MAX_OUTPUT)));
    child.stderr?.on('data', (c: string) => (stderr = (stderr + c).slice(-MAX_OUTPUT)));
    let timedOut = false;
    let settled = false;
    const settle = (e: Omit<Exit, 'timedOut' | 'stdout' | 'stderr'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unforward();
      resolve({ ...e, timedOut, stdout, stderr });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on('error', (err) => settle({ code: null, signal: null, spawnError: err }));
    child.on('close', (code, signal) => settle({ code, signal }));
  });
}

async function reportedSite(root: string, siteId: string, pattern: string): Promise<SiteResult> {
  // Globs take `/` only; a Windows user writing `ci\*.json` means a path, not an escape.
  const glb = process.platform === 'win32' ? pattern.replace(/\\/g, '/') : pattern;
  const files = await glob(glb, { cwd: root, absolute: true, dot: true, onlyFiles: true, expandDirectories: false });
  let newest: { file: string; mtimeMs: number } | undefined;
  for (const f of files) {
    const file = path.resolve(f);
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch {
      continue; // removed since the glob (CI replacing its artifact): not a candidate
    }
    if (!newest || mtimeMs > newest.mtimeMs || (mtimeMs === newest.mtimeMs && file > newest.file)) newest = { file, mtimeMs };
  }
  if (!newest) return { site: siteId, problem: 'missing', detail: `no file matches ${pattern}` };
  // Never fall back to an older file: that would show a result the site's CI has since replaced.
  // A root-relative name keeps the one-line detail short enough to show the parse error itself.
  const rel = path.relative(root, newest.file);
  const label = rel.startsWith('..') || path.isAbsolute(rel) ? newest.file : rel.split(path.sep).join('/');
  const result = parseResultFile(await readFile(newest.file, 'utf8'), label);
  return { site: siteId, via: 'reported', file: newest.file, result, mtimeMs: newest.mtimeMs };
}
