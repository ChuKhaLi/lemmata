import type { Config, Site } from '../config.js';
import type { Color, RuleStatus } from '../grade/grade.js';
import type { SiteResult } from './collect.js';
import { normaliseOutcome, ranAtMs, type ResultFile } from './results.js';
import type { FreshInput, Strength } from './reference.js';
import { leftAlone, NONE_TO_COMPARE, noGenerated, openCases, type CaseFile, type Expected } from './schema.js';
import { brokenLine, failureOf, firstDifference, noAnswer, sameSequence, type SequenceFailure } from './sequence.js';
import { canonicalJson } from './store.js';

export type SiteState = {
  site: string;
  /** no-cases: the result is current but no example reaches the site, so nothing showed it conforms. */
  state: 'ok' | 'missing' | 'stale' | 'old' | 'error' | 'failing' | 'no-cases';
  via?: 'ran' | 'reported';
  commit?: string;
  ageDays?: number;
  detail?: string;
  /** A self-reported result's file, relative to the repo root when inside it (set by verify, not the grader). */
  file?: string;
  /** Why the site gets no generated inputs, so that its examples alone check it. */
  noGenerated?: string;
};
/** bySite: what each applicable site returned (its result line without the case id; null when it gave none). */
/** fresh: an input drawn for this run only. */
/** asks: the open point of the spec this input is there for. */
export type CaseFailure = { caseId: string; asks?: string; input: unknown; expected?: unknown; bySite: Record<string, unknown>; fresh?: true; /** For a sequence: where the first of these sites goes another way. */ sequence?: SequenceFailure };
/** differ: `run` sites left out, since some example says they differ or cannot take it. dropped: see `freshInputs`. */
export type FreshStatus = { seed: number; count: number; sites: string[]; differ: string[]; dropped: string[] };
/** conformanceOnly: the rule has no TypeScript evidence, so its sites alone decide its color. */
/** reference: how many planted mistakes the cases catch; absent when the rule has no reference function. */
export type ConformanceStatus = { sites: SiteState[]; failures: CaseFailure[]; conformanceOnly: boolean; reference?: Strength; fresh?: FreshStatus; open?: OpenStatus };
/** Points the reference marks as open in the spec; tried: those with an input on which some site would show the other reading. */
export type OpenStatus = { points: number; tried: number };
/**
 * asked, wrong: cases with an expected outcome. The rest are generated inputs without one, where sites can only be
 * compared: alike or unlike the others that answered, unanswered (an error counts, also when every site errs), or alone,
 * which no other answer was there to check.
 */
export type SiteTally = { asked: number; wrong: number; alike: number; unlike: number; unanswered: number; alone: number };
/** tally: per site whose cases were checked; every case counts, also those the reasons and failures leave out. */
export type ConformanceGrade = { reasons: string[]; status: Omit<ConformanceStatus, 'conformanceOnly'>; tally: Record<string, SiteTally> };

export type GradeConformanceInput = {
  cases: CaseFile | null;
  casesHash: string | null;
  sites: Record<string, Site>;
  siteIds: string[];
  results: SiteResult[];
  now: number;
  maxReportAgeDays: number;
  /**
   * For a rule with a reference function: its answer (`reject:late`) on each example that says only `reject`. A site
   * giving that same answer passes the example, or no site could pass both it and the probes. Any other code is wrong.
   */
  finer?: ReadonlyMap<string, string>;
  /** This run's fresh inputs with the reference's answers, and the sites that got them. */
  fresh?: { inputs: readonly FreshInput[]; sites: string[] };
};

const DAY_MS = 86_400_000;
/** A rule with many wrong cases would bury the rest of the report; the failures list keeps the detail. */
const MAX_CASE_REASONS = 20;
const MAX_FAILURES = 50;
/** Clocks on CI runners drift; a ranAt further ahead than this was not written by a sane clock. */
const MAX_CLOCK_SKEW_MS = DAY_MS;

type Line = ResultFile['results'][number];

const shown = (line: Line | undefined): unknown => {
  if (line === undefined) return null;
  const { case: _, ...rest } = line;
  return rest;
};

/** Numbers within tolerance (when given) count as equal, at any depth; everything else compares as canonical JSON. */
export function sameValue(a: unknown, b: unknown, tolerance: number | undefined): boolean {
  if (tolerance === undefined) return canonicalJson(a) === canonicalJson(b);
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= tolerance;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i], tolerance));
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const keys = Object.keys(a).sort();
    return canonicalJson(keys) === canonicalJson(Object.keys(b).sort()) && keys.every((k) => sameValue(a[k], b[k], tolerance));
  }
  return canonicalJson(a) === canonicalJson(b);
}

/** Pure. Checks each site's result against the locked cases' expected outcomes and, for probes, against each other. */
export function gradeConformance(input: GradeConformanceInput): ConformanceGrade {
  const { cases, casesHash, sites, siteIds, now, maxReportAgeDays } = input;
  const siteReasons: string[] = [];
  const caseReasons: string[] = [];
  const failures: CaseFailure[] = [];
  const states: SiteState[] = [];
  // Sites whose result is current: only these have their cases checked.
  const checked = new Map<string, ResultFile>();

  for (const id of siteIds) {
    const r = input.results.find((x) => x.site === id);
    if (r === undefined) {
      states.push({ site: id, state: 'missing', detail: 'no result' });
      siteReasons.push(`conformance-missing:${id}`);
      continue;
    }
    if ('problem' in r) {
      states.push({ site: id, state: r.problem, detail: r.detail });
      siteReasons.push(`conformance-${r.problem}:${id}`);
      continue;
    }
    const file = r.result;
    const base: SiteState = { site: id, state: 'ok', via: r.via, ...(file.commit !== undefined ? { commit: file.commit } : {}) };
    // A `ran` result is fresh by construction; only a self-reported one can be left behind by its CI.
    const age = now - ranAtMs(file);
    if (r.via === 'reported') base.ageDays = Math.max(0, Math.floor(age / DAY_MS));
    if (file.site !== id) {
      states.push({ ...base, state: 'error', detail: `result is for site ${file.site}` });
      siteReasons.push(`conformance-error:${id}`);
    } else if (r.via === 'reported' && age < -MAX_CLOCK_SKEW_MS) {
      // A future ranAt would keep a self-reported result from ever going old.
      states.push({ ...base, state: 'error', detail: 'ranAt is in the future' });
      siteReasons.push(`conformance-error:${id}`);
    } else if (cases === null) {
      states.push(base);
    } else if (file.casesHash !== casesHash) {
      // The locked hash is what a self-reported site's CI must write; a sha256 is 64 characters, a longer value is junk.
      states.push({ ...base, state: 'stale', detail: `ran cases ${file.casesHash.slice(0, 64)}; the locked cases are ${casesHash}` });
      siteReasons.push(`conformance-stale:${id}`);
    } else if (r.via === 'reported' && age > maxReportAgeDays * DAY_MS) {
      states.push({ ...base, state: 'old' });
      siteReasons.push(`conformance-old:${id}`);
    } else if (input.fresh && input.fresh.inputs.length > 0 && input.fresh.sites.includes(id) && !file.results.some((l) => input.fresh!.inputs.some((f) => f.id === l.case))) {
      // Its code was never asked: a harness that opens the locked file by its path does not know them.
      states.push({ ...base, state: 'error', detail: 'it answered none of the fresh inputs: the harness must read the file named by {cases} / LEMMATA_CASES' });
      siteReasons.push(`conformance-error:${id}`);
    } else {
      states.push(base);
      checked.set(id, file);
    }
  }

  if (cases === null || siteIds.length === 0) {
    const noCases = (s: SiteState): SiteState => (s.state === 'ok' ? { ...s, state: 'no-cases', detail: cases === null ? 'no locked cases' : 'no example applies to this site' } : s);
    return { reasons: [...siteReasons, 'conformance-no-cases'], status: { sites: states.map(noCases), failures: [] }, tally: {} };
  }

  // A case naming a site the rule does not have is a typo or a removed site: its scoping would silently mean nothing.
  const unknown = new Map<string, string>();
  for (const c of [...cases.examples, ...(cases.probeInputs ?? [])]) {
    const named = [...(c.sites ?? []), ...Object.keys(('notApplicable' in c ? c.notApplicable : undefined) ?? {})];
    for (const s of named) if (!siteIds.includes(s) && !unknown.has(s)) unknown.set(s, c.id);
  }
  for (const s of Object.keys(cases.probes?.notApplicable ?? {})) {
    if (siteIds.includes(s) || unknown.has(s)) continue;
    states.push({ site: s, state: 'error', detail: `probes.notApplicable names unknown site ${s}` });
    siteReasons.push(`conformance-error:${s}`);
  }
  for (const [s, caseId] of unknown) {
    states.push({ site: s, state: 'error', detail: `case ${caseId} names unknown site ${s}` });
    siteReasons.push(`conformance-error:${s}`);
  }

  // Examples are the only oracle: a site no example reaches (or a rule with probes only) would be green comparing
  // nothing, or only agreeing with other sites on what may be the same mistake.
  const scoped = (only: string[] | undefined, notApplicable: Record<string, string> | undefined, s: string): boolean =>
    (only === undefined || only.includes(s)) && !(notApplicable && Object.hasOwn(notApplicable, s));
  const unreached = siteIds.filter((s) => !cases.examples.some((ex) => scoped(ex.sites, ex.notApplicable, s)));
  if (unreached.length > 0) siteReasons.push('conformance-no-cases');
  for (const st of states) {
    if (unreached.includes(st.site) && st.state === 'ok') Object.assign(st, { state: 'no-cases', detail: 'no example applies to this site' });
  }

  const alone = leftAlone(cases, siteIds, (cases.probeInputs ?? []).some((p) => p.expect !== undefined));
  for (const st of states) {
    const why = !siteIds.includes(st.site) ? undefined : st.site === alone ? NONE_TO_COMPARE : noGenerated(cases, st.site);
    if (why !== undefined) st.noGenerated = why;
  }

  const failing = new Set<string>();
  const counts = new Map<string, SiteTally>([...checked.keys()].map((s) => [s, { asked: 0, wrong: 0, alike: 0, unlike: 0, unanswered: 0, alone: 0 }]));
  // Each site's lines by case id, built once: a rule may have up to a thousand probes and several sites.
  const linesBySite = new Map([...checked].map(([site, file]) => [site, new Map(file.results.map((l) => [l.case, l]))]));
  const lineOf = (site: string, caseId: string): Line | undefined => linesBySite.get(site)!.get(caseId);
  const outcome = (site: string, line: Line): string =>
    line.error !== undefined ? `error:${line.error}` : normaliseOutcome(line.outcome!, sites[site]?.outcomeMap);
  /** Sequences: the sites whose line has no steps to compare, and why. */
  const brokenAt = (at: string[], caseId: string): Record<string, string> => Object.fromEntries(at.flatMap((s) => {
    const why = brokenLine(lineOf(s, caseId));
    return why === null ? [] : [[s, why]];
  }));
  const applicable = (only: string[] | undefined, notApplicable: Record<string, string> | undefined): string[] =>
    siteIds.filter((s) => checked.has(s) && scoped(only, notApplicable, s));

  // A probe whose outcome the reference function gave is checked like an example, though it never counts as reaching a
  // site: a person read the examples one by one, and only the function behind the probe.
  const expecting: { id: string; input?: unknown; expect: Expected; sites?: string[]; notApplicable?: Record<string, string> | undefined; fresh?: true }[] = [
    ...cases.examples,
    ...(cases.probeInputs ?? []).flatMap((p) => (p.expect === undefined ? [] : [{ ...p, expect: p.expect, notApplicable: cases.probes?.notApplicable }])),
    ...(input.fresh?.inputs ?? []).map((f) => ({ ...f, sites: input.fresh!.sites, fresh: true as const })),
  ];
  for (const ex of expecting) {
    const at = applicable(ex.sites, ex.notApplicable);
    const wrongAt = at.filter((site) => {
      const line = lineOf(site, ex.id);
      if (line === undefined) return true;
      const got = outcome(site, line);
      if (typeof ex.expect === 'string') {
        const want = normaliseOutcome(ex.expect, sites[site]?.outcomeMap);
        const finer = input.finer?.get(ex.id);
        return got !== want && (finer === undefined || got !== normaliseOutcome(finer, sites[site]?.outcomeMap));
      }
      // A `value` outcome with no value key returned nothing: it matches no expected value, not even null.
      if (got !== 'value' || !('value' in line)) return true;
      const { value, tolerance } = ex.expect;
      const same = (a: unknown, b: unknown): boolean => sameValue(a, b, tolerance);
      return !(cases.stepOutcomes ? sameSequence(line.value, value, [sites[site]?.outcomeMap], same) : same(line.value, value));
    });
    for (const site of at) counts.get(site)!.asked++;
    if (wrongAt.length === 0) continue;
    for (const site of wrongAt) {
      caseReasons.push(`conformance-${ex.fresh ? 'fresh' : 'wrong'}:${site}:${ex.id}`);
      failing.add(site);
      counts.get(site)!.wrong++;
    }
    const { expect } = ex;
    const broken = brokenAt(at, ex.id);
    const parted = cases.stepOutcomes && typeof expect === 'object' ? failureOf(wrongAt.filter((s) => !Object.hasOwn(broken, s)).map((s) => firstDifference(lineOf(s, ex.id)!.value, expect.value, [sites[s]?.outcomeMap], (a, b) => sameValue(a, b, expect.tolerance))), broken) : null;
    failures.push({ caseId: ex.id, input: ex.input, expected: ex.expect, bySite: Object.fromEntries(at.map((s) => [s, shown(lineOf(s, ex.id))])), ...(ex.fresh ? { fresh: true as const } : {}), ...(parted ? { sequence: parted } : {}) });
  }

  for (const probe of cases.probeInputs ?? []) {
    if (probe.expect !== undefined) continue;
    const at = applicable(probe.sites, cases.probes?.notApplicable);
    // An error is no wrong answer here, since two errors agree; anything else that does not answer the steps is one.
    const broken = brokenAt(at, probe.id);
    const missing = at.filter((s) => {
      const line = lineOf(s, probe.id);
      if (line === undefined) return true;
      const why = cases.stepOutcomes && line.error === undefined ? noAnswer(line, probe.input, cases.stepOutcomes, sites[s]?.outcomeMap) : null;
      if (why !== null) broken[s] = why;
      return why !== null;
    });
    for (const site of missing) {
      caseReasons.push(`conformance-wrong:${site}:${probe.id}`);
      failing.add(site);
    }
    const answered = at.filter((s) => !missing.includes(s)).sort();
    const agree = agreement((s) => lineOf(s, probe.id)!, sites, cases.stepOutcomes !== undefined);
    const pair = firstDivergence(answered, agree);
    if (pair !== undefined) {
      caseReasons.push(`conformance-diverge:${pair[0]}/${pair[1]}:${probe.id}`);
      failing.add(pair[0]).add(pair[1]);
    }
    const spoke = answered.filter((s) => lineOf(s, probe.id)!.error === undefined);
    for (const s of at) {
      const others = spoke.filter((o) => o !== s);
      const how = !spoke.includes(s) ? 'unanswered' : others.length === 0 ? 'alone' : others.every((o) => agree(...([s, o].sort() as [string, string]))) ? 'alike' : 'unlike';
      counts.get(s)![how]++;
    }
    if (missing.length > 0 || pair !== undefined) {
      const whole = at.filter((s) => !Object.hasOwn(broken, s));
      const pairs = whole.flatMap((x, i) => whole.slice(i + 1).map((y) => [x, y] as const));
      const parted = cases.stepOutcomes ? failureOf(pairs.map(([x, y]) => firstDifference(lineOf(x, probe.id)!.value, lineOf(y, probe.id)!.value, [sites[x]?.outcomeMap, sites[y]?.outcomeMap], (a, b) => canonicalJson(a) === canonicalJson(b))), broken) : null;
      failures.push({ caseId: probe.id, input: probe.input, bySite: Object.fromEntries(at.map((s) => [s, shown(lineOf(s, probe.id))])), ...(parted ? { sequence: parted } : {}) });
    }
  }

  const asks = new Map(openCases(cases).map((o, i) => [o.id, cases.openPoints![i]!.asks]));
  const capped =
    caseReasons.length > MAX_CASE_REASONS
      ? [...caseReasons.slice(0, MAX_CASE_REASONS), `conformance-more:${caseReasons.length - MAX_CASE_REASONS}`]
      : caseReasons;
  return {
    reasons: [...siteReasons, ...capped],
    status: {
      sites: states.map((s) => (failing.has(s.site) ? { ...s, state: 'failing' as const } : s)),
      failures: failures.slice(0, MAX_FAILURES).map((f) => (asks.has(f.caseId) ? { ...f, asks: asks.get(f.caseId)! } : f)),
    },
    tally: Object.fromEntries(counts),
  };
}

/**
 * Probes have no oracle: two sites agree when their outcomes match after either site's outcomeMap (a site that coarsens
 * `reject:*` to `reject` cannot say more) and values match as canonical JSON, or when both errored (messages differ by
 * stack).
 */
function agreement(line: (s: string) => Line, sites: Record<string, Site>, sequences: boolean): (a: string, b: string) => boolean {
  return (a, b) => {
    const la = line(a);
    const lb = line(b);
    if (la.error !== undefined || lb.error !== undefined) return la.error !== undefined && lb.error !== undefined;
    // A `value` outcome with no value key returned nothing, so there is nothing to agree on.
    if ((la.outcome === 'value' && !('value' in la)) || (lb.outcome === 'value' && !('value' in lb))) return false;
    const coarse = (o: string, first: Site | undefined, second: Site | undefined) =>
      normaliseOutcome(normaliseOutcome(o, first?.outcomeMap), second?.outcomeMap);
    const sameOutcome =
      coarse(la.outcome!, sites[a], sites[b]) === coarse(lb.outcome!, sites[a], sites[b]) ||
      coarse(la.outcome!, sites[b], sites[a]) === coarse(lb.outcome!, sites[b], sites[a]);
    if (!sameOutcome) return false;
    if (la.outcome !== 'value' || lb.outcome !== 'value') return !sequences;
    const same = (x: unknown, y: unknown): boolean => canonicalJson(x) === canonicalJson(y);
    const [ma, mb] = [sites[a]?.outcomeMap, sites[b]?.outcomeMap];
    return sequences ? sameSequence(la.value, lb.value, [ma, mb], same) || sameSequence(la.value, lb.value, [mb, ma], same) : same(la.value, lb.value);
  };
}

function firstDivergence(ids: string[], agree: (a: string, b: string) => boolean): [string, string] | undefined {
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) if (!agree(ids[i]!, ids[j]!)) return [ids[i]!, ids[j]!];
  }
  return undefined;
}

const isConformanceReason = (r: string): boolean => r.startsWith('conformance-');
const COLOR_RANK: Record<Color, number> = { green: 0, assumed: 0, yellow: 1, red: 2 };
const UNREACHABLE_L4 = 'target-unreachable:L4';

/**
 * Merges a rule's conformance grade into its status. A rule with no TypeScript tests is conformance-only: `no-evidence`
 * is expected there, so it is dropped and the sites alone decide, unless something else forced it red.
 */
export function applyConformance(status: RuleStatus, c: ConformanceGrade, config: Config): RuleStatus {
  const conformanceOnly = status.tests.length === 0;
  // Why such a rule is not at L4 is that it has no evidence to build on, which `unreachable` below says.
  const besideThePoint = (r: string): boolean => r === 'no-evidence' || /^proof-(missing|unproved|unavailable)/.test(r);
  const own = status.reasons.filter((r) => !isConformanceReason(r) && !(conformanceOnly && besideThePoint(r)));
  // L4 stands on L3, which needs TypeScript evidence; with no level in the report, the reason says why.
  const unreachable = conformanceOnly && status.rule.target_level === 'L4' ? [UNREACHABLE_L4] : [];
  const reasons = [...new Set([...own, ...unreachable, ...c.reasons])];
  const blocking: Color = config.blockOn.includes(status.rule.criticality) ? 'red' : 'yellow';

  // With no tests every reason gradeRules gives besides no-evidence forces red (lock, cheat, run error, broken file),
  // so a conformance-only rule may start from green only when none is left: fail closed rather than list them here.
  const start: Color = conformanceOnly && own.length === 0 ? (unreachable.length > 0 ? blocking : 'green') : status.color;
  // Never lowers the start color: a rule is green only when its tests (if any) and its sites all are.
  const color = c.reasons.length > 0 && COLOR_RANK[blocking] > COLOR_RANK[start] ? blocking : start;
  return { ...status, color, reasons, conformance: { ...c.status, conformanceOnly } };
}
