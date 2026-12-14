import type { Color, RuleStatus } from '../grade/grade.js';
import type { WitnessMode } from '../config.js';
import type { Cheat } from '../evidence/cheats.js';
import { normalizeFindingText } from '../evidence/findings.js';
import type { Level, Rule, RuleSet, SupersededBy } from '../rules/schema.js';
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
const COLOR_ORDER: Record<Color, number> = { red: 0, yellow: 1, green: 2 };
const LABEL: Record<Color, string> = { red: '🔴 red', yellow: '🟡 yellow', green: '🟢 green' };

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
  const c: Record<Color, number> = { red: 0, yellow: 0, green: 0 };
  for (const s of statuses) c[s.color]++;
  return c;
}

function levelCell(s: RuleStatus): string {
  const base = `${s.achieved} / ${s.rule.target_level}`;
  // Level reached but not accepted (lock problem, cheat): must not read as a pass.
  const reached = LEVELS.indexOf(s.achieved) >= LEVELS.indexOf(s.rule.target_level);
  return s.color !== 'green' && reached ? `${base} (not accepted)` : base;
}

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

/**
 * guardedSuites: names of the non-main suites that run under the import guard (runner: vitest).
 * superseded: the set's rules that newer rules replace; not graded, listed under `## Superseded`.
 */
export function renderMarkdown(
  set: RuleSet,
  statuses: RuleStatus[],
  opts: { witness?: WitnessMode; guardedSuites?: ReadonlySet<string>; superseded?: { rule: Rule; by: SupersededBy }[] } = {},
): string {
  const c = count(statuses);
  const sorted = [...statuses].sort(
    (a, b) => COLOR_ORDER[a.color] - COLOR_ORDER[b.color] || cmp(a.rule.id, b.rule.id),
  );
  // A Suite column only when some rule runs outside main, so single-suite reports stay as they were.
  const others = [...new Set(statuses.map((s) => s.rule.suite ?? MAIN_SUITE).filter((n) => n !== MAIN_SUITE))].sort(cmp);
  const bySuite = others.length > 0;
  const lines: string[] = [
    `# lemmata — ${esc(set.specId)}`,
    '',
    `🔴 ${c.red} · 🟡 ${c.yellow} · 🟢 ${c.green}`,
    '',
    ...(opts.witness === 'meta' ? [META_WITNESS_LINE, ''] : []),
    ...(bySuite ? [...others.map((n) => esc(suiteWitnessLine(n, opts.guardedSuites?.has(n) === true))), ''] : []),
    `| Rule |${bySuite ? ' Suite |' : ''} Kind | Criticality | Achieved / Target | Property | Mutation | Status | Reasons |`,
    `| --- |${bySuite ? ' --- |' : ''} --- | --- | --- | --- | --- | --- | --- |`,
  ];
  for (const s of sorted) {
    const suiteCell = bySuite ? ` ${esc(s.rule.suite ?? MAIN_SUITE)} |` : '';
    lines.push(
      `| ${esc(s.rule.id)} |${suiteCell} ${esc(s.rule.kind)} | ${esc(s.rule.criticality)} | ${levelCell(s)} | ${propertyCell(s)} | ${mutationCell(s)} | ${LABEL[s.color]} | ${esc(s.reasons.join('; '))} |`,
    );
  }
  for (const s of sorted) {
    const cheats = s.cheats ?? [];
    if (s.color === 'green' || (s.tests.length === 0 && cheats.length === 0)) continue;
    lines.push('', `### ${esc(s.rule.id)} — ${esc(s.rule.statement)}`, '');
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
  const superseded = [...(opts.superseded ?? [])].sort((a, b) => cmp(a.rule.id, b.rule.id));
  if (superseded.length > 0) {
    lines.push('', '## Superseded', '');
    for (const { rule, by } of superseded) {
      lines.push(`- ${esc(rule.id)} — superseded by ${esc(by.rules.join(', '))}: ${esc(by.reason)}`);
    }
  }
  return lines.join('\n') + '\n';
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
    return `${esc(set.specId)}: 🔴 ${c.red} 🟡 ${c.yellow} 🟢 ${c.green}${superseded > 0 ? ` · ${superseded} superseded` : ''}`;
  });
  const blocking = opts.blocking ?? [];
  lines.push(...blocking);
  const blocked = blocking.length > 0 || all.some(({ statuses }) => statuses.some((s) => s.color === 'red'));
  lines.push(blocked ? 'BLOCKED' : 'OK');
  return lines.join('\n') + '\n';
}
