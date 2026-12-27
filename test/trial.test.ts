import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptDrafts } from '../src/lock/draft.js';
import { runTrial } from '../src/trial.js';
import { removeDir } from './helpers/removeDir.js';
import { CASES, configYaml, harness, LIMIT, referenceSource, rulesYaml, tree, trialRepo } from './helpers/trialRepo.js';

let repo: ReturnType<typeof trialRepo>;
beforeEach(() => {
  repo = trialRepo();
});
afterEach(() => removeDir(repo.root));

const trial = (opts: Parameters<typeof runTrial>[2] = {}) => runTrial(repo.root, { freshSeed: 1 }, opts);

describe('lemmata trial on rule, case and reference drafts', () => {
  it('sites that keep the rule: exit 0, how many cases each answered, nothing written', async () => {
    const before = tree(repo.root);
    const r = await trial();
    expect(r.summary).toMatch(/api: 44 of 44 answers right/); // 4 examples, 20 probes, 20 fresh inputs
    expect(r.summary).toMatch(/form: 44 of 44 answers right/);
    expect(r.summary).toContain('planted mistakes');
    expect(r.exitCode).toBe(0);
    expect(tree(repo.root)).toEqual(before);
  });

  it('a site that breaks the rule: exit 1, the case, what was expected and what came', async () => {
    repo.put('harness/form.mjs', harness('form', 'guests >= 1 && guests <= 51'));
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/form: \d+ of 44 answers right/);
    expect(r.summary).toMatch(/over.*"guests":51.*expected reject.*form: accept/);
    expect(r.summary).toMatch(/api: 44 of 44 answers right/);
  });

  it('a draft the lock refuses: exit 1 with its reason, and says the sites were not tried', async () => {
    repo.draft('limit.rules.yaml', rulesYaml('data'));
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('criticality');
    expect(r.summary).toContain('case sets not tried');
    expect(r.summary).not.toContain('answers right');
  });

  it('a harness that crashes: exit 1 with its last line', async () => {
    repo.put('harness/form.mjs', "throw new Error('no such export');\n");
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/form: error/);
    expect(r.summary).not.toMatch(/form: \d+ of/);
  });

  it('what a harness says cannot steer the terminal', async () => {
    repo.put('harness/api.mjs', "process.stderr.write('\\u001b[2J gone'); process.exit(1);\n");
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('gone');
    expect(r.summary).not.toContain('\u001b');
  });

  it('a site whose own CI reports is named as not tried and does not fail the trial', async () => {
    repo.put('.lemmata/config.yaml', configYaml({ ios: true }));
    const r = await trial();
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('ios: not tried');
    expect(r.summary).not.toMatch(/ios: \d+ of/);
  });

  it('a rule with only such sites never reads as passing', async () => {
    repo.put('.lemmata/config.yaml', configYaml({ only: 'ios' }));
    const r = await trial();
    expect(r.summary).toContain('ios: not tried');
    expect(r.summary).toContain('no site was run');
    expect(r.summary).not.toContain('answers right');
  });

  it('only a new reference is drafted: the sites run the locked cases with its outcomes', async () => {
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    repo.draft(`${LIMIT}.reference.ts`, referenceSource(60));
    const refused = await trial(); // the examples say 51 is refused
    expect(refused.exitCode).toBe(1);
    expect(refused.summary).toContain('disagree');
    repo.draft(`${LIMIT}.cases.json`, JSON.stringify({ ...CASES, examples: CASES.examples.map((e) => (e.id === 'over' ? { ...e, input: { guests: 61 } } : e)) }));
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('--allow-changes');
    expect(r.summary).toMatch(/api: \d+ of 44 answers right/);
  });

  it('a harness that makes a mistake only on generated inputs is caught without a reference by the other site', async () => {
    await removeDir(`${repo.root}/.lemmata/drafts/${LIMIT}.reference.ts`);
    repo.put('harness/form.mjs', harness('form', 'guests >= 1 && (guests <= 50 || guests > 60)'));
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain('(probe)');
  });

  describe('without a reference', () => {
    beforeEach(() => removeDir(`${repo.root}/.lemmata/drafts/${LIMIT}.reference.ts`));

    it('generated inputs that nothing checks are never called right', async () => {
      repo.put('.lemmata/config.yaml', configYaml({ only: 'api, ios' }));
      repo.put('harness/api.mjs', harness('api', '[1, 50].includes(guests)'));
      const r = await trial();
      expect(r.summary).toMatch(/api: 4 of 4 answers right; .*20 compared with nothing/);
    });

    it('sites that fail alike on generated inputs do not pass', async () => {
      for (const s of ['api', 'form']) {
        repo.put(`harness/${s}.mjs`, harness(s, 'guests >= 1 && guests <= 50').replace("outcome: accepts(c.input.guests) ? 'accept' : 'reject'", "...(c.id.startsWith('p') ? { error: 'boom' } : { outcome: accepts(c.input.guests) ? 'accept' : 'reject' })"));
      }
      const r = await trial();
      expect(r.summary).toMatch(/api: 4 of 4 answers right; .*20 not answered/);
      expect(r.exitCode).toBe(1);
    });
  });

  it('a harness that says it was not tried has failed', async () => {
    repo.put('harness/form.mjs', "console.error('not tried: its own CI reports the result'); process.exit(1);\n");
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/form: error/);
  });

  it('a site named like a member of every object', async () => {
    repo.put('.lemmata/config.yaml', configYaml().replace('    form:', '    constructor:').replace('api, form', 'api, constructor').replace('harness/form.mjs', 'harness/none.mjs'));
    const r = await trial();
    expect(r.exitCode).toBe(1);
    expect(r.summary).toMatch(/constructor: error/);
  });

  it('outside a project: exit 2', async () => {
    await removeDir(`${repo.root}/.lemmata`);
    expect((await trial()).exitCode).toBe(2);
  });

  it('empty evidence folders are no drafts', async () => {
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    mkdirSync(`${repo.root}/.lemmata/drafts/evidence/limit`, { recursive: true });
    expect((await trial()).summary).toContain('no drafts to try');
    expect((await trial({ spec: 'limit' })).exitCode).toBe(2);
  });

  it('--spec: only that spec, also when it has no evidence; an unknown one is exit 2', async () => {
    expect((await trial({ spec: 'limit' })).summary).toContain('answers right');
    const bad = await trial({ spec: 'nope' });
    expect(bad.exitCode).toBe(2);
    expect(bad.summary).toContain('nope');
  });

  it('no drafts: exit 0 and says so', async () => {
    expect((await acceptDrafts(repo.root, { allowChanges: false })).exitCode).toBe(0);
    const r = await trial();
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain('no drafts to try');
  });
});
