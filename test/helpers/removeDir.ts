import { rm } from 'node:fs/promises';

const BUSY = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

/**
 * Removes a temp dir that a just-killed process may still use as its cwd. On Windows under load the
 * process tree can take several seconds to die, longer than rm's own retries, so keep trying until `ms`.
 */
export async function removeDir(dir: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (!BUSY.has((e as NodeJS.ErrnoException).code ?? '') || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
