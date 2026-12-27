import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importedModules } from '../../src/evidence/declarations.js';
import { loadOptions, reachableImports, relatedSources } from '../../src/evidence/imports.js';
import { scanReach } from '../../src/verify/reach.js';
import { loadConfig } from '../../src/config.js';
import { removeDir } from '../helpers/removeDir.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lemmata-tsconfig-'));
  mkdirSync(join(root, 'packages/web'), { recursive: true });
});
afterEach(() => removeDir(root));
const put = (rel: string, text: string): void => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const BROKEN = '{\n  "compilerOptions": { "strict": \n';
/** The same words on every system, naming the file as the user knows it and where it breaks. */
const SAYS = /^Cannot read packages\/web\/tsconfig\.json \(line 2\): Expression expected/;

describe('a tsconfig that does not parse', () => {
  beforeEach(() => put('packages/web/tsconfig.json', BROKEN));

  it('stops whatever resolves imports with it, saying which file and where', async () => {
    const cfg = 'packages/web/tsconfig.json';
    expect(() => loadOptions(root, cfg)).toThrow(SAYS);
    expect(() => reachableImports(root, [], cfg)).toThrow(SAYS);
    await expect(relatedSources(root, [], 'evidence', cfg)).rejects.toThrow(SAYS);
    expect(() => importedModules(root, [], cfg)).toThrow(SAYS);
  });

  it('stops the scan for cheats: without its aliases the scan would miss modules the tests reach', async () => {
    put('.lemmata/config.yaml', 'suites:\n  web:\n    runner: vitest\n    root: packages/web\n    evidenceDir: packages/web/evidence\n');
    put('packages/web/package.json', '{"name":"web"}');
    put('packages/web/evidence/a/R-a-001.test.ts', "import '@/x';\n");
    await expect(scanReach(root, await loadConfig(root))).rejects.toThrow(SAYS);
  });
});

describe('a tsconfig whose base cannot be used', () => {
  const cfg = 'packages/web/tsconfig.json';
  it.each([
    ['missing', '{ "extends": "./base.json" }', {}, /^Cannot read what packages\/web\/tsconfig\.json extends: .*base\.json/],
    ['malformed', '{ "extends": "./base.json" }', { 'packages/web/base.json': '{ "compilerOptions": { "paths": ' }, /^Cannot read what packages\/web\/tsconfig\.json extends: .*base\.json \(line 1\): Expression expected/],
    ['missing further up', '{ "extends": "./a.json" }', { 'packages/web/a.json': '{ "extends": "./none.json" }' }, /none\.json/],
    ['a package that is not installed', '{ "extends": "@tsconfig/none/tsconfig.json" }', {}, /@tsconfig\/none/],
    ['itself', '{ "extends": "./tsconfig.json" }', {}, /[Cc]ircular/],
  ])('%s: stops, since the aliases it holds are lost', (_, text, others, says) => {
    put(cfg, text);
    for (const [rel, t] of Object.entries(others)) put(rel, t);
    expect(() => loadOptions(root, cfg)).toThrow(says);
    expect(() => reachableImports(root, [], cfg)).toThrow(says);
  });

  it('settings this TypeScript does not know do not stop it: the repo may use a newer one', () => {
    put('packages/web/base.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }');
    put(cfg, '{ "extends": "./base.json", "compilerOptions": { "someNewOption": true, "module": "future" } }');
    expect(loadOptions(root, cfg).paths).toEqual({ '@/*': ['./src/*'] });
  });
});

it('a tsconfig with comments and a trailing comma still loads, and a missing one is no error', () => {
  put('tsconfig.json', '{\n  // aliases\n  "compilerOptions": { "strict": true, "paths": { "@/*": ["./src/*"] }, },\n}\n');
  expect(loadOptions(root)).toMatchObject({ strict: true, paths: { '@/*': ['./src/*'] } });
  expect(loadOptions(root, 'none.json')).toEqual({});
});
