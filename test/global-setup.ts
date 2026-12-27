import { execSync } from 'node:child_process';
import { useTempRoot } from './helpers/tempRoot.js';

export default async function setup(): Promise<() => Promise<void>> {
  // Tests put whole repos into the temp dir, and not all of them clean up.
  const done = await useTempRoot('lemmata-run');
  // Fixtures import `lemmata/witness`, which resolves to dist/.
  execSync('pnpm build', { stdio: 'inherit' });
  return done;
}
