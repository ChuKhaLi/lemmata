import { NONE_TO_COMPARE } from '../conformance/schema.js';
import type { CaseFailure, ConformanceStatus, FreshStatus, SiteState } from '../conformance/grade.js';
import { openLine, strengthLine } from '../conformance/reference.js';
import type { Sequence, SequenceFailure } from '../conformance/sequence.js';
import { ASSUMPTION, type Color, type RuleStatus } from '../grade/grade.js';
import type { WitnessMode } from '../config.js';
import type { UnreachedPlace } from '../evidence/survivors.js';
import type { Cheat } from '../evidence/cheats.js';
import type { End } from '../proof/execute.js';
import { linkRel } from '../proof/link.js';
import type { ProofStatus } from '../proof/verify.js';
import { normalizeFindingText } from '../evidence/findings.js';
import { CRITICALITIES, type Level, type Rule, type RuleSet, type SupersededBy } from '../rules/schema.js';
import { MAIN_SUITE } from '../suites.js';

/**
 * Meta-mode line, exactly as in the CLI summary and the report header. Every host credits a record to the stack
 * caller the sink accepted (the running evidence file); meta mode (Workers pool, ng test) skips the fast-check
 * identity check (`fcIdentity: false`). File mode prints no witness line.
 */
export const META_WITNESS_LINE = 'witness: meta (attributed by stack caller; fast-check identity not checked)';

/**
 * Line for a non-main suite whose rules are in the report: its evidence is witnessed in meta mode; an unguarded
 * (angular) suite also runs without the runtime import guard.
 */
export const suiteWitnessLine = (suite: string, guarded: boolean): string =>
  guarded ? `${suite} suite: witness meta` : `${suite} suite: witness meta, no runtime import guard`;

const LEVELS: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];
const COLOR_ORDER: Record<Color, number> = { red: 0, yellow: 1, green: 2, assumed: 3 };
const LABEL: Record<Color, string> = { red: '🔴 red', yellow: '🟡 yellow', green: '🟢 green', assumed: '⚪ assumed' };

const MAX_SURVIVOR_LINES = 30;

const BS =String.fromCharCode(92); // a real backslash

/** Make repo-derived text safe inside a markdown table cell / single line. */
export const esc = (s: string): string =>
  s
    .replace(/\r\n|\r|\n/g, ' ')
    .replaceAll(BS, BS + BS)
    .replaceAll('|', BS + '|')
    .replaceAll('`', BS + '`')
    .replaceAll('<', '&lt;');

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A cheat with its place: `cheat <code> at <file>:<line>`, plus ` — <line text>` when the scan kept it. */
export const cheatLine = (c: Cheat): string => {
  const text = c.text === undefined ? '' : normalizeFindingText(c.text);
  return `cheat ${c.code} at ${c.file}:${c.line}${text === '' ? '' : ` — ${text}`}`;
};

/** Cheats in file then line order. */
export const byPlace = (a: Cheat, b: Cheat): number => cmp(a.file, b.file) || a.line - b.line || cmp(a.code, b.code);

function count(statuses: RuleStatus[]): Record<Color, number> {
  const c: Record<Color, number> = { red: 0, yellow: 0, green: 0, assumed: 0 };
  for (const s of statuses) c[s.color]++;
  return c;
}

/** `sites n/m`: the rule's registered sites that conform, out of all of them (a site only a case names is not one). */
function sitesNote(s: RuleStatus, registered: readonly string[] | undefined): string {
  const c = s.conformance;
  if (!c) return '';
  const own = registered === undefined ? c.sites : c.sites.filter((x) => registered.includes(x.site));
  const passing = own.filter((x) => x.state === 'ok');
  // lemmata did not see a self-reported site run: a pass resting on one must say so where the pass is shown.
  const reported = passing.filter((x) => x.via === 'reported').length;
  return ` · sites ${passing.length}/${registered?.length ?? own.length}${reported > 0 ? ` (${reported} self-reported)` : ''}`;
}

function levelCell(s: RuleStatus, registered: readonly string[] | undefined): string {
  // No TypeScript evidence: lemmata has no witness or mutation there, so no level to show.
  if (s.conformance?.conformanceOnly) return `conformance / ${s.rule.target_level}${sitesNote(s, registered)}`;
  const base = `${s.achieved} / ${s.rule.target_level}${s.proof?.state === 'proved' && s.achieved !== 'L4' ? ' · proved' : ''}`;
  // Level reached but not accepted (lock problem, cheat): must not read as a pass.
  const reached = LEVELS.indexOf(s.achieved) >= LEVELS.indexOf(s.rule.target_level);
  return (s.color !== 'green' && reached ? `${base} (not accepted)` : base) + sitesNote(s, registered);
}

const MAX_CONFORMANCE_FAILURES = 10;
const MAX_UNCAUGHT = 5;
const MAX_JSON = 120;
const json = (v: unknown): string => {
  const t = JSON.stringify(v) ?? 'undefined';
  return t.length > MAX_JSON ? t.slice(0, MAX_JSON) + '...' : t;
};

/** `- api — ok (lemmata ran, commit abc)`; a `ran` result's temp file is gone, so only a reported file is named. */
function siteLine(x: SiteState): string {
  const how = [
    ...(x.via === 'ran' ? ['lemmata ran'] : x.via === 'reported' ? [x.file === undefined ? 'self-reported' : `self-reported ${x.file}`] : []),
    ...(x.commit !== undefined ? [`commit ${x.commit}`] : []),
    ...(x.ageDays !== undefined ? [`${x.ageDays}d ago`] : []),
  ];
  return `- ${esc(x.site)} — ${x.state}${how.length > 0 ? ` (${esc(how.join(', '))})` : ''}${x.detail !== undefined ? `: ${esc(x.detail)}` : ''}${x.noGenerated !== undefined ? `; ${x.noGenerated === NONE_TO_COMPARE ? 'generated inputs show nothing' : 'no generated inputs'}, examples only: ${esc(x.noGenerated)}` : ''}`;
}

const expectedText = (e: CaseFailure['expected']): string => {
  if (e === undefined) return '(probe)';
  if (typeof e === 'string') return e;
  const v = e as { value: unknown; tolerance?: number };
  return `value ${json(v.value)}${v.tolerance !== undefined ? ` ± ${v.tolerance}` : ''}`;
};

const gotText = (line: unknown): string => {
  if (line === null || typeof line !== 'object') return 'no result';
  const l = line as { outcome?: string; value?: unknown; error?: string };
  if (l.error !== undefined) return `error ${l.error}`;
  return l.outcome === 'value' ? ('value' in l ? `value ${json(l.value)}` : 'value (none)') : String(l.outcome);
};

const cut = (s: string): string => (s.length > MAX_JSON ? `${s.slice(0, MAX_JSON)}...` : s);
/** What an answer says at a step. */
const saidAt = (line: unknown, i: number): string => {
  const { steps } = (line as { value: { steps: unknown[] } }).value;
  if (i >= steps.length) return 'no answer';
  return typeof steps[i] === 'string' ? cut(steps[i] as string) : `${json(steps[i])} (not a text)`;
};
const endOf = (line: unknown): unknown => (line as { value: { end: unknown } }).value.end;
const KEEP_IT = 'new input; add it as an example to keep it';

const openText = (f: CaseFailure): string => (f.asks === undefined ? '' : ` (the spec leaves this open: ${cut(f.asks)})`);
/** A failing sequence, told step by step up to where the first site went another way: what comes after follows from it. */
function sequenceLines(f: CaseFailure, d: SequenceFailure, show: (s: string) => string): string[] {
  const { start, steps } = f.input as Sequence;
  const broken = Object.entries(d.broken);
  const sites = Object.entries(f.bySite).filter(([s]) => !Object.hasOwn(d.broken, s));
  const all = (say: (line: unknown) => string): string => sites.map(([s, l]) => `${s}: ${say(l)}`).join('; ');
  const differs = d.step !== null || d.end.length > 0;
  const what = !differs
    ? `no answer to compare from ${broken.map(([s]) => s).join(', ')}`
    : d.step === null
      ? `only the end differs${d.end.join() === 'end' ? '' : ` (${cut(d.end.join(', '))})`}`
      : d.step >= steps.length ? `more answers than the ${steps.length} steps` : `differs at step ${d.step + 1} of ${steps.length}`;
  const out = [`- ${show(`${f.caseId}${openText(f)} — ${what} — start ${json(start)}`)}`];
  if (differs) {
    const line = (i: number, rest: string): string => `  ${i + 1}. ${show(`${i < steps.length ? json(steps[i]) : '(no such step)'}${rest}`)}`;
    for (let i = 0; i < Math.min(d.step ?? steps.length, steps.length); i++) out.push(line(i, f.expected === undefined ? '' : ` — ${saidAt(f.expected, i)}`));
    if (d.step !== null) out.push(line(d.step, `${f.expected === undefined || d.step >= steps.length ? '' : ` — expected ${saidAt(f.expected, d.step)}`} — ${all((l) => saidAt(l, d.step!))}`));
    else out.push(`  - ${show(`end:${f.expected === undefined ? '' : ` expected ${json(endOf(f.expected))} —`} ${all((l) => json(endOf(l)))}`)}`);
  }
  return [...out, ...broken.map(([s, why]) => `  - ${show(`${s}: ${cut(why)}`)}`), ...(f.fresh ? [`  (${KEEP_IT})`] : [])];
}

/** `Fresh inputs: 20 at api (seed 7); none at web, where an example says ...` */
function freshLine(f: FreshStatus): string {
  const some = f.sites.length > 0 ? [`${f.count} at ${f.sites.join(', ')} (seed ${f.seed})`] : [];
  const none = f.differ.length > 0 ? [`none at ${f.differ.join(', ')}: an example says the rule differs there or does not apply`] : [];
  const dropped = f.dropped.length > 0 ? [`some inputs were left out: ${f.dropped[0]}`] : [];
  return `Fresh inputs: ${[...some, ...none, ...dropped].join('; ')}`;
}

/**
 * The failing cases, one item each. show: how text gets onto the page (default: escaped for markdown). say: name the
 * expected outcome as such, where no heading does.
 */
export function failureLines(failures: CaseFailure[], opts: { show?: (s: string) => string; say?: true } = {}): string[] {
  const show = opts.show ?? esc;
  const lines: string[] = [];
  for (const f of failures.slice(0, MAX_CONFORMANCE_FAILURES)) {
    if (f.sequence) {
      lines.push(...sequenceLines(f, f.sequence, show));
      continue;
    }
    const expected = opts.say && f.expected !== undefined ? 'expected ' : '';
    const got = Object.entries(f.bySite).map(([site, line]) => `${site}: ${gotText(line)}`);
    lines.push(`- ${show(`${f.caseId}${openText(f)} — ${json(f.input)} — ${expected}${expectedText(f.expected)} — ${got.join('; ')}${f.fresh ? ` (${KEEP_IT})` : ''}`)}`);
  }
  if (failures.length > MAX_CONFORMANCE_FAILURES) lines.push(`… and ${failures.length - MAX_CONFORMANCE_FAILURES} more failing cases`);
  return lines;
}

function conformanceLines(c: ConformanceStatus): string[] {
  const lines = ['', 'Conformance:', '', ...c.sites.map(siteLine)];
  if (c.reference) {
    const { missed } = c.reference;
    lines.push('', esc(`Reference function: ${strengthLine(c.reference)}`));
    if (c.reference.probes) lines.push('', esc(c.reference.probes.replace(/^p/, 'P')));
    if (missed.length > 0) lines.push('', 'No case catches:', '', ...missed.slice(0, MAX_UNCAUGHT).map((m) => `- ${esc(`line ${m.line}: ${m.from} → ${m.to}; an input that shows it${m.outside ? ', beyond what the generators make' : ''}: ${json(m.input)}`)}`));
    if (missed.length > MAX_UNCAUGHT) lines.push(`… and ${missed.length - MAX_UNCAUGHT} more`);
  }
  if (c.open && c.open.points > 0) lines.push('', esc(openLine(c.open)));
  if (c.fresh) lines.push('', esc(freshLine(c.fresh)));
  if (c.failures.length > 0) lines.push('');
  lines.push(...failureLines(c.failures));
  return lines;
}

/** The error a link did not turn into an outcome; null for an outcome, and for a crash, which never is one. */
export function unnamedError(end: End): string | null {
  if (!('error' in end) || /^(TypeError|ReferenceError)\b/.test(end.error)) return null;
  return end.error.split(':')[0]!;
}

const MAX_FAILED_CASES = 10;
/** What came of the proof. The range is always there: "proved" says nothing without it. */
export function proofLines(id: string, p: ProofStatus, opts: { checked: boolean } = { checked: true }): string[] {
  const fn = p.fn ? `${p.fn.name} (${p.fn.file})` : 'the linked function';
  const lines: string[] = [];
  const found = p.proof;
  if (found?.result === 'proved') {
    const missing = [
      ...(p.missingFields.length > 0 ? [`a missing field is not covered: ${p.missingFields.join(', ')}`] : []),
      ...(p.missingNulls.length > 0 ? [`null is not covered: ${p.missingNulls.join(', ')}`] : []),
    ];
    lines.push('', esc(`Proof: ${fn} = the reference, for every input with:`), '', ...[...p.range, ...missing].map((l) => `- ${esc(l)}`), '', esc(`Outcomes reached: ${found.outcomes.join(', ')} · ${found.paths} path${found.paths === 1 ? '' : 's'}`));
  } else if (found?.result === 'wrong') {
    lines.push('', esc(`Proof: ${fn} differs from the reference`), '', `- ${esc(`input ${json(found.input)} · code: ${gotText(found.code)} · reference: ${gotText(found.reference)}${opts.checked ? ' (confirmed by running the code)' : ''}`)}`);
    const thrown = unnamedError(found.code);
    if (thrown !== null) lines.push(esc(`- the code threw ${thrown}, which the link hands on: if that is the right answer here, name the error in ${linkRel(id, 'locked')}`));
    if (p.example) {
      lines.push(`- check the expected outcome against the spec, then add to ${linkRel(id, 'locked').replace(/link\.ts$/, 'cases.json')}:`, '', '```json', `{ "id": ${JSON.stringify(p.example.id)}, "input": ${JSON.stringify(p.example.input)}, "expect": ${JSON.stringify(p.example.expect)} }`, '```');
    }
  } else if (p.why === 'suite') lines.push('', 'Proof not run: only rules of a main suite that runs in Node can be proved');
  else lines.push('', esc(`${p.why !== undefined && p.state === 'unavailable' ? 'Proof not run' : 'Not proved'}: ${p.why ?? 'no reason given'}`));
  const failed = found?.failedCases ?? [];
  if (failed.length > 0) lines.push('', 'Locked cases the code fails:', '', ...failed.slice(0, MAX_FAILED_CASES).map((c) => `- ${esc(`${c.id} — ${json(c.input)} — expected ${expectedText(c.expect)} — code: ${gotText(c.got)}`)}`));
  if (failed.length > MAX_FAILED_CASES) lines.push(`… and ${failed.length - MAX_FAILED_CASES} more`);
  return lines;
}

const MAX_UNREACHED = 10;
/** `src/refund.ts:3 (clampRefund), src/refund.ts:9 (fee)` */
const unreachedText = (places: UnreachedPlace[]): string =>
  places.slice(0, MAX_UNREACHED).map((p) => `${p.file}:${p.line} (${p.function})`).join(', ') + (places.length > MAX_UNREACHED ? ` and ${places.length - MAX_UNREACHED} more` : '');

const DASH = '—';
/** The first failure message of a failing test, on one line and clipped, so a red rule shows why without a re-run. */
const FAILURE_NOTE_MAX = 200;
const failureNote = (t: { status: string; message?: string }): string => {
  if (t.status !== 'fail' || !t.message) return '';
  const one = t.message.replace(/\s+/g, ' ').trim();
  return `: ${esc(one.length > FAILURE_NOTE_MAX ? one.slice(0, FAILURE_NOTE_MAX) + '...' : one)}`;
};
const propertyCell = (s: RuleStatus): string => (s.property ? `${s.property.numRuns}/${s.property.numSkips}` : DASH);
const mutationCell = (s: RuleStatus): string =>
  s.mutation
    ? `${s.mutation.killed}/${s.mutation.covered} (${s.mutation.score.toFixed(2)})` +
      (s.mutation.scope
        ? s.mutation.whole
          ? ` scoped · whole ${s.mutation.whole.killed}/${s.mutation.whole.covered} (${s.mutation.whole.score.toFixed(2)})`
          : ' scoped'
        : '') +
      (s.mutation.targets === undefined ? '' : ` · ${s.mutation.targets} file${s.mutation.targets === 1 ? '' : 's'}`) +
      (s.mutation.cached ? ' (cached)' : '')
    : DASH;

/** `- R-x (external-contract, money) — <statement> — <file>:<line>`, then any reason besides the assumption itself. */
function assumptionLine(s: RuleStatus): string {
  const { id, kind, criticality, statement, source } = s.rule;
  const others = s.reasons.filter((r) => r !== ASSUMPTION);
  return `- ${esc(`${id} (${kind}, ${criticality}) — ${statement} — ${source.file}:${source.line}${others.length > 0 ? ` — ${others.join('; ')}` : ''}`)}`;
}

/**
 * reliesOn: what the result took on trust, one line each (see `reliesOn` in relies.ts).
 * guardedSuites: names of the non-main suites that run under the import guard (runner: vitest).
 * superseded: the set's rules that newer rules replace; not graded, listed under `## Superseded`.
 */
export function renderMarkdown(
  set: RuleSet,
  statuses: RuleStatus[],
  opts: {
    witness?: WitnessMode;
    guardedSuites?: ReadonlySet<string>;
    superseded?: { rule: Rule; by: SupersededBy }[];
    /** config.conformance.rules: each rule's registered sites, the only ones `sites n/m` counts. */
    conformanceRules?: Record<string, string[]>;
    reliesOn?: readonly string[];
  } = {},
): string {
  const registered = (id: string): string[] | undefined =>
    opts.conformanceRules && Object.hasOwn(opts.conformanceRules, id) ? opts.conformanceRules[id] : undefined;
  const c = count(statuses);
  // Never in the table of graded rules: an assumption must not read as a checked one.
  const assumed = statuses.filter((s) => s.color === 'assumed').sort((a, b) => cmp(a.rule.id, b.rule.id));
  const sorted = statuses.filter((s) => s.color !== 'assumed').sort(
    (a, b) => COLOR_ORDER[a.color] - COLOR_ORDER[b.color] || cmp(a.rule.id, b.rule.id),
  );
  // A Suite column only when some rule runs outside main, so single-suite reports stay as they were.
  const others = [...new Set(statuses.map((s) => s.rule.suite ?? MAIN_SUITE).filter((n) => n !== MAIN_SUITE))].sort(cmp);
  const bySuite = others.length > 0;
  const lines: string[] = [
    `# lemmata — ${esc(set.specId)}`,
    '',
    `🔴 ${c.red} · 🟡 ${c.yellow} · 🟢 ${c.green}${c.assumed > 0 ? ` · ⚪ ${c.assumed} assumed` : ''}`,
    '',
    ...(opts.witness === 'meta' ? [META_WITNESS_LINE, ''] : []),
    ...(bySuite ? [...others.map((n) => esc(suiteWitnessLine(n, opts.guardedSuites?.has(n) === true))), ''] : []),
    `| Rule |${bySuite ? ' Suite |' : ''} Kind | Criticality | Achieved / Target | Property | Mutation | Status | Reasons |`,
    `| --- |${bySuite ? ' --- |' : ''} --- | --- | --- | --- | --- | --- | --- |`,
  ];
  for (const s of sorted) {
    const suiteCell = bySuite ? ` ${esc(s.rule.suite ?? MAIN_SUITE)} |` : '';
    lines.push(
      `| ${esc(s.rule.id)} |${suiteCell} ${esc(s.rule.kind)} | ${esc(s.rule.criticality)} | ${esc(levelCell(s, registered(s.rule.id)))} | ${propertyCell(s)} | ${mutationCell(s)} | ${LABEL[s.color]} | ${esc(s.reasons.join('; '))} |`,
    );
  }
  for (const s of sorted) {
    const cheats = s.cheats ?? [];
    // A green rule's sites are still listed: a self-reported result must say so even when it conforms.
    const evidence = s.color !== 'green' && (s.tests.length > 0 || cheats.length > 0);
    // Shown for a green rule too: that is where a branch no test took matters most.
    const unreached = s.mutation?.unreached ?? [];
    if (!evidence && !s.conformance && !s.proof && unreached.length === 0) continue;
    lines.push('', `### ${esc(s.rule.id)} — ${esc(s.rule.statement)}`);
    if (s.proof) lines.push(...proofLines(s.rule.id, s.proof));
    if (s.fewMutants && s.mutation) {
      const n = s.mutation.covered;
      const { minimum, not } = s.fewMutants;
      lines.push('', esc(not === undefined ? `${n} mutant${n === 1 ? ', killed' : 's, all killed'}: fewer than ${minimum}, which the proof makes up for` : `The proof does not make up for having ${n} mutant${n === 1 ? '' : 's'} (the minimum is ${minimum}): ${not}`));
    }
    if (s.conformance) lines.push(...conformanceLines(s.conformance));
    if (unreached.length > 0) lines.push('', esc(`Not reached by this rule's tests: ${unreachedText(unreached)}`));
    if (!evidence) continue;
    lines.push('');
    for (const t of s.tests) lines.push(`- ${esc(t.file)} — ${esc(t.name)} — ${t.status}${failureNote(t)}`);
    for (const l of new Set([...cheats].sort(byPlace).map(cheatLine))) lines.push(`- ${esc(l)}`);
    const survivors = s.mutation?.survivors;
    if (survivors && survivors.length > 0) {
      lines.push('', `Surviving mutants (${survivors.length}):`, '');
      for (const v of survivors.slice(0, MAX_SURVIVOR_LINES)) {
        lines.push(
          `- ${esc(v.file)}:${v.line} ${esc(v.function)} — ${esc(v.mutator)}: \`${esc(v.original)}\` → \`${esc(v.replacement)}\` (${esc(v.why)})`,
        );
      }
      if (survivors.length > MAX_SURVIVOR_LINES) {
        lines.push(
          `… and ${survivors.length - MAX_SURVIVOR_LINES} more (all in the mutation cache; lemmata evidence --rule ${esc(s.rule.id)} --survivors)`,
        );
      }
    }
    // Shown even when every survivor is outside the scope, so a scoped rule's left-out survivors are never silent.
    if (s.mutation?.outOfScope) {
      if (!survivors || survivors.length === 0) lines.push('');
      lines.push(`+ ${s.mutation.outOfScope} outside the rule's scope`);
    }
  }
  if (assumed.length > 0) lines.push('', '## Assumptions (not checked)', '', ...assumed.map(assumptionLine));
  const relied = opts.reliesOn ?? [];
  if (relied.length > 0) lines.push('', '## This result also relies on', '', ...relied.map((l) => `- ${esc(l)}`));
  const superseded = [...(opts.superseded ?? [])].sort((a, b) => cmp(a.rule.id, b.rule.id));
  if (superseded.length > 0) {
    lines.push('', '## Superseded', '');
    for (const { rule, by } of superseded) {
      lines.push(`- ${esc(rule.id)} — superseded by ${esc(by.rules.join(', '))}: ${esc(by.reason)}`);
    }
  }
  return lines.join('\n') + '\n';
}

/** ` (3 rules assumed, not checked: 1 money, 2 normal)`: an OK that rests on assumptions says so on the same line. */
function assumedNote(statuses: readonly RuleStatus[]): string {
  const assumed = statuses.filter((s) => s.color === 'assumed');
  if (assumed.length === 0) return '';
  const by = CRITICALITIES.map((k) => [k, assumed.filter((s) => s.rule.criticality === k).length] as const).filter(([, n]) => n > 0);
  return ` (${assumed.length} rule${assumed.length === 1 ? '' : 's'} assumed, not checked: ${by.map(([k, n]) => `${n} ${k}`).join(', ')})`;
}

/**
 * superseded: how many of the set's rules newer rules replace (shown only when there are any).
 * blocking: run-wide problems that block on their own, even when no rule is graded red (e.g. a broken lock).
 */
export function renderSummary(
  all: { set: RuleSet; statuses: RuleStatus[]; superseded?: number }[],
  opts: { blocking?: string[] } = {},
): string {
  const lines = all.map(({ set, statuses, superseded = 0 }) => {
    const c = count(statuses);
    return `${esc(set.specId)}: 🔴 ${c.red} 🟡 ${c.yellow} 🟢 ${c.green}${c.assumed > 0 ? ` ⚪ ${c.assumed} assumed` : ''}${superseded > 0 ? ` · ${superseded} superseded` : ''}`;
  });
  const withSites = all.flatMap(({ statuses }) => statuses.filter((s) => s.conformance !== undefined));
  if (withSites.length > 0) {
    const failing = withSites.filter((s) => s.reasons.some((r) => r.startsWith('conformance-'))).length;
    const reported = withSites.flatMap((s) => s.conformance!.sites).filter((x) => x.state === 'ok' && x.via === 'reported').length;
    const reportedNote = reported > 0 ? `, ${reported} passing site${reported === 1 ? '' : 's'} self-reported` : '';
    const seed = withSites.find((s) => s.reasons.some((r) => r.startsWith('conformance-fresh:')))?.conformance?.fresh?.seed;
    lines.push(`conformance: ${withSites.length} rule${withSites.length === 1 ? '' : 's'}, ${failing} failing${reportedNote}`);
    if (seed !== undefined) lines.push(`fresh conformance inputs found a difference; the same inputs again: lemmata verify --fresh-seed ${seed}`);
  }
  const proofs = all.flatMap(({ statuses }) => statuses.flatMap((s) => (s.proof ? [s.proof] : [])));
  if (proofs.length > 0) {
    const n = (state: ProofStatus['state']): number => proofs.filter((p) => p.state === state).length;
    const why = [...new Set(proofs.flatMap((p) => (p.state === 'unavailable' && p.why !== undefined && p.why !== 'suite' ? [p.why] : [])))];
    const parts = ([['proved', 'proved'], ['wrong', 'wrong'], ['unproved', 'not proved'], ['unavailable', 'not run']] as const).filter(([state]) => n(state) > 0).map(([state, word]) => `${n(state)} ${word}`);
    lines.push(`proofs: ${parts.join(', ')}${why.length > 0 ? ` (${why.join('; ')})` : ''}`);
  }
  const blocking = opts.blocking ?? [];
  lines.push(...blocking);
  const blocked = blocking.length > 0 || all.some(({ statuses }) => statuses.some((s) => s.color === 'red'));
  lines.push(blocked ? 'BLOCKED' : `OK${assumedNote(all.flatMap(({ statuses }) => statuses))}`);
  return lines.join('\n') + '\n';
}
