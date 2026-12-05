import { describe, it, expect } from 'vitest';
import { extractRuleIds, ruleIdsInSource, ruleTestFacts } from '../../src/evidence/ruleIds.js';

describe('extractRuleIds', () => {
  it('finds every bracketed id', () => {
    expect(extractRuleIds('caps covers [R-trend-012] [R-trend-013]')).toEqual([
      'R-trend-012',
      'R-trend-013',
    ]);
  });
  it('returns [] when there are none', () => {
    expect(extractRuleIds('no ids')).toEqual([]);
  });
  it('ignores malformed tokens', () => {
    expect(extractRuleIds('[R-a-01] [R-A-001] R-a-001 [R--001x]')).toEqual([]);
  });
});

describe('ruleIdsInSource', () => {
  it('returns distinct ids in order', () => {
    expect(ruleIdsInSource("it('a [R-x-001]'); it('b [R-x-001] [R-y-002]')")).toEqual(['R-x-001', 'R-y-002']);
  });
});

describe('ruleTestFacts', () => {
  const id = 'R-x-001';
  const facts = (src: string) => ruleTestFacts(`${id}.test.ts`, src, id);
  const head = "import { describe, expect, it } from 'vitest';\nimport { checkProperty, witness } from 'lemmata/witness';\n";

  it('a real tagged test calling witness and checkProperty', () => {
    expect(
      facts(`${head}it('caps [${id}]', () => { witness('${id}'); checkProperty('${id}', fc, p); expect(1).toBe(1); });`),
    ).toEqual({ taggedTest: true, witnessCall: true, propertyCall: true });
  });

  it('a tag on the enclosing describe counts', () => {
    expect(facts(`${head}describe('cap [${id}]', () => { it('caps', () => { witness('${id}'); }); });`).taggedTest).toBe(true);
  });

  it('it.each(table)(name, fn) and template names count', () => {
    expect(facts(`${head}it.each([1])('caps %s [${id}]', () => {});`).taggedTest).toBe(true);
    expect(facts(`${head}test(\`caps [${id}]\`, () => {});`).taggedTest).toBe(true);
  });

  it('calls and tags in comments or strings do not count', () => {
    const src = `${head}// witness('${id}'); checkProperty('${id}', fc, p) [${id}]
const s = "witness('${id}') checkProperty('${id}', fc, p)";
it('caps', () => { expect(s).toBe('[${id}]'); });`;
    expect(facts(src)).toEqual({ taggedTest: false, witnessCall: false, propertyCall: false });
  });

  it('a local function named witness does not count', () => {
    const src = `import { it } from 'vitest';\nconst witness = (_: string) => {};\nit('caps [${id}]', () => { witness('${id}'); });`;
    expect(facts(src).witnessCall).toBe(false);
  });

  it('a call for another rule id does not count', () => {
    expect(facts(`${head}it('caps [${id}]', () => { witness('R-x-002'); });`).witnessCall).toBe(false);
  });

  it('aliased and namespace imports of lemmata/witness count', () => {
    expect(facts(`import { witness as w } from 'lemmata/witness';\nit('a [${id}]', () => { w('${id}'); });`).witnessCall).toBe(true);
    expect(
      facts(`import * as sp from 'lemmata/witness';\nit('a [${id}]', () => { sp.witness('${id}'); sp.checkProperty('${id}', fc, p); });`),
    ).toEqual({ taggedTest: true, witnessCall: true, propertyCall: true });
  });
});
