import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The repo root a command was given, absolute. On Windows a path may hold short names (`C:\Users\LONGNA~1\repo`, as in
 * %TEMP%): Vite and Stryker know the same files by their long names, so the two never match and honest code is refused.
 * Only such a path is looked up: any other stays as given, a junction or a mapped drive included.
 */
export function rootDir(given: string, platform: NodeJS.Platform = process.platform, realpath: (p: string) => string = realpathSync.native): string {
  const root = resolve(given);
  if (platform !== 'win32' || !/~\d/.test(root)) return root;
  try {
    return realpath(root);
  } catch {
    return root; // a missing root is reported by the command itself
  }
}
