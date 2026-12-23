import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import type { Mutant } from '../adapters/types.js';
import { verdictFor } from './mutation.js';

export type SurvivorWhy = 'survived' | 'killed-by-other' | 'shared-timeout';

export type SurvivorRecord = {
  file: string;
  line: number;
  column: number | null;
  endLine: number | null;
  endColumn: number | null;
  mutator: string;
  replacement: string;
  original: string;
  function: string;
  /** Enclosing scope names, outermost to innermost; empty at module level. `function` is the innermost. */
  chain: string[];
  why: SurvivorWhy;
};

const MAX_ORIGINAL = 200;
export const MODULE = '(module)';
const UNAVAILABLE = '(unavailable)';

const foldPath = (f: string) => (process.platform === 'win32' ? f.toLowerCase() : f);

export type Source = { text: string; sf: ts.SourceFile } | null;

export function loadSource(root: string, file: string): Source {
  try {
    const text = readFileSync(join(root, file), 'utf8');
    return { text, sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true) };
  } catch {
    return null;
  }
}

/** Offset of a 1-based line and column (the mutation-testing report schema's), clamped to the file. */
function offsetOf(sf: ts.SourceFile, line: number, column: number): number {
  const lines = sf.getLineStarts().length;
  const l = Math.min(Math.max(line, 1), lines) - 1;
  return Math.min(sf.getPositionOfLineAndCharacter(l, 0) + Math.max(column - 1, 0), sf.end);
}

/** Offset of the end of a 1-based line (before its line break). */
const lineEnd = (sf: ts.SourceFile, line: number): number => sf.getLineEndOfPosition(offsetOf(sf, line, 1));

function cut(s: string): string {
  return s.length > MAX_ORIGINAL ? `${s.slice(0, MAX_ORIGINAL - 1)}…` : s;
}

function originalOf(src: Source, m: Mutant): string {
  if (!src) return UNAVAILABLE;
  const { text, sf } = src;
  const endLine = m.endLine ?? m.line;
  if (m.column === undefined) {
    // No column: the whole line (or lines) the mutant sits on.
    const from = offsetOf(sf, m.line, 1);
    const to = lineEnd(sf, endLine);
    return cut(joinSpan(text.slice(from, to)));
  }
  const from = offsetOf(sf, m.line, m.column);
  const to = m.endColumn === undefined ? lineEnd(sf, endLine) : offsetOf(sf, endLine, m.endColumn);
  return cut(joinSpan(text.slice(from, Math.max(from, to))));
}

/** A one-line span is its trimmed text; a longer one its first and last line, trimmed, joined with an ellipsis. */
function joinSpan(span: string): string {
  const lines = span.split(/\r?\n/);
  if (lines.length === 1) return span.trim();
  return `${lines[0]!.trim()} … ${lines[lines.length - 1]!.trim()}`;
}

const nameText = (n: ts.Node | undefined): string | null =>
  n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n) || ts.isNumericLiteral(n)) ? n.text : null;

/** Name of a function-like or member node that names its own scope, else null. */
export function scopeName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return node.name?.text ?? null;
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isPropertyDeclaration(node)) {
    const member = nameText(node.name);
    if (member === null) return null;
    const cls = node.parent;
    const owner = (ts.isClassDeclaration(cls) || ts.isClassExpression(cls)) && cls.name ? `${cls.name.text}.` : '';
    return `${owner}${member}`;
  }
  if (ts.isConstructorDeclaration(node)) {
    const cls = node.parent;
    return ts.isClassDeclaration(cls) && cls.name ? `${cls.name.text}.constructor` : 'constructor';
  }
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    if (ts.isFunctionExpression(node) && node.name) return node.name.text;
    const p = node.parent;
    if (ts.isVariableDeclaration(p)) return nameText(p.name);
    if (ts.isPropertyDeclaration(p)) return scopeName(p);
    if (ts.isPropertyAssignment(p)) return nameText(p.name);
  }
  return null;
}

/** Every enclosing named function, method, class or class member at `pos`, outermost to innermost; empty at module level. */
export function enclosingChain(sf: ts.SourceFile, pos: number): string[] {
  const chain: string[] = [];
  const visit = (node: ts.Node): void => {
    if (pos < node.getStart(sf) || pos >= node.end) return;
    const name = scopeName(node);
    // A class property holding an arrow is named `Class.prop` by both the property and the arrow: one level.
    if (name !== null && chain[chain.length - 1] !== name) chain.push(name);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return chain;
}

/** The enclosing chain of a mutant; null when its source is unreadable. */
export function chainOf(src: Source, m: Mutant): string[] | null {
  if (!src) return null;
  const { sf } = src;
  const pos = offsetOf(sf, m.line, m.column ?? 1);
  // Without a column, start at the first non-blank character of the line.
  const at = m.column === undefined ? pos + (sf.text.slice(pos).match(/^\s*/)?.[0].length ?? 0) : pos;
  return enclosingChain(sf, at);
}

/** A line of a function the rule's tests run, where they never got to. chain: as in SurvivorRecord. */
export type UnreachedPlace = { file: string; line: number; function: string; chain: string[] };

/**
 * Lines with mutants that none of the rule's tests cover, in functions where they do cover others: a branch the evidence
 * never takes, such as one kept for production. Stryker already knows; the score leaves these mutants out.
 */
export function unreachedFor(root: string, ruleId: string, mutants: Mutant[], targets: ReadonlySet<string>): UnreachedPlace[] {
  const tag = `[${ruleId}]`;
  const inSet = new Set([...targets].map(foldPath));
  const sources = new Map<string, Source>();
  const touched = new Set<string>();
  const missed = new Map<string, { key: string; place: UnreachedPlace }>();
  for (const m of mutants) {
    if (!inSet.has(foldPath(m.file))) continue;
    if (!sources.has(m.file)) sources.set(m.file, loadSource(root, m.file));
    const chain = chainOf(sources.get(m.file) ?? null, m);
    // Module-level code runs on import; its mutants say nothing about a branch.
    if (chain === null || chain.length === 0) continue;
    const key = JSON.stringify([m.file, chain]);
    if (m.coveredBy.some((n) => n.includes(tag))) touched.add(key);
    else if (m.status === 'NoCoverage' || m.coveredBy.length > 0) missed.set(`${m.file}:${m.line}`, { key, place: { file: m.file, line: m.line, function: chain[chain.length - 1]!, chain } });
  }
  return [...missed.values()]
    .filter((x) => touched.has(x.key))
    .map((x) => x.place)
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

function whyOf(m: Mutant): SurvivorWhy {
  if (m.status === 'Survived') return 'survived';
  if (m.status === 'Timeout') return 'shared-timeout';
  return 'killed-by-other';
}

/**
 * The mutants that hold `ruleId`'s score down: in `targets`, covered by one of its tests, counted by
 * `mutationScoreFor` as covered but not killed. The membership test is the same, so the list's length is covered - killed.
 */
export function survivorsFor(root: string, ruleId: string, mutants: Mutant[], targets: ReadonlySet<string>): SurvivorRecord[] {
  const tag = `[${ruleId}]`;
  const isRule = (n: string) => n.includes(tag);
  const inSet = new Set([...targets].map(foldPath));
  const sources = new Map<string, Source>();
  const records: SurvivorRecord[] = [];
  for (const m of mutants) {
    if (!inSet.has(foldPath(m.file))) continue;
    if (verdictFor(m, isRule) !== false) continue;
    if (!sources.has(m.file)) sources.set(m.file, loadSource(root, m.file));
    const src = sources.get(m.file) ?? null;
    const chain = chainOf(src, m);
    records.push({
      file: m.file,
      line: m.line,
      column: m.column ?? null,
      endLine: m.endLine ?? null,
      endColumn: m.endColumn ?? null,
      mutator: m.mutator ?? '',
      // Stryker's replacement can be a whole rewritten expression (callback bodies included): one line, cut like the original.
      replacement: cut(joinSpan(m.replacement ?? '')),
      original: originalOf(src, m),
      function: chain ? (chain[chain.length - 1] ?? MODULE) : UNAVAILABLE,
      chain: chain ?? [],
      why: whyOf(m),
    });
  }
  return records.sort(
    (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0),
  );
}
