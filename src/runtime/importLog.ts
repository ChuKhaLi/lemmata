import { appendFileSync } from 'node:fs';

/** One import as the runner resolved it. */
export type LoggedImport = { from: string; spec: string; to: string };

/**
 * A Vite plugin that writes down what every import resolves to, one JSON line each, and changes nothing. It runs in the
 * runner's main process, which the code under test cannot reach.
 */
export function lemmataImportLog(logFile: string): {
  name: 'lemmata-import-log';
  enforce: 'pre';
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  resolveId: { order: 'pre'; handler: Function };
} {
  return {
    name: 'lemmata-import-log',
    enforce: 'pre',
    resolveId: {
      order: 'pre',
      async handler(this: { resolve: (s: string, i: string | undefined, o: Record<string, unknown>) => Promise<{ id: string } | null> }, source: string, importer: string | undefined, options: Record<string, unknown>) {
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved && importer) appendFileSync(logFile, JSON.stringify({ from: importer, spec: source, to: resolved.id } satisfies LoggedImport) + '\n');
        return resolved;
      },
    },
  };
}
