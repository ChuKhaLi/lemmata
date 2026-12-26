import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { CaseFileSchema, GenSchema } from '../../src/conformance/schema.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-conf-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeCfg(lines: string[]) {
  await mkdir(join(root, '.lemmata'), { recursive: true });
  await writeFile(join(root, '.lemmata', 'config.yaml'), lines.join('\n') + '\n');
}

describe('conformance config', () => {
  it('absent block leaves conformance unset', async () => {
    expect((await loadConfig(root)).conformance).toBeUndefined();
  });

  it('applies defaults and keeps sites and rules', async () => {
    await writeCfg([
      'conformance:',
      '  sites:',
      '    web:',
      '      label: front end (ts)',
      '      run: node harness.js {cases} {out}',
      '      cwd: ../web',
      '      outcomeMap:',
      "        'reject:*': reject",
      '    ios:',
      '      label: iOS app (swift)',
      '      report: ci/ios-*.json',
      '  rules:',
      '    R-a-001: [web, ios]',
    ]);
    expect((await loadConfig(root)).conformance).toEqual({
      maxReportAgeDays: 14,
      timeoutSeconds: 300,
      freshInputs: 20,
      sites: {
        web: { label: 'front end (ts)', run: 'node harness.js {cases} {out}', cwd: '../web', outcomeMap: { 'reject:*': 'reject' } },
        ios: { label: 'iOS app (swift)', report: 'ci/ios-*.json' },
      },
      rules: { 'R-a-001': ['web', 'ios'] },
    });
  });

  it('keeps set limits', async () => {
    await writeCfg(['conformance:', '  maxReportAgeDays: 3', '  timeoutSeconds: 60', '  sites: {}', '  rules: {}']);
    const c = (await loadConfig(root)).conformance!;
    expect(c.maxReportAgeDays).toBe(3);
    expect(c.timeoutSeconds).toBe(60);
  });

  it('a site with both run and report is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    web:', '      label: w', '      run: x', '      report: y.json']);
    await expect(loadConfig(root)).rejects.toThrow(/conformance\.sites\.web.*exactly one of run or report/);
  });

  it('a site with neither run nor report is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    web:', '      label: w']);
    await expect(loadConfig(root)).rejects.toThrow(/exactly one of run or report/);
  });

  it('a bad site id is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    Web_1:', '      label: w', '      run: x']);
    await expect(loadConfig(root)).rejects.toThrow(/Web_1/);
  });

  it('a rule naming an unknown site is an error naming both', async () => {
    await writeCfg(['conformance:', '  sites:', '    web:', '      label: w', '      run: x', '  rules:', '    R-a-001: [web, android]']);
    await expect(loadConfig(root)).rejects.toThrow(/R-a-001.*android|android.*R-a-001/);
  });

  it('a rule naming an unregistered site called after an Object.prototype key (constructor) is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    web:', '      label: w', '      run: x', '  rules:', '    R-a-001: [web, constructor]']);
    await expect(loadConfig(root)).rejects.toThrow(/R-a-001.*"constructor"/);
  });

  it('a report site of more than one rule needs {rule} in its report', async () => {
    const cfg = (report: string, rules: string[]) => [
      'conformance:', '  sites:', '    ios:', '      label: i', `      report: '${report}'`, '  rules:', ...rules.map((r) => `    ${r}: [ios]`),
    ];
    await writeCfg(cfg('ci/ios.json', ['R-a-001', 'R-b-001']));
    await expect(loadConfig(root)).rejects.toThrow('conformance.sites.ios.report needs {rule}: the site implements R-a-001, R-b-001, and each rule needs its own result file');
    await writeCfg(cfg('ci/ios-{rule}.json', ['R-a-001', 'R-b-001']));
    expect((await loadConfig(root)).conformance!.sites.ios!.report).toBe('ci/ios-{rule}.json');
    await writeCfg(cfg('ci/ios.json', ['R-a-001']));
    expect((await loadConfig(root)).conformance!.rules).toEqual({ 'R-a-001': ['ios'] });
  });

  it('a site repeated in one rule is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    web:', '      label: w', '      run: x', '  rules:', '    R-a-001: [web, web]']);
    await expect(loadConfig(root)).rejects.toThrow(/R-a-001.*"web" more than once/);
  });

  it('a bare * outcomeMap key is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    web:', '      label: w', '      run: x', '      outcomeMap:', "        '*': reject"]);
    await expect(loadConfig(root)).rejects.toThrow(/outcomeMap.*\*/);
  });

  it('an outcomeMap may only coarsen its key', async () => {
    const map = (entry: string) => ['conformance:', '  sites:', '    web:', '      label: w', '      run: x', '      outcomeMap:', `        ${entry}`];
    await writeCfg(map("'reject:*': accept"));
    await expect(loadConfig(root)).rejects.toThrow(/outcomeMap.*"reject:\*" -> "accept"/);
    await writeCfg(map("'reject:auth:*': reject:other"));
    await expect(loadConfig(root)).rejects.toThrow(/coarser/);
    for (const ok of ["'reject:*': reject", "'reject:auth:*': reject:auth", "'reject:auth:*': reject", "'reject:too-long': reject", 'accept: accept']) {
      await writeCfg(map(ok));
      await expect(loadConfig(root)).resolves.toBeDefined();
    }
  });

  it('cwd on a report site is an error', async () => {
    await writeCfg(['conformance:', '  sites:', '    ios:', '      label: i', '      report: r.json', '      cwd: x']);
    await expect(loadConfig(root)).rejects.toThrow(/cwd/);
  });
});

const ok = {
  protocol: 1,
  rule: 'R-a-001',
  outcomes: ['accept', 'reject:too-long', 'value'],
  examples: [
    { id: 'e1', input: { name: 'a' }, expect: 'accept' },
    { id: 'e2', input: { name: 'aaaa' }, expect: 'reject:too-long', sites: ['web'], notApplicable: { ios: 'no length check offline' } },
    { id: 'e3', input: 2, expect: { value: 4, tolerance: 0.01 } },
  ],
  probes: { seed: 7, count: 20, generators: { name: { type: 'string', maxLength: 10, chars: 'alnum' } } },
  probeInputs: [{ id: 'p1', input: { name: 'x' } }],
};

describe('CaseFileSchema', () => {
  it('accepts a well-formed case file', () => {
    expect(CaseFileSchema.safeParse(ok).success).toBe(true);
  });

  it('a string expect not in outcomes is an error', () => {
    const bad = { ...ok, examples: [{ id: 'e1', input: 1, expect: 'reject:other' }] };
    const r = CaseFileSchema.safeParse(bad);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error!.issues)).toMatch(/reject:other/);
  });

  it('a duplicate case id is an error, across examples and probe inputs', () => {
    expect(CaseFileSchema.safeParse({ ...ok, examples: [ok.examples[0], { ...ok.examples[1], id: 'e1' }] }).success).toBe(false);
    const r = CaseFileSchema.safeParse({ ...ok, probeInputs: [{ id: 'e1', input: 1 }] });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error!.issues)).toMatch(/e1/);
  });

  it('the probe seed is an integer in [0, 2^32-1]', () => {
    const withSeed = (seed: number) => CaseFileSchema.safeParse({ ...ok, probes: { ...ok.probes, seed } }).success;
    expect(withSeed(0)).toBe(true);
    expect(withSeed(4294967295)).toBe(true);
    expect(withSeed(-1)).toBe(false);
    expect(withSeed(4294967296)).toBe(false);
    expect(withSeed(1.5)).toBe(false);
  });

  it('outcomes must use the vocabulary', () => {
    for (const o of ['ok', 'reject:', 'value:3', 'Accept']) {
      expect(CaseFileSchema.safeParse({ ...ok, outcomes: [...ok.outcomes, o] }).success).toBe(false);
    }
  });

  it('a case without an input is refused; a null input is fine', () => {
    expect(CaseFileSchema.safeParse({ ...ok, examples: [{ id: 'e1', expect: 'accept' }] }).success).toBe(false);
    expect(CaseFileSchema.safeParse({ ...ok, probeInputs: [{ id: 'p9' }] }).success).toBe(false);
    expect(CaseFileSchema.safeParse({ ...ok, examples: [{ id: 'e1', input: null, expect: 'accept' }] }).success).toBe(true);
  });

  it('an object expect needs value among the outcomes', () => {
    const r = CaseFileSchema.safeParse({ ...ok, outcomes: ['accept'], examples: [{ id: 'e1', input: 1, expect: { value: 2 } }] });
    expect(r.success).toBe(false);
    expect(CaseFileSchema.safeParse({ ...ok, examples: [{ id: 'e1', input: 1, expect: { value: null } }] }).success).toBe(true);
  });

  it('an object expect must carry a value key', () => {
    for (const bad of [{}, { tolerance: 0.1 }]) {
      const r = CaseFileSchema.safeParse({ ...ok, examples: [{ id: 'e1', input: 1, expect: bad }] });
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error!.issues)).toMatch(/gives none/);
    }
  });

  it('a bare string expect "value" is refused even when value is an outcome', () => {
    const r = CaseFileSchema.safeParse({ ...ok, examples: [{ id: 'e1', input: 1, expect: 'value' }] });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error!.issues)).toMatch(/\{ value/);
  });

  it('protocol must be 1 and unknown keys are refused', () => {
    expect(CaseFileSchema.safeParse({ ...ok, protocol: 2 }).success).toBe(false);
    expect(CaseFileSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});

describe('valueMeaning', () => {
  const file = (outcomes: string[], valueMeaning: unknown) => ({ protocol: 1, rule: 'R-a-001', outcomes, valueMeaning, examples: [] });
  it('is one short line, for a rule with a value', () => {
    expect(CaseFileSchema.safeParse(file(['accept', 'value'], 'true when it may be saved')).success).toBe(true);
    for (const bad of ['', ' x', 'two\nlines', 'x'.repeat(301), 3]) expect(CaseFileSchema.safeParse(file(['value'], bad)).success, String(bad)).toBe(false);
    expect(CaseFileSchema.safeParse(file(['accept', 'reject'], 'nothing')).success).toBe(false);
  });
});

describe('GenSchema', () => {
  it('accepts nested generators', () => {
    const g = {
      type: 'object',
      fields: {
        n: { type: 'integer', min: 0, max: 9, edge: [0] },
        x: { type: 'number', min: -1, max: 1 },
        b: { type: 'boolean' },
        e: { type: 'enum', values: ['a', 1] },
        c: { type: 'const', value: null },
        l: { type: 'array', items: { type: 'string', chars: 'email' }, maxItems: 3 },
      },
    };
    expect(GenSchema.safeParse(g).success).toBe(true);
  });

  it('refuses unknown types, extra keys and empty enums', () => {
    expect(GenSchema.safeParse({ type: 'date' }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'boolean', edge: [true] }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'enum', values: [] }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'integer', min: 0.5, max: 2 }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'object', fields: { a: { type: 'nope' } } }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'const' }).success).toBe(false);
  });

  it('takes "or null" around any generator, and needs to know what else', () => {
    expect(GenSchema.safeParse({ type: 'array', items: { type: 'object', fields: { a: { type: 'nullable', of: { type: 'integer', min: 0, max: 1 } } } } }).success).toBe(true);
    expect(GenSchema.safeParse({ type: 'nullable' }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'nullable', of: { type: 'integer', min: 5, max: 1 } }).success).toBe(false);
  });

  it('takes one of several generators, at least one', () => {
    expect(GenSchema.safeParse({ type: 'array', items: { type: 'oneOf', of: [{ type: 'object', fields: { do: { type: 'const', value: 'edit' } } }, { type: 'boolean' }] } }).success).toBe(true);
    for (const of of [[], undefined, { type: 'boolean' }, [{ type: 'integer', min: 3, max: 1 }]]) expect(GenSchema.safeParse({ type: 'oneOf', of }).success).toBe(false);
  });

  it('refuses inverted or non-finite bounds', () => {
    expect(GenSchema.safeParse({ type: 'integer', min: 5, max: 1 }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'number', min: 2, max: 1 }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'number', min: 0, max: Infinity }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'string', minLength: 4, maxLength: 2 }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'array', items: { type: 'boolean' }, minItems: 3, maxItems: 1 }).success).toBe(false);
    expect(GenSchema.safeParse({ type: 'integer', min: 2, max: 2 }).success).toBe(true);
  });
});
