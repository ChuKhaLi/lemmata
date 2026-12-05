import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findSecretFiles } from '../../src/evidence/secrets.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-secrets-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const put = (p: string) => {
  mkdirSync(join(root, p, '..'), { recursive: true });
  writeFileSync(join(root, p), 'X=1\n');
};

describe('findSecretFiles', () => {
  it('ignores .env.example and node_modules, finds apps/server/.env.local', async () => {
    put('.env.example');
    put('.env.sample');
    put('.env.template');
    put('node_modules/pkg/.env');
    put('apps/server/.env.local');
    put('.env');
    put('a/b/c/.env');
    put('packages/web/.env.production');
    put('src/envelope.ts');
    expect(await findSecretFiles(root)).toEqual(['.env', 'apps/server/.env.local', 'packages/web/.env.production']);
  });

  it('returns nothing for a clean repo', async () => {
    put('src/a.ts');
    expect(await findSecretFiles(root)).toEqual([]);
  });
});
