import { isAbsolute, relative, sep } from 'node:path';
import type { ConformanceConfig } from '../config.js';
import type { Program } from '../reference/tree.js';
import { collectSite, type SiteInput, type SiteResult } from './collect.js';
import { gradeConformance, type ConformanceGrade } from './grade.js';
import { exampleOutcomes, freshInputs, meantToDiffer, measureStrength, openStatus } from './reference.js';
import { ranAtMs } from './results.js';
import { noGenerated, type CaseFile } from './schema.js';
import { casesHash, handedCases } from './store.js';

/** A rule to try at its sites. reference: its reference function, if it has one, and that function's source. */
export type SiteRun = { ruleId: string; siteIds: string[]; cases: CaseFile | null; reference: Program | null; source: string };

/** What a site that reports from its own CI says when only `run` sites are tried. */
export const NOT_TRIED = 'not tried: its own CI reports the result';

const DAY_MS = 86_400_000;

/** `conformance R-x api: ran in 3s` / `... ios: reported 2d ago` / `... web: error <detail>`. */
function progressLine(ruleId: string, r: SiteResult, ms: number, now: number): string {
  const what =
    'problem' in r
      ? `${r.problem} ${r.detail}`
      : r.via === 'ran'
        ? `ran in ${Math.round(ms / 1000)}s`
        : `reported ${Math.max(0, Math.floor((now - ranAtMs(r.result)) / DAY_MS))}d ago`;
  return `conformance ${ruleId} ${r.site}: ${what}`;
}

/**
 * A rule's sites collected one after another (harnesses can be heavy), then graded together.
 * skipReported: leave out the sites that report from their own CI, which cannot have run cases that are not locked yet;
 * they come back as `missing` with NOT_TRIED.
 */
export async function gradeSites(
  root: string,
  conf: ConformanceConfig,
  p: SiteRun,
  opts: { freshSeed: number; onProgress?: (line: string) => void; skipReported?: true },
): Promise<ConformanceGrade> {
  const hash = p.cases === null ? null : casesHash(p.cases);
  const results: SiteResult[] = [];
  const running = p.siteIds.filter((id) => conf.sites[id]!.run !== undefined);
  const differ = new Set(p.cases === null ? [] : meantToDiffer(p.cases));
  const exempt = (id: string): boolean => p.cases !== null && noGenerated(p.cases, id) !== undefined;
  const freshSites = running.filter((id) => !differ.has(id) && !exempt(id));
  const fresh =
    p.reference !== null && p.cases!.probes !== undefined && conf.freshInputs > 0 && running.length > 0
      ? freshInputs(p.reference, p.cases!, opts.freshSeed, freshSites.length > 0 ? conf.freshInputs : 0)
      : null;
  for (const id of p.siteIds) {
    const site = conf.sites[id]!;
    const start = Date.now();
    // With no locked cases a harness has nothing to run; a reported result is still read and listed.
    let cases: SiteInput['cases'];
    if (p.cases !== null && hash !== null) {
      const handed = handedCases(p.cases, freshSites.includes(id) ? fresh?.inputs : [], id);
      cases = { bytes: handed.bytes, hash, handedHash: handed.hash };
    }
    const r: SiteResult = opts.skipReported && site.run === undefined
      ? { site: id, problem: 'missing', detail: NOT_TRIED }
      : await collectSite(root, id, site, { ruleId: p.ruleId, ...(cases ? { cases } : {}) }, conf.timeoutSeconds * 1000);
    if (!('problem' in r && r.detail === NOT_TRIED)) opts.onProgress?.(progressLine(p.ruleId, r, Date.now() - start, Date.now()));
    results.push(r);
  }
  const grade = gradeConformance({
    cases: p.cases,
    casesHash: hash,
    sites: conf.sites,
    siteIds: p.siteIds,
    results,
    now: Date.now(),
    maxReportAgeDays: conf.maxReportAgeDays,
    ...(p.reference !== null ? { finer: exampleOutcomes(p.reference, p.cases!) } : {}),
    ...(fresh ? { fresh: { inputs: fresh.inputs, sites: freshSites } } : {}),
  });
  // A `ran` result's file was a temp file, gone by now; a reported one is named so the reader can find it.
  const reported = new Map(results.flatMap((r) => ('via' in r && r.via === 'reported' ? [[r.site, r.file] as const] : [])));
  grade.status.sites = grade.status.sites.map((s) => {
    const file = reported.get(s.site);
    if (file === undefined) return s;
    const rel = relative(root, file);
    // A folder named ..ci inside the root is still inside it.
    const outside = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
    return { ...s, file: outside ? file : rel.split(sep).join('/') };
  });
  if (p.reference !== null) grade.status.open = openStatus(p.reference, p.source, p.cases!, { sites: conf.sites, siteIds: p.siteIds });
  if (p.reference !== null) grade.status.reference = measureStrength(p.reference, p.cases!, { sites: conf.sites, siteIds: p.siteIds });
  // The line of an exempt site says itself that it gets none.
  const differing = running.filter((id) => differ.has(id) && !exempt(id));
  if (fresh && freshSites.length + differing.length > 0) grade.status.fresh = { seed: opts.freshSeed, count: fresh.inputs.length, sites: freshSites, differ: differing, dropped: fresh.dropped };
  return grade;
}
