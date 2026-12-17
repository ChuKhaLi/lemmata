import { describe, it, expect } from 'vitest';
import { parseResultFile, normaliseOutcome, ranAtMs } from '../../src/conformance/results.js';

const good = {
  protocol: 1,
  site: 'web',
  casesHash: 'abc123',
  commit: 'deadbeef',
  ranAt: '2026-12-16T10:00:00.000Z',
  results: [
    { case: 'e1', outcome: 'accept' },
    { case: 'e2', outcome: 'reject:too-long' },
    { case: 'e3', outcome: 'value', value: 4 },
    { case: 'e4', error: 'boom' },
  ],
};
const parse = (o: unknown, file = 'web.json') => parseResultFile(JSON.stringify(o), file);

describe('parseResultFile', () => {
  it('parses a valid file', () => {
    expect(parse(good)).toEqual(good);
  });

  it('commit is optional', () => {
    const { commit: _c, ...rest } = good;
    expect(parse(rest).commit).toBeUndefined();
  });

  it('bad JSON names the file', () => {
    expect(() => parseResultFile('{nope', 'out/web.json')).toThrow(/out\/web\.json/);
  });

  it('protocol 2 names the file', () => {
    expect(() => parse({ ...good, protocol: 2 }, 'out/web.json')).toThrow(/out\/web\.json.*protocol/);
  });

  it('an unknown header key is an error', () => {
    expect(() => parse({ ...good, sitee: 'x' })).toThrow(/web\.json.*sitee/);
  });

  it('ranAt must be an ISO date-time', () => {
    expect(() => parse({ ...good, ranAt: 'yesterday' })).toThrow(/web\.json.*ranAt/);
  });

  it('empty site or casesHash is an error', () => {
    expect(() => parse({ ...good, site: '' })).toThrow(/site/);
    expect(() => parse({ ...good, casesHash: '' })).toThrow(/casesHash/);
  });

  it('a result needs a case id', () => {
    expect(() => parse({ ...good, results: [{ case: '', outcome: 'accept' }] })).toThrow(/case/);
  });

  it('a result needs an outcome or an error', () => {
    expect(() => parse({ ...good, results: [{ case: 'e1' }] })).toThrow(/web\.json.*e1.*outcome or an error/);
  });

  it('value is only allowed with outcome value', () => {
    expect(() => parse({ ...good, results: [{ case: 'e1', outcome: 'accept', value: 1 }] })).toThrow(/web\.json.*e1.*value/);
    expect(() => parse({ ...good, results: [{ case: 'e1', error: 'x', value: 1 }] })).toThrow(/web\.json.*e1.*value/);
  });

  it('a duplicate case id names the file and the id', () => {
    const results = [{ case: 'e1', outcome: 'accept' }, { case: 'e1', outcome: 'reject' }];
    expect(() => parse({ ...good, results })).toThrow(/web\.json.*duplicate.*"e1"/);
  });

  it('strips a leading BOM', () => {
    expect(parseResultFile('\uFEFF' + JSON.stringify(good), 'web.json').site).toBe('web');
  });

  it.each([
    ['2026-12-16T10:00:00.000Z', Date.UTC(2026, 11, 16, 10)],
    ['2026-12-16T10:00:00+01:00', Date.UTC(2026, 11, 16, 9)],
    ['2026-12-16T10:00:00.123456Z', Date.UTC(2026, 11, 16, 10) + 123],
    ['2026-12-16T10:00:00.000', Date.UTC(2026, 11, 16, 10)],
    ['2026-12-16T10:00', Date.UTC(2026, 11, 16, 10)],
    ['2026-12-16T10:00:00+0100', Date.UTC(2026, 11, 16, 9)],
    ['2026-12-16T10:00:00-05', Date.UTC(2026, 11, 16, 15)],
    ['2026-12-16T10:00:00z', Date.UTC(2026, 11, 16, 10)],
    ['2026-12-16 10:00:00', Date.UTC(2026, 11, 16, 10)],
  ])('ranAt %s is read as an instant', (ranAt, ms) => {
    expect(ranAtMs(parse({ ...good, ranAt }))).toBe(ms);
  });

  it('reads a CRLF file', () => {
    expect(parseResultFile(JSON.stringify(good, null, 2).replace(/\n/g, '\r\n'), 'web.json').site).toBe('web');
  });

  it('accepts value null with outcome value', () => {
    expect(parse({ ...good, results: [{ case: 'e1', outcome: 'value', value: null }] }).results[0]!.value).toBeNull();
  });

  it('an unknown key in a result names its index', () => {
    expect(() => parse({ ...good, results: [{ case: 'e1', outcome: 'accept', extra: 1 }] })).toThrow(/results\.0: unknown key\(s\) extra/);
  });

  it('a non-object file reports (root)', () => {
    expect(() => parse([])).toThrow(/\(root\)/);
  });

  it('a missing key is an error', () => {
    const { results: _r, ...rest } = good;
    expect(() => parse(rest)).toThrow(/web\.json.*results/);
  });
});

describe('normaliseOutcome', () => {
  it('maps a prefix key', () => {
    expect(normaliseOutcome('reject:too-long', { 'reject:*': 'reject' })).toBe('reject');
  });

  it('an exact key wins over a prefix', () => {
    expect(normaliseOutcome('reject:too-long', { 'reject:*': 'reject', 'reject:too-long': 'reject:long' })).toBe('reject:long');
  });

  it('the longest prefix wins', () => {
    expect(normaliseOutcome('reject:a-b', { 'reject:*': 'reject', 'reject:a-*': 'reject:a' })).toBe('reject:a');
  });

  it('no map or no match leaves the outcome unchanged', () => {
    expect(normaliseOutcome('reject:x', undefined)).toBe('reject:x');
    expect(normaliseOutcome('accept', { 'reject:*': 'reject' })).toBe('accept');
  });
});
