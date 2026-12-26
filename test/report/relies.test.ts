import { describe, expect, it } from 'vitest';
import { reliesOn, type RelianceFacts } from '../../src/report/relies.js';
import type { RuleStatus } from '../../src/grade/grade.js';

const none: RelianceFacts = {
  statuses: [], approvedFindings: 0, buildOutputs: [], allowBuiltins: [], unrestricted: false, metaSuites: [], unguardedSuites: [], mutationSkipped: false,
};
const withSites = (...via: ('ran' | 'reported')[]): RuleStatus =>
  ({ conformance: { sites: via.map((v, i) => ({ site: 's' + i, state: 'ok', via: v })), failures: [], conformanceOnly: true } }) as unknown as RuleStatus;
const cached = { mutation: { cached: true } } as unknown as RuleStatus;

describe('reliesOn', () => {
  it('says nothing when nothing applies', () => {
    expect(reliesOn({ ...none, statuses: [withSites('ran')] })).toEqual([]);
  });
  it('has one line per fact that applies', () => {
    expect(
      reliesOn({
        statuses: [withSites('ran', 'reported'), cached, cached],
        approvedFindings: 1, buildOutputs: ['dist/**'], allowBuiltins: ['fs', 'path'], unrestricted: true, metaSuites: ['main', 'web'], unguardedSuites: ['web'], mutationSkipped: true,
      }),
    ).toEqual([
      '1 self-reported site result: lemmata did not run that code',
      "1 approved finding in modules this run's tests reach, reviewed when locked",
      'generated files that are not scanned (verify.buildOutputs): dist/**',
      'Node builtins allowed by config (evidence.allowBuiltins): fs, path',
      "evidence ran without Node's permission model",
      'witness attributed by stack caller only (meta) in suite: main, web',
      'no runtime import guard in suite: web',
      '2 mutation scores from the cache, not from this run',
      'mutation testing was skipped in this run',
    ]);
  });
  it('a cached timeout is not a cached score', () => {
    const timeout = { mutation: { cached: true, unavailable: 'timeout' } } as unknown as RuleStatus;
    expect(reliesOn({ ...none, statuses: [timeout] })).toEqual([]);
  });
  it('names the reference functions its probe outcomes come from', () => {
    const s = { conformance: { sites: [], failures: [], conformanceOnly: true, reference: {} } } as unknown as RuleStatus;
    expect(reliesOn({ ...none, statuses: [s, s] })).toEqual(['reference functions reviewed when locked: 2 rules']);
  });
  it('counts sites that got no generated inputs', () => {
    const s = { conformance: { sites: [{ site: 'x', state: 'ok', via: 'ran', noGenerated: 'why' }], failures: [], conformanceOnly: true } } as unknown as RuleStatus;
    expect(reliesOn({ ...none, statuses: [s] })).toEqual(['1 site result from examples alone: generated inputs are not given or show nothing there']);
  });
  it('counts only passing self-reported sites', () => {
    const failing = { conformance: { sites: [{ site: 'x', state: 'failing', via: 'reported' }], failures: [], conformanceOnly: true } } as unknown as RuleStatus;
    expect(reliesOn({ ...none, statuses: [failing] })).toEqual([]);
  });
});
