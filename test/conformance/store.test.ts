import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { caseDraftPath, casesHash, casesPath, canonicalJson, handedCases, loadCases } from '../../src/conformance/store.js';
import { CaseFileSchema, type CaseFile } from '../../src/conformance/schema.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-cases-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const file: CaseFile = {
  protocol: 1,
  rule: 'R-a-001',
  outcomes: ['accept', 'reject'],
  examples: [{ id: 'e1', input: { b: 1, a: [2, { d: 1, c: 2 }] }, expect: 'accept' }],
};

describe('paths', () => {
  it('locked and draft case paths', () => {
    expect(casesPath(root, 'R-a-001')).toBe(join(root, '.lemmata', 'conformance', 'R-a-001.cases.json'));
    expect(caseDraftPath(root, 'R-a-001')).toBe(join(root, '.lemmata', 'drafts', 'R-a-001.cases.json'));
  });
});

describe('loadCases', () => {
  it('missing file → null', async () => {
    expect(await loadCases(root, 'R-a-001', 'locked')).toBeNull();
    expect(await loadCases(root, 'R-a-001', 'draft')).toBeNull();
  });

  it('reads the locked and the draft file', async () => {
    await put(casesPath(root, 'R-a-001'), JSON.stringify(file));
    await put(caseDraftPath(root, 'R-a-001'), JSON.stringify({ ...file, outcomes: ['accept'] }));
    expect(await loadCases(root, 'R-a-001', 'locked')).toEqual(file);
    expect((await loadCases(root, 'R-a-001', 'draft'))!.outcomes).toEqual(['accept']);
  });

  it('bad JSON or schema throws naming the file', async () => {
    await put(casesPath(root, 'R-a-001'), '{ nope');
    await expect(loadCases(root, 'R-a-001', 'locked')).rejects.toThrow(/R-a-001\.cases\.json/);
    await put(casesPath(root, 'R-a-001'), JSON.stringify({ ...file, protocol: 9 }));
    await expect(loadCases(root, 'R-a-001', 'locked')).rejects.toThrow(/R-a-001\.cases\.json.*protocol/);
  });

  it('a file whose rule differs from its name is refused', async () => {
    await put(casesPath(root, 'R-a-001'), JSON.stringify({ ...file, rule: 'R-b-001' }));
    await expect(loadCases(root, 'R-a-001', 'locked')).rejects.toThrow(/R-b-001/);
  });
});

describe('canonicalJson and casesHash', () => {
  it('sorts keys at every depth and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
  });

  it('integer-like keys sort as strings, not first', () => {
    // A JS object lists integer-like keys first whatever their insertion order; the documented order is by UTF-16 unit.
    expect(canonicalJson({ a: 1, '9': 2, '10': 3, x: { '2': 0, '10': 0 } })).toBe('{"10":3,"9":2,"a":1,"x":{"10":0,"2":0}}');
    expect(canonicalJson([undefined, 'é', null])).toBe('[null,"é",null]');
  });

  it('hash is equal for two key orders of the same content, and differs for other content', () => {
    const reordered = JSON.parse(
      '{"examples":[{"expect":"accept","input":{"a":[2,{"c":2,"d":1}],"b":1},"id":"e1"}],"outcomes":["accept","reject"],"rule":"R-a-001","protocol":1}',
    ) as CaseFile;
    expect(casesHash(reordered)).toBe(casesHash(file));
    expect(casesHash(file)).toMatch(/^[0-9a-f]{64}$/);
    expect(casesHash({ ...file, outcomes: ['reject', 'accept'] })).not.toBe(casesHash(file));
  });
});

describe('valueMeaning', () => {
  const old = { protocol: 1, rule: 'R-a-001', outcomes: ['value'], examples: [{ id: 'a', input: 1, expect: { value: 1 } }] };
  it('is part of the hash and is handed to a harness; a file without it keeps its hash', () => {
    const [before, after] = [CaseFileSchema.parse(old), CaseFileSchema.parse({ ...old, valueMeaning: 'the price' })];
    expect(casesHash(before)).toBe(createHash('sha256').update(canonicalJson(old)).digest('hex'));
    expect(casesHash(after)).not.toBe(casesHash(before));
    expect(JSON.parse(handedCases(after).bytes.toString('utf8'))).toMatchObject({ valueMeaning: 'the price' });
  });
});

describe('handedCases', () => {
  const file: CaseFile = {
    protocol: 1, rule: 'R-a-001', outcomes: ['accept', 'reject'],
    examples: [{ id: 'a', input: { expect: 'kept: it is input' }, expect: 'accept' }, { id: 'b', input: 2, expect: 'reject', sites: ['web'], offReference: 'why' }],
    probes: { seed: 1, count: 1, generators: {} }, probeInputs: [{ id: 'p1', input: 3, expect: 'reject' }],
  };
  it('has every input and no answer, and hashes to what a harness would compute from it', () => {
    const h = handedCases(file, [{ id: 'fresh-1', input: 9 }]);
    const got = JSON.parse(h.bytes.toString('utf8')) as CaseFile;
    expect(got).toEqual({
      protocol: 1, rule: 'R-a-001', outcomes: ['accept', 'reject'],
      examples: [{ id: 'a', input: { expect: 'kept: it is input' } }, { id: 'b', input: 2, sites: ['web'] }],
      probeInputs: [{ id: 'p1', input: 3 }, { id: 'fresh-1', input: 9 }],
    });
    expect(casesHash(got)).toBe(h.hash);
    expect(h.hash).not.toBe(casesHash(file));
  });
});
