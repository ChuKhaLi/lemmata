import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptDrafts, previewDrafts } from '../../src/lock/draft.js';
import { removeDir } from '../helpers/removeDir.js';
import { LIMIT, rulesYaml, tree, trialRepo } from '../helpers/trialRepo.js';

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

  it('with no drafts there is nothing to preview, and an edited locked file is not re-locked', async () => {
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    const before = tree(repo.root);
    expect((await preview()).any).toBe(false);
    expect(tree(repo.root)).toEqual(before);
  });
});
