import { mkdtempSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './removeDir.js';

const DAY_MS = 86_400_000;

/** Whether the process that made a folder is gone. A pid can be given out again, so a day is the most a folder is kept for. */
function isStale(dir: string, pid: number): boolean {
  try {
    if (Date.now() - statSync(dir).mtimeMs > DAY_MS) return true;
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * One temp folder for a whole test run: every `tmpdir()` of the tests, and of what they start, is inside it. Returns how to
 * remove it. Folders of runs that were stopped before they could are removed first; nothing else in the temp folder is touched.
 */
export async function useTempRoot(prefix: string): Promise<() => Promise<void>> {
  // %TEMP% may be a short name (RUNNER~1 on GitHub's Windows): see src/root.ts.
  const base = process.platform === 'win32' ? realpathSync.native(tmpdir()) : tmpdir();
  const ours = new RegExp(`^${prefix}-(\\d+)-[A-Za-z0-9]{6}$`);
  for (const name of readdirSync(base)) {
    const pid = ours.exec(name)?.[1];
    if (pid !== undefined && isStale(join(base, name), Number(pid))) await removeDir(join(base, name), 2_000).catch(() => {});
  }
  const dir = mkdtempSync(join(base, `${prefix}-${process.pid}-`));
  const before = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  for (const k of Object.keys(before)) process.env[k] = dir;
  return async () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // A process that a test left behind may still hold a file: the next run removes what stays.
    await removeDir(dir, 10_000).catch(() => {});
  };
}
