import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { loadConfig, type Config } from '../config.js';
import type { Color } from '../grade/grade.js';
import type { CostMeter } from '../llm/meter.js';
import { CostCeilingError, LlmError, type LlmClient } from '../llm/types.js';
import { checkLock } from '../lock/lock.js';
import type { Rule, RuleSet } from '../rules/schema.js';
import { loadRuleSets } from '../rules/store.js';
import { activeRules, supersedeState } from '../rules/supersede.js';
import { locateQuote } from '../specs/quote.js';
import { numbered, specIdFromPath } from '../specs/superpowers.js';
import type { PlanDoc, SpecAdapter } from '../specs/types.js';
import type { CliResult } from '../verify.js';
import { renderPlanReport } from './render.js';
import { PLAN_CHECK_SYSTEM, planCheckUser } from './prompt.js';

export const PlanCheckSchema = z.object({
  findings: z.array(
    z.object({
      ruleId: z.string(),
      kind: z.enum(['uncovered', 'contradicts', 'narrows']),
      planQuote: z.string().nullable(),
      planLine: z.number().int().nullable(),
      explanation: z.string(),
    }),
  ),
  covered: z.array(z.object({ ruleId: z.string(), planLine: z.number().int(), planQuote: z.string() })),
});

export type PlanFinding = {
  rule: Rule;
  kind: 'uncovered' | 'contradicts' | 'narrows' | 'unverified-coverage';
  planLine: number | null;
  explanation: string;
  color: Color;
};
export type PlanResult = { findings: PlanFinding[]; covered: string[] };

const SEVERITY: Record<PlanFinding['kind'], number> = {
  contradicts: 3,
  narrows: 2,
  uncovered: 1,
  'unverified-coverage': 0,
};

export async function checkPlan(input: {
  plan: PlanDoc;
  set: RuleSet;
  llm: LlmClient;
  config: Config;
  lockClean: boolean;
}): Promise<PlanResult> {
  const { plan, set, llm, config } = input;
  if (!input.lockClean) throw new Error(`rules for ${set.specId} are not locked; run lemmata lock --accept`);
  const { data } = await llm.call({
    label: `check-plan:${set.specId}`,
    system: PLAN_CHECK_SYSTEM,
    user: planCheckUser(set, numbered(plan.lines)),
    schema: PlanCheckSchema,
  });
  const byId = new Map(set.rules.map((r) => [r.id, r]));
  const colorOf = (r: Rule): Color => (config.blockOn.includes(r.criticality) ? 'red' : 'yellow');
  // One finding per rule: the most severe the model reported.
  const worst = new Map<string, PlanFinding>();
  const keep = (f: PlanFinding): void => {
    const prev = worst.get(f.rule.id);
    if (!prev || SEVERITY[f.kind] > SEVERITY[prev.kind]) worst.set(f.rule.id, f);
  };

  for (const f of data.findings) {
    const rule = byId.get(f.ruleId);
    if (!rule) continue;
    if (f.kind === 'uncovered') {
      keep({ rule, kind: 'uncovered', planLine: null, explanation: f.explanation, color: colorOf(rule) });
      continue;
    }
    const line = f.planQuote === null ? null : locateQuote(plan.lines, f.planLine ?? 1, f.planQuote);
    keep({
      rule,
      kind: f.kind,
      planLine: line,
      explanation: line === null ? `(quote not found in plan) ${f.explanation}` : f.explanation,
      color: colorOf(rule),
    });
  }

  // Coverage is only taken when the quoted plan line really exists.
  const verified = new Set<string>();
  const claimed = new Set<string>();
  for (const c of data.covered) {
    if (!byId.has(c.ruleId)) continue;
    claimed.add(c.ruleId);
    if (locateQuote(plan.lines, c.planLine, c.planQuote) !== null) verified.add(c.ruleId);
  }

  const covered: string[] = [];
  for (const rule of set.rules) {
    if (worst.has(rule.id)) continue;
    if (verified.has(rule.id)) {
      covered.push(rule.id);
    } else if (claimed.has(rule.id)) {
      keep({
        rule,
        kind: 'unverified-coverage',
        planLine: null,
        explanation: 'the model claims the plan covers this rule, but its quote was not found in the plan',
        color: colorOf(rule),
      });
    } else {
      keep({
        rule,
        kind: 'uncovered',
        planLine: null,
        explanation: 'no plan step was identified that implements this rule',
        color: colorOf(rule),
      });
    }
  }
  return { findings: [...worst.values()], covered: covered.sort() };
}

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });
const posix = (p: string): string => p.split(BS).join('/').replace(/^(\.\/)+/, '');

/** The `**Spec:**` header is raw text: trim, strip backticks, normalise separators, then derive the id. */
export function specIdOfHeader(header: string): string {
  return specIdFromPath(posix(header.trim().replace(/^`+|`+$/g, '')));
}

export async function runCheckPlan(
  root: string,
  deps: { adapter: SpecAdapter; llm: LlmClient | (() => LlmClient); meter?: CostMeter },
  opts: { plan?: string; spec?: string },
): Promise<CliResult> {
  try {
    if (opts.spec !== undefined && opts.plan === undefined) {
      return fail('lemmata: --spec only applies together with --plan');
    }
    const config = await loadConfig(root);
    const plans = await deps.adapter.listPlans(root);
    const wantPath = opts.plan === undefined ? undefined : posix(opts.plan);
    const chosen = wantPath === undefined ? plans : plans.filter((p) => p.path === wantPath);
    if (wantPath !== undefined && chosen.length === 0) {
      return fail(`lemmata: no plan at "${wantPath}"; known plans: ${plans.map((p) => p.path).join(', ') || '(none)'}`);
    }
    if (chosen.length === 0) return fail('lemmata: no plans found to check.');

    // Rules and config are locked: a change since the lock makes the check meaningless
    // (colors depend on config.blockOn), so refuse before any LLM call.
    const lock = await checkLock(root, config);
    if (lock === 'missing') {
      return fail('lemmata: rules are not locked; run lemmata lock --accept (no .lemmata/lock.json)');
    }
    const dirty = lock.filter((v) => v.path.startsWith('.lemmata/rules/') || v.path.startsWith('.lemmata/contracts/') || v.path === '.lemmata/config.yaml');
    if (dirty.length > 0) {
      return fail(
        [
          'lemmata: locked rules, contracts or config changed since the lock; review, then run lemmata lock --accept:',
          ...dirty.map((v) => `  ${v.path} (${v.change})`),
        ].join(NL),
      );
    }
    const all = await loadRuleSets(root);
    const state = supersedeState(all);
    // Superseded rules are not the plan's job: the model never sees them.
    const sets = new Map(all.map((s) => [s.specId, { ...s, rules: activeRules(s, state) }]));
    const locked = new Map(all.map((s) => [s.specId, s]));

    const explicit = wantPath !== undefined;
    const skipped: string[] = [];
    const todo: { plan: PlanDoc; set: RuleSet }[] = [];
    for (const plan of chosen) {
      const skip = (why: string): CliResult | null => {
        if (explicit) return fail(`lemmata: ${why}`);
        skipped.push(`${plan.path}: ${why}`);
        return null;
      };
      let specId: string;
      if (opts.spec !== undefined) specId = opts.spec;
      else if (plan.specPath === null) {
        const r = skip('plan has no **Spec:** header; pass --spec');
        if (r) return r;
        continue;
      } else {
        try {
          specId = specIdOfHeader(plan.specPath);
        } catch (e) {
          const r = skip(`${(e as Error).message}; pass --spec`);
          if (r) return r;
          continue;
        }
      }
      const set = sets.get(specId);
      if (!set) {
        const r = skip(`rules for ${specId} are not locked; run lemmata lock --accept`);
        if (r) return r;
        continue;
      }
      if (set.rules.length === 0) {
        const r = skip(
          locked.get(specId)!.rules.length > 0 ? `all locked rules of ${specId} are superseded` : `no locked rules for ${specId}`,
        );
        if (r) return r;
        continue;
      }
      todo.push({ plan, set });
    }
    if (todo.length === 0) {
      return fail(['lemmata: no plan could be checked:', ...skipped.map((s) => `  ${s}`)].join(NL));
    }

    // Built only now, so a missing key or price cannot hide the problems above.
    const llm = typeof deps.llm === 'function' ? deps.llm() : deps.llm;
    // Every check runs before anything is written: a failed call leaves no report behind.
    const reports = new Map<string, string[]>();
    const lines: string[] = [];
    let red = false;
    for (const [i, { plan, set }] of todo.entries()) {
      let result: PlanResult;
      try {
        result = await checkPlan({ plan, set, llm, config, lockClean: true });
      } catch (e) {
        if (!(e instanceof LlmError || e instanceof CostCeilingError)) throw e;
        return fail(
          [
            `lemmata: ${e.message}`,
            ...(lines.length > 0 ? ['checked (no report written):', ...lines.map((l) => `  ${l}`)] : []),
            `not done: ${todo.slice(i).map((t) => t.plan.path).join(', ')}`,
            ...(deps.meter ? [`cost so far: $${deps.meter.spentUsd.toFixed(2)}`] : []),
          ].join(NL),
        );
      }
      const nRed = result.findings.filter((f) => f.color === 'red').length;
      const nYellow = result.findings.length - nRed;
      red ||= nRed > 0;
      reports.set(set.specId, [...(reports.get(set.specId) ?? []), renderPlanReport(plan, set, result)]);
      lines.push(`${plan.path}: 🔴 ${nRed} 🟡 ${nYellow} 🟢 ${result.covered.length} covered`);
    }
    const dir = join(root, '.lemmata', 'reports');
    await mkdir(dir, { recursive: true });
    for (const [specId, md] of reports) {
      await writeFile(join(dir, `${specId}.plan.md`), md.join(NL), 'utf8');
      lines.push(`report: .lemmata/reports/${specId}.plan.md`);
    }
    if (skipped.length > 0) lines.push('skipped:', ...skipped.map((s) => `  ${s}`));
    if (deps.meter) lines.push(`cost: $${deps.meter.spentUsd.toFixed(2)}`);
    lines.push(red ? 'BLOCKED' : 'OK');
    return { exitCode: red ? 1 : 0, summary: lines.join(NL) + NL };
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
}
