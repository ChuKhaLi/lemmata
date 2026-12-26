import { execSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

export default function setup(): void {
  // Tests put whole repos into the temp dir, and %TEMP% may be a short name (RUNNER~1 on GitHub's Windows): see src/root.ts.
  if (process.platform === 'win32') process.env.TEMP = process.env.TMP = realpathSync.native(tmpdir());
  // Fixtures import `lemmata/witness`, which resolves to dist/.
  execSync('pnpm build', { stdio: 'inherit' });
}
