import { glob } from 'tinyglobby';

const EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);

/**
 * Repo-relative paths of env files (`.env`, `.env.local`, `.env.*`, not the example/sample/template ones)
 * at the repo root and up to two directory levels below it, sorted. The trial runs unreviewed tests with
 * this process's environment; files like these are what such a test could read.
 */
export async function findSecretFiles(root: string): Promise<string[]> {
  const found = await glob(['.env', '.env.*', '*/.env', '*/.env.*', '*/*/.env', '*/*/.env.*'], {
    cwd: root,
    onlyFiles: true,
    dot: true,
    ignore: ['**/node_modules/**'],
  });
  return found
    .map((f) => f.split(String.fromCharCode(92)).join('/'))
    .filter((f) => !EXAMPLES.has(f.slice(f.lastIndexOf('/') + 1)))
    .sort();
}
