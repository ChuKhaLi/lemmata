import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuleSets, saveRuleSet } from '../../src/rules/store.js';
import type { RuleSet } from '../../src/rules/schema.js';

const set: RuleSet = {
  spec: 'spec.md',
  specId: 'demo',
  rules: [
    {
      id: 'R-demo-001',
      statement: 'Refund must not exceed the paid amount',
      source: { file: 'spec.md', line: 3 },
      kind: 'limit',
      criticality: 'money',
      pinned: { max: 100, unit: 'USD' },
      target_level: 'L3',
      witness: null,
    },
  ],
};

describe('store', () => {
  it('round-trips idHighWater; a rules file without it still loads', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'sp-'));
    await saveRuleSet(tmp, { ...set, idHighWater: 7 });
    expect((await loadRuleSets(tmp))[0]!.idHighWater).toBe(7);
    await saveRuleSet(tmp, set);
    const [plain] = await loadRuleSets(tmp);
    expect(plain!.idHighWater).toBeUndefined();
    expect(plain!.rules).toHaveLength(1);
  });

  it('round-trips', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'sp-'));
    const path = await saveRuleSet(tmp, set);
    expect(path).toBe(join(tmp, '.lemmata', 'rules', 'demo.rules.yaml'));
    expect((await readFile(path, 'utf8')).length).toBeGreaterThan(0);
    expect(await loadRuleSets(tmp)).toEqual([set]);
  });
  it('loadRuleSets on missing dir returns []', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'sp-'));
    expect(await loadRuleSets(tmp)).toEqual([]);
  });
  it('invalid rules file error names the file (schema)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'sp-'));
    await mkdir(join(tmp, '.lemmata', 'rules'), { recursive: true });
    await writeFile(join(tmp, '.lemmata', 'rules', 'bad.rules.yaml'), ['spec: x', 'specId: bad', 'rules: 5', ''].join(String.fromCharCode(10)));
    await expect(loadRuleSets(tmp)).rejects.toThrow(/bad\.rules\.yaml/);
  });
  it('invalid rules file error names the file (yaml syntax)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'sp-'));
    await mkdir(join(tmp, '.lemmata', 'rules'), { recursive: true });
    await writeFile(join(tmp, '.lemmata', 'rules', 'broken.rules.yaml'), 'a: [unclosed');
    await expect(loadRuleSets(tmp)).rejects.toThrow(/broken\.rules\.yaml/);
  });
  it('duplicate specId across rule sets -> error naming both files', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'sp-'));
    await saveRuleSet(tmp, set);
    const dir = join(tmp, '.lemmata', 'rules');
    await writeFile(join(dir, 'copy.rules.yaml'), await readFile(join(dir, 'demo.rules.yaml'), 'utf8'));
    const p = loadRuleSets(tmp);
    await expect(p).rejects.toThrow(/copy\.rules\.yaml/);
    await expect(p).rejects.toThrow(/demo\.rules\.yaml/);
  });
});
