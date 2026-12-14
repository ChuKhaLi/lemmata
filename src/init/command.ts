import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { loadConfig } from '../config.js';
import { extractRules } from '../extract/extract.js';
import type { CostMeter } from '../llm/meter.js';
import type { LlmClient } from '../llm/types.js';
import { checkLock } from '../lock/lock.js';
import type { RuleSet } from '../rules/schema.js';
import { loadDraftSets, loadRuleSets } from '../rules/store.js';
import { activeRules, supersedeState } from '../rules/supersede.js';
import type { SpecAdapter, SpecDoc } from '../specs/types.js';
import type { CliResult } from '../verify.js';
import { auditSpec } from './audit.js';
import { ExpectSchema, renderInitReport, renderInitSummary, scoreExpect, type InitSpecResult, type RuleSource } from './report.js';

const NL = String.fromCharCode(10);
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: msg.endsWith(NL) ? msg : msg + NL });

/** `.lemmata/reports/init/<specId>.md`; a specId that would leave that directory is refused. */
function initReportPath(root: string, specId: string): string {
  const dir = path.resolve(root, '.lemmata', 'reports', 'init');
  const target = path.resolve(dir, `${specId}.md`);
  const rel = path.relative(dir, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('/') || rel.includes(String.fromCharCode(92))) {
    throw new Error(`report path for specId "${specId}" escapes .lemmata/reports/init`);
  }
  return target;
}

export async function runInit(
  root: string,
  deps: { adapter: SpecAdapter; llm: LlmClient | (() => LlmClient); meter?: CostMeter },
  opts: { spec?: string; expect?: string },
): Promise<CliResult> {
  try {
    const config = await loadConfig(root);
    const specs = await deps.adapter.listSpecs(root);
    const want = opts.spec === undefined ? undefined : opts.spec.split(String.fromCharCode(92)).join('/').replace(/^(\.\/)+/, '');
    if (specs.length === 0) return fail('lemmata: no specs found');
    if (want !== undefined && !specs.some((s) => s.path === want || s.specId === want)) {
      return fail(`lemmata: unknown spec "${opts.spec}"; known specs: ${specs.map((s) => s.path).join(', ')}`);
    }
    const chosen: SpecDoc[] = want === undefined ? specs : specs.filter((s) => s.path === want || s.specId === want);

    let expected: ReturnType<typeof ExpectSchema.parse> | null = null;
    if (opts.expect !== undefined) {
      const file = path.resolve(root, opts.expect);
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (e) {
        return fail(`lemmata: cannot read --expect file ${opts.expect}: ${(e as Error).message}`);
      }
      const parsed = ExpectSchema.safeParse(parse(text));
      if (!parsed.success) {
        return fail(`lemmata: invalid --expect file ${opts.expect}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      }
      expected = parsed.data;
    }

    const locked = await loadRuleSets(root);
    const supersede = supersedeState(locked);
    const drafts = await loadDraftSets(root);
    const lock = await checkLock(root, config);
    const lockClean = lock !== 'missing' && lock.length === 0;
    const plans = await deps.adapter.listPlans(root);

    // Built only now, so a missing key or price cannot hide the problems above.
    const llm = typeof deps.llm === 'function' ? deps.llm() : deps.llm;
    const results: InitSpecResult[] = [];
    for (const [i, spec] of chosen.entries()) {
      const before = deps.meter?.spentUsd ?? 0;
      try {
        const find = (sets: RuleSet[]) => sets.find((s) => s.specId === spec.specId);
        let source: RuleSource;
        let set: RuleSet | undefined;
        if ((set = find(locked))) source = 'locked';
        else if ((set = find(drafts))) source = 'draft';
        else {
          set = (await extractRules(spec, llm, null)).set;
          source = 'extracted';
        }
        const audit = await auditSpec({ root, spec, rules: source === 'locked' ? activeRules(set, supersede) : set.rules, plans, llm, config });
        const result: InitSpecResult = {
          spec,
          source,
          rules: set.rules,
          audit,
          costUsd: deps.meter ? deps.meter.spentUsd - before : null,
          ...(source === 'locked' && !lockClean ? { lockClean: false } : {}),
        };
        const target = initReportPath(root, spec.specId);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, renderInitReport(result, config), 'utf8');
        results.push(result);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return fail(
          [
            `lemmata: ${message}`,
            ...(results.length > 0 ? ['reports written:', ...renderInitSummary(results).trimEnd().split(NL).map((l) => `  ${l}`)] : []),
            `not done (no report written for them): ${chosen.slice(i).map((s) => s.specId).join(', ')}`,
            ...(deps.meter ? [`cost so far: $${deps.meter.spentUsd.toFixed(2)}`] : []),
          ].join(NL),
        );
      }
    }

    const out = [renderInitSummary(results).trimEnd(), 'Reports: .lemmata/reports/init/'];
    if (expected !== null) {
      const audited = new Set(results.map((r) => r.spec.path));
      const { found, missed } = scoreExpect(results, { ...expected, deviations: expected.deviations.filter((d) => audited.has(d.spec)) });
      out.push(`found ${found.length}/${found.length + missed.length}${missed.length > 0 ? `; missed: ${missed.join(', ')}` : ''}`);
    }
    if (deps.meter) out.push(`cost: $${deps.meter.spentUsd.toFixed(2)}`);
    return { exitCode: 0, summary: out.join(NL) + NL };
  } catch (e) {
    return fail(`lemmata: ${(e as Error).message}`);
  }
}
