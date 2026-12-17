import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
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

/** Never throws for a site's own problems (bad command, timeout, unreadable file): those become `error` results. */
export async function collectSite(root: string, siteId: string, site: Site, casesFile: string, timeoutMs: number): Promise<SiteResult> {
  try {
    if (site.run !== undefined) return await runSite(root, siteId, site.run, site.cwd, casesFile, timeoutMs);
    if (site.report !== undefined) return await reportedSite(root, siteId, site.report);
    return { site: siteId, problem: 'error', detail: 'site has neither run nor report' };
  } catch (e) {
    return { site: siteId, problem: 'error', detail: oneLine((e as Error).message) };
  }
}

function oneLine(s: string): string {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
}

function lastLine(s: string): string | undefined {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .pop();
}

/** Paths go into a shell command line; quote them so spaces and shell characters survive. */
function quote(p: string): string {
  return process.platform === 'win32' ? `"${p}"` : `'${p.replace(/'/g, `'\\''`)}'`;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string; spawnError?: Error };

async function runSite(root: string, siteId: string, run: string, cwdRel: string | undefined, casesFile: string, timeoutMs: number): Promise<SiteResult> {
  const cwd = path.resolve(root, cwdRel ?? '.');
  if (!isDir(cwd)) return { site: siteId, problem: 'error', detail: `cwd not found: ${cwd}` };
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-site-'));
  try {
    const out = path.join(dir, `${siteId}.result.json`);
    // A function replacer: a `$` in a path must not be read as a replacement pattern.
    const command = run.replace(/\{cases\}/g, () => quote(casesFile)).replace(/\{out\}/g, () => quote(out));
    const exit = await spawnHarness(command, cwd, { ...process.env, LEMMATA_CASES: casesFile, LEMMATA_OUT: out }, timeoutMs, dir);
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
    return { site: siteId, via: 'ran', file: out, result, mtimeMs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function spawnHarness(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, tempDir: string): Promise<Exit> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      // On POSIX killTree kills the process group, which needs the child to lead its own.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const unforward = forwardSignals(child, { cleanup: () => rmSync(tempDir, { recursive: true, force: true }) });
    let stdout = '';
    let stderr = '';
    const keep = (buf: string, chunk: Buffer) => (buf + chunk.toString('utf8')).slice(-MAX_OUTPUT);
    child.stdout?.on('data', (c: Buffer) => (stdout = keep(stdout, c)));
    child.stderr?.on('data', (c: Buffer) => (stderr = keep(stderr, c)));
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
  const files = await glob(pattern, { cwd: root, absolute: true, dot: true, onlyFiles: true, expandDirectories: false });
  if (files.length === 0) return { site: siteId, problem: 'missing', detail: `no file matches ${pattern}` };
  let newest: { file: string; mtimeMs: number } | undefined;
  for (const f of files) {
    const file = path.resolve(f);
    const mtimeMs = (await stat(file)).mtimeMs;
    if (!newest || mtimeMs > newest.mtimeMs || (mtimeMs === newest.mtimeMs && file > newest.file)) newest = { file, mtimeMs };
  }
  // Never fall back to an older file: that would show a result the site's CI has since replaced.
  // A root-relative name keeps the one-line detail short enough to show the parse error itself.
  const rel = path.relative(root, newest!.file);
  const label = rel.startsWith('..') || path.isAbsolute(rel) ? newest!.file : rel.split(path.sep).join('/');
  const result = parseResultFile(await readFile(newest!.file, 'utf8'), label);
  return { site: siteId, via: 'reported', file: newest!.file, result, mtimeMs: newest!.mtimeMs };
}
