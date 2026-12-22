import { z } from 'zod';
import type { Config } from '../config.js';
import type { Color } from '../grade/grade.js';
import { esc } from '../report/render.js';
import type { Rule } from '../rules/schema.js';
import type { SpecDoc } from '../specs/types.js';
import type { AuditFinding, AuditResult } from './audit.js';

export type RuleSource = 'locked' | 'draft' | 'extracted';
export type InitSpecResult = {
  spec: SpecDoc;
  source: RuleSource;
  rules: Rule[];
  audit: AuditResult;
  costUsd: number | null;
  /** false only for a locked set whose lock is missing or does not match */
  lockClean?: boolean;
};

type FindingColor = Exclude<Color, 'assumed'>;
const MARK: Record<FindingColor, string> = { red: '🔴', yellow: '🟡', green: '🟢' };
const DASH = '—';

/** An L1 result is never green: satisfied is yellow; the rest are red only for blocking criticalities. */
export function colorOfFinding(f: AuditFinding, rule: Rule, config: Config): FindingColor {
  if (f.verdict === 'satisfied') return 'yellow';
  return config.blockOn.includes(rule.criticality) ? 'red' : 'yellow';
}

export function renderInitReport(r: InitSpecResult, config: Config): string {
  const byId = new Map(r.rules.map((x) => [x.id, x]));
  const lines: string[] = [
    `# lemmata init — ${esc(r.spec.path)}`,
    '',
    `Rules: ${r.source}${r.lockClean === false ? ' (lock not clean)' : ''}`,
    `Cost: ${r.costUsd === null ? DASH : `$${r.costUsd.toFixed(4)}`}`,
    '',
    '| Rule | Verdict | Location | Statement | Explanation |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const f of r.audit.findings) {
    const rule = byId.get(f.ruleId);
    const mark = rule ? MARK[colorOfFinding(f, rule, config)] : MARK.yellow;
    const where = f.file !== null && f.line !== null ? `${f.file}:${f.line}` : DASH;
    lines.push(
      `| ${esc(f.ruleId)} | ${mark} ${f.verdict} | ${esc(where)} | ${esc(rule?.statement ?? '')} | ${esc(f.explanation)} |`,
    );
  }
  lines.push('', '## Files audited', '');
  if (r.audit.files.length === 0) lines.push('(none)');
  for (const f of r.audit.files) lines.push(`- ${esc(f)}`);
  lines.push('', '## Skipped files', '');
  if (r.audit.skipped.length === 0) lines.push('(none)');
  for (const s of r.audit.skipped) lines.push(`- ${esc(s.path)} — ${esc(s.reason)}`);
  if (r.source === 'extracted') {
    lines.push('', '## Extracted rules', '');
    lines.push('These rules were extracted just now and are not locked. Run `lemmata lock` to review and lock them.', '');
    for (const x of r.rules) lines.push(`- ${esc(x.id)} (${esc(x.criticality)}) — ${esc(x.statement)}`);
  }
  return lines.join('\n') + '\n';
}

export function renderInitSummary(results: InitSpecResult[]): string {
  return (
    results
      .map((r) => {
        const n = (...v: AuditFinding['verdict'][]) => r.audit.findings.filter((f) => v.includes(f.verdict)).length;
        return `${esc(r.spec.specId)}: ${n('violated')} violated, ${n('not-found')} not found, ${n('unclear', 'unverified')} unclear/unverified, ${n('satisfied')} satisfied (rules: ${r.source})`;
      })
      .join('\n') + '\n'
  );
}

export const ExpectSchema = z.object({
  deviations: z.array(
    z.object({
      id: z.string(),
      spec: z.string(),
      file: z.string(),
      lines: z.tuple([z.number().int(), z.number().int()]),
      note: z.string().optional(),
    }),
  ),
});
export type Expect = z.infer<typeof ExpectSchema>;

const TOLERANCE = 3;

export function scoreExpect(results: InitSpecResult[], expected: Expect): { found: string[]; missed: string[] } {
  const hit = (d: Expect['deviations'][number]): boolean =>
    results.some(
      (r) =>
        r.spec.path === d.spec &&
        r.audit.findings.some(
          (f) =>
            f.verdict === 'violated' &&
            f.file === d.file &&
            f.line !== null &&
            f.line >= d.lines[0] - TOLERANCE &&
            f.line <= d.lines[1] + TOLERANCE,
        ),
    );
  const ids = [...new Set(expected.deviations.map((d) => d.id))];
  const found = ids.filter((id) => expected.deviations.some((d) => d.id === id && hit(d)));
  return { found, missed: ids.filter((id) => !found.includes(id)) };
}
