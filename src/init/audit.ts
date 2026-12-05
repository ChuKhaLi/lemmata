import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import type { Config } from '../config.js';
import type { LlmClient } from '../llm/types.js';
import type { Rule } from '../rules/schema.js';
import { locateQuote } from '../specs/quote.js';
import { numbered } from '../specs/superpowers.js';
import type { PlanDoc, SpecDoc } from '../specs/types.js';
import { keepReadable, planFilesFor, repoSourceFiles, type SkipReason } from './files.js';
import { topLevelNames } from './outline.js';
import { INIT_AUDIT_SYSTEM, INIT_FILES_SYSTEM, INIT_MAP_SYSTEM, initAuditUser, initFilesUser, initMapUser } from './prompt.js';

export const FilePickSchema = z.object({ files: z.array(z.string()) });
export const MapSchema = z.object({ rules: z.array(z.object({ ruleId: z.string(), files: z.array(z.string()) })) });
export const AuditSchema = z.object({
  results: z.array(
    z.object({
      ruleId: z.string(),
      verdict: z.enum(['violated', 'satisfied', 'not-found', 'unclear']),
      file: z.string().nullable(),
      line: z.number().int().nullable(),
      quote: z.string().nullable(),
      explanation: z.string(),
    }),
  ),
});

export type AuditVerdict = 'violated' | 'satisfied' | 'not-found' | 'unclear' | 'unverified';
export type AuditFinding = {
  ruleId: string;
  verdict: AuditVerdict;
  /** non-null only when the quote was located in the file */
  file: string | null;
  line: number | null;
  explanation: string;
};
export type AuditResult = {
  findings: AuditFinding[];
  files: string[];
  skipped: { path: string; reason: SkipReason | 'too-large' | 'over-budget' }[];
};

/** With at most this many rules and everything fitting maxBytes, one audit call covers all (no map call). */
export const MAP_SKIP_MAX_RULES = 40;
const MAX_FILES_PER_RULE = 8;

type Loaded = { path: string; lines: string[]; bytes: number; names: string[] };

const NO_VERDICT = 'no verdict returned';

export async function auditSpec(input: {
  root: string;
  spec: SpecDoc;
  rules: Rule[];
  plans: PlanDoc[];
  llm: LlmClient;
  config: Config;
}): Promise<AuditResult> {
  const { root, spec, rules, plans, llm, config } = input;
  const { maxBytes, extraFiles, sourceExtensions } = config.init;
  const skipped: AuditResult['skipped'] = [];

  const planned = keepReadable(root, planFilesFor(spec, plans), sourceExtensions);
  skipped.push(...planned.skipped);
  const chosen = [...planned.kept];

  if (extraFiles > 0) {
    const have = new Set(chosen);
    const repoList = (await repoSourceFiles(root, sourceExtensions)).filter((f) => !have.has(f));
    if (repoList.length > 0) {
      const { data } = await llm.call({
        label: `init-files:${spec.specId}`,
        system: INIT_FILES_SYSTEM,
        user: initFilesUser(rules, chosen, repoList),
        schema: FilePickSchema,
      });
      const allowed = new Set(repoList);
      const picks: string[] = [];
      for (const f of data.files) if (allowed.has(f) && !picks.includes(f)) picks.push(f);
      chosen.push(...picks.slice(0, extraFiles));
    }
  }

  const loaded: Loaded[] = [];
  const big: { path: string; bytes: number; names: string[] }[] = [];
  for (const path of [...chosen].sort()) {
    const text = await readFile(join(root, path), 'utf8');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      skipped.push({ path, reason: 'too-large' });
      big.push({ path, bytes, names: topLevelNames(path, text) });
      continue;
    }
    loaded.push({ path, bytes, names: topLevelNames(path, text), lines: text.split('\n').map((l) => l.replace(/\r$/, '')) });
  }

  const byPath = new Map(loaded.map((f) => [f.path, f]));
  const ruleIds = new Set(rules.map((r) => r.id));
  const fitsAll = loaded.reduce((n, f) => n + f.bytes, 0) <= maxBytes;

  // Which loaded files each rule needs, in mapping order.
  const mapped = new Map<string, string[]>();
  const tooLargeNeeds = new Map<string, string[]>();
  const omitted = new Set<string>();
  const bigPaths = new Set(big.map((b) => b.path));
  if (loaded.length > 0) {
    if (fitsAll && rules.length <= MAP_SKIP_MAX_RULES) {
      for (const r of rules) mapped.set(r.id, loaded.map((f) => f.path));
    } else {
      const { data } = await llm.call({
        label: `init-map:${spec.specId}`,
        system: INIT_MAP_SYSTEM,
        user: initMapUser(
          rules,
          [...loaded.map((f) => ({ path: f.path, bytes: f.bytes, names: f.names, tooLarge: false })), ...big.map((b) => ({ ...b, tooLarge: true }))],
        ),
        schema: MapSchema,
      });
      const answered = new Set<string>();
      for (const m of data.rules) {
        if (!ruleIds.has(m.ruleId)) continue;
        answered.add(m.ruleId);
        const have = mapped.get(m.ruleId) ?? [];
        const all = [...have, ...(tooLargeNeeds.get(m.ruleId) ?? [])];
        for (const p of m.files) if ((byPath.has(p) || bigPaths.has(p)) && !all.includes(p)) all.push(p);
        const ok = all.slice(0, MAX_FILES_PER_RULE);
        mapped.set(m.ruleId, ok.filter((p) => byPath.has(p)));
        tooLargeNeeds.set(m.ruleId, ok.filter((p) => bigPaths.has(p)));
      }
      // A rule the map left out is not "not-found": audit it against the plan files instead.
      const plan = loaded.filter((f) => planned.kept.includes(f.path)).map((f) => f.path);
      for (const r of rules) {
        if (answered.has(r.id)) continue;
        omitted.add(r.id);
        mapped.set(r.id, plan);
      }
    }
  }

  // Trim each rule's files to the budget, then batch rules greedily while the union of files fits.
  const dropped: string[] = [];
  const droppedFor = new Map<string, string[]>();
  const kept = new Map<string, string[]>();
  for (const r of rules) {
    let used = 0;
    const files: string[] = [];
    for (const p of mapped.get(r.id) ?? []) {
      const b = byPath.get(p)!.bytes;
      if (used + b > maxBytes) {
        dropped.push(p);
        droppedFor.set(r.id, [...(droppedFor.get(r.id) ?? []), p]);
      }
      else {
        files.push(p);
        used += b;
      }
    }
    kept.set(r.id, files);
  }
  type Batch = { rules: Rule[]; files: Set<string>; size: number };
  const batches: Batch[] = [];
  const noteFor = (id: string): string[] => {
    const out: string[] = [];
    const d = droppedFor.get(id) ?? [];
    if (d.length > 0) out.push(`${id}: files omitted for size: ${d.join(', ')} - answer unclear if the rule depends on them`);
    return out;
  };
  const ordered = [...rules.filter((r) => !omitted.has(r.id)), ...rules.filter((r) => omitted.has(r.id))];
  for (const r of ordered) {
    const files = kept.get(r.id)!;
    if (files.length === 0) continue;
    const cur = batches[batches.length - 1];
    if (cur) {
      const extra = files.filter((p) => !cur.files.has(p)).reduce((n, p) => n + byPath.get(p)!.bytes, 0);
      if (cur.size + extra <= maxBytes) {
        cur.rules.push(r);
        for (const p of files) cur.files.add(p);
        cur.size += extra;
        continue;
      }
    }
    batches.push({ rules: [r], files: new Set(files), size: files.reduce((n, p) => n + byPath.get(p)!.bytes, 0) });
  }

  const byRule = new Map<string, AuditFinding[]>();
  for (const [i, batch] of batches.entries()) {
    const sent = loaded.filter((f) => batch.files.has(f.path));
    const batchIds = new Set(batch.rules.map((r) => r.id));
    const { data } = await llm.call({
      label: i === 0 ? `init-audit:${spec.specId}` : `init-audit:${spec.specId}#${i + 1}`,
      system: INIT_AUDIT_SYSTEM,
      user: initAuditUser(
        batch.rules,
        sent.map((f) => ({ path: f.path, numbered: numbered(f.lines) })),
        batch.rules.flatMap((r) => noteFor(r.id)),
      ),
      schema: AuditSchema,
    });
    for (const r of data.results) {
      if (!batchIds.has(r.ruleId)) continue;
      let finding: AuditFinding;
      if (r.verdict === 'violated' || r.verdict === 'satisfied') {
        const f = r.file === null ? undefined : sent.find((c) => c.path === r.file);
        const line = f && r.quote !== null ? locateQuote(f.lines, r.line ?? 1, r.quote) : null;
        finding =
          line === null
            ? { ruleId: r.ruleId, verdict: 'unverified', file: null, line: null, explanation: `(quote not found in code) ${r.explanation}` }
            : { ruleId: r.ruleId, verdict: r.verdict, file: f!.path, line, explanation: r.explanation };
      } else {
        finding = { ruleId: r.ruleId, verdict: r.verdict, file: null, line: null, explanation: r.explanation };
      }
      byRule.set(r.ruleId, [...(byRule.get(r.ruleId) ?? []), finding]);
    }
  }

  const findings: AuditFinding[] = [];
  for (const rule of rules) {
    const mk = (verdict: AuditVerdict, why: string): AuditFinding => ({ ruleId: rule.id, verdict, file: null, line: null, explanation: why });
    if (loaded.length === 0) {
      findings.push(mk('unclear', 'no source files to audit'));
      continue;
    }
    const needs = tooLargeNeeds.get(rule.id) ?? [];
    const dropNote = (droppedFor.get(rule.id) ?? []).length > 0 ? `files omitted for size: ${droppedFor.get(rule.id)!.join(', ')}` : '';
    const caveat = [...needs.map((p) => `needs ${p} (too-large, not audited)`), ...(dropNote ? [dropNote] : [])].join('; ');
    if (kept.get(rule.id)!.length === 0) {
      if (needs.length > 0) findings.push(mk('unclear', caveat));
      else if (omitted.has(rule.id)) findings.push(mk('unclear', 'the map returned nothing for this rule'));
      else findings.push(mk('not-found', 'no file was mapped to this rule'));
      continue;
    }
    const all = (byRule.get(rule.id) ?? []).map((f) =>
      caveat
        ? { ...f, verdict: f.verdict === 'satisfied' ? ('unclear' as const) : f.verdict, file: f.verdict === 'satisfied' ? null : f.file, line: f.verdict === 'satisfied' ? null : f.line, explanation: `${f.explanation} (${caveat})` }
        : f,
    );
    const violated = all.filter((f) => f.verdict === 'violated');
    const satisfied = all.find((f) => f.verdict === 'satisfied');
    const unverified = all.filter((f) => f.verdict === 'unverified');
    // Unverified findings are never hidden: a rule the model called violated (quote not located) stays red.
    const keep = [...violated, ...unverified, ...(violated.length === 0 && satisfied ? [satisfied] : [])];
    if (keep.length > 0) findings.push(...keep);
    else if (all.length > 0 && all.every((f) => f.verdict === 'not-found')) findings.push(all[0]!);
    else {
      const rest = all.filter((f) => f.verdict === 'unclear');
      findings.push(...(rest.length > 0 ? rest : [mk('unclear', NO_VERDICT)]));
    }
  }

  const sentPaths = new Set(batches.flatMap((b) => [...b.files]));
  for (const p of new Set(dropped)) if (!sentPaths.has(p)) skipped.push({ path: p, reason: 'over-budget' });
  return { findings, files: loaded.filter((f) => sentPaths.has(f.path)).map((f) => f.path), skipped };
}
