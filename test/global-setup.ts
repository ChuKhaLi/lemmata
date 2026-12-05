import { execSync } from 'node:child_process';

export default function setup(): void {
  // Fixtures import `lemmata/witness`, which resolves to dist/.
  execSync('pnpm build', { stdio: 'inherit' });
}
