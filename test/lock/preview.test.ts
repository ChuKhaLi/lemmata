import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptDrafts, previewDrafts } from '../../src/lock/draft.js';
import { removeDir } from '../helpers/removeDir.js';
import { configYaml, LIMIT, rulesYaml, tree, trialRepo } from '../helpers/trialRepo.js';

let repo: ReturnType<typeof trialRepo>;
beforeEach(() => {
  repo = trialRepo();
});
afterEach(() => removeDir(repo.root));

const preview = async () => {
  const p = await previewDrafts(repo.root, {});
  if ('refusal' in p) throw new Error(p.refusal);
  return p;
};

describe('previewDrafts', () => {
  it('writes nothing, hands over the cases as they would be locked, and the accept that follows succeeds', async () => {
    const before = tree(repo.root);
    const p = await preview();
    expect(tree(repo.root)).toEqual(before);
    expect(p.needs).toEqual([]);
    expect(p.notes.join('\n')).toContain('planted mistakes');
    expect(p.rules.map((r) => r.ruleId)).toEqual([LIMIT]);
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    expect(JSON.parse(tree(repo.root)[`.lemmata/conformance/${LIMIT}.cases.json`]!)).toEqual(p.rules[0]!.file);
  });

  it('refuses with the words of the accept', async () => {
    repo.draft('limit.rules.yaml', rulesYaml('data'));
    const p = await previewDrafts(repo.root, {});
    const accept = await acceptDrafts(repo.root, { allowChanges: true });
    expect(accept.exitCode).toBe(2);
    expect(p).toEqual({ refusal: accept.summary });
    expect(accept.summary).toContain('criticality');
  });

  it('names what the accept will ask --allow-changes for, exactly when it does', async () => {
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    appendFileSync(join(repo.root, '.lemmata/config.yaml'), '# edited\n');
    repo.draft('limit.rules.yaml', rulesYaml('security'));
    const p = await preview();
    expect(p.needs.join('\n')).toContain('.lemmata/config.yaml');
    expect(p.needs.join('\n')).toContain('criticality');
    const without = await acceptDrafts(repo.root, { allowChanges: false });
    expect(without.exitCode).toBe(2);
    for (const n of p.needs) expect(without.summary).toContain(n);
    expect((await acceptDrafts(repo.root, { allowChanges: true })).exitCode).toBe(0);
  });

  it('names a new finding in a module the locked tests reach, as the accept does', async () => {
    repo.put('.lemmata/config.yaml', `evidenceDir: evidence\n${configYaml()}`);
    repo.put('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', strict: true } }));
    repo.put('src/store.ts', "export const STORE = 'store';\n");
    repo.put(`evidence/limit/${LIMIT}.test.ts`, `import { STORE } from '../../src/store.js';\nexport const id = '${LIMIT}' + STORE;\n`);
    expect((await acceptDrafts(repo.root, { allowChanges: false })).summary).toContain('Locked');
    repo.put('src/store.ts', "export const STORE = 'store';\nconst s = ((globalThis as Record<string, unknown>)[STORE] ??= {});\nexport default s;\n");
    repo.draft('other.rules.yaml', rulesYaml().replaceAll('limit', 'other').replace('kind: other', 'kind: limit'));
    const p = await preview();
    const accept = await acceptDrafts(repo.root, { allowChanges: false });
    expect(accept.exitCode).toBe(2);
    expect(accept.summary).toContain('finding: src/store.ts');
    expect(p.needs.length).toBeGreaterThan(0);
    for (const n of p.needs) expect(accept.summary).toContain(n);
  });

  it('refuses drafted evidence of a suite whose tsconfig does not parse, in the words of the accept', async () => {
    repo.put('.lemmata/config.yaml', `suites:\n  web:\n    runner: vitest\n    root: packages/web\n    evidenceDir: packages/web/evidence\n${configYaml()}`);
    repo.put('packages/web/package.json', JSON.stringify({ name: 'web', type: 'module' }));
    repo.put('packages/web/tsconfig.json', '{ "compilerOptions": { "strict": ');
    repo.draft('limit.rules.yaml', rulesYaml().replace('    kind: limit', '    suite: web\n    kind: limit'));
    repo.draft(`evidence-web/limit/${LIMIT}.test.ts`, `export const id = '${LIMIT}';\n`);
    const p = await previewDrafts(repo.root, {});
    const accept = await acceptDrafts(repo.root, { allowChanges: true });
    expect(accept.exitCode).toBe(2);
    expect(p).toEqual({ refusal: accept.summary });
    expect(accept.summary).toContain('Cannot read packages/web/tsconfig.json (line 1)');
  });

  it('names, before the first lock, files of a suite without an import guard', async () => {
    repo.put('angular.json', JSON.stringify({ projects: { web: { root: '', architect: { test: { builder: '@angular/build:unit-test', options: { tsConfig: 'tsconfig.json' } } } } } }));
    repo.put('tsconfig.json', '{}');
    repo.put('.lemmata/config.yaml', `suites:\n  web:\n    evidenceDir: web-evidence\n    runner: angular\n${configYaml()}`);
    repo.put('web-evidence/limit/helpers/a.ts', 'export const a = 1;\n');
    const p = await preview();
    const accept = await acceptDrafts(repo.root, { allowChanges: false });
    expect(accept.exitCode).toBe(2);
    expect(p.needs).toContain('web-evidence/limit/helpers/a.ts (added)');
    expect(accept.summary).toContain('web-evidence/limit/helpers/a.ts (added)');
  });

  it('a drafted helper alone does not make a tsconfig matter, as for the accept', async () => {
    repo.put('.lemmata/config.yaml', `evidenceDir: evidence\n${configYaml()}`);
    repo.put('tsconfig.json', '{ "compilerOptions": { "strict": ');
    repo.draft('evidence/limit/helpers/a.ts', 'export const a = 1;\n');
    const p = await previewDrafts(repo.root, {});
    expect((await acceptDrafts(repo.root, { allowChanges: true })).exitCode).toBe(0);
    expect(p).not.toHaveProperty('refusal');
  });

  it('with no drafts there is nothing to preview, and an edited locked file is not re-locked', async () => {
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    const before = tree(repo.root);
    expect((await preview()).any).toBe(false);
    expect(tree(repo.root)).toEqual(before);
  });
});
