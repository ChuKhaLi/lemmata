import { parseScopeEntry } from './contract.js';
import { verdictFor } from './mutation.js';
import { MODULE, chainOf, enclosingChain, loadSource, scopeName, type Source, type SurvivorRecord } from './survivors.js';
import type { Mutant } from '../adapters/types.js';
import ts from 'typescript';

/** Covered and killed mutants per function, keyed `file#chain` (`chain` is the enclosing names joined with `/`). */
export type FunctionCounts = Record<string, { covered: number; killed: number }>;

const UNAVAILABLE = '(unavailable)';

const foldPath = (f: string) => (process.platform === 'win32' ? f.toLowerCase() : f);
export const samePath = (a: string, b: string): boolean => foldPath(a) === foldPath(b);

/** Per-function counts for `ruleId`: the same membership and kill rule as `mutationScoreFor`, so the sums agree with it. */
export function functionCountsFor(root: string, ruleId: string, mutants: Mutant[], targets: ReadonlySet<string>): FunctionCounts {
  const tag = `[${ruleId}]`;
  const isRule = (n: string) => n.includes(tag);
  const inSet = new Set([...targets].map(foldPath));
  const sources = new Map<string, Source>();
  const counts: FunctionCounts = {};
  for (const m of mutants) {
    if (!inSet.has(foldPath(m.file))) continue;
    const v = verdictFor(m, isRule);
    if (v === null) continue;
    if (!sources.has(m.file)) sources.set(m.file, loadSource(root, m.file));
    const chain = chainOf(sources.get(m.file) ?? null, m);
    const key = `${m.file}#${chain === null ? UNAVAILABLE : chain.length ? chain.join('/') : MODULE}`;
    const c = (counts[key] ??= { covered: 0, killed: 0 });
    c.covered++;
    if (v) c.killed++;
  }
  return counts;
}

/** Whether `name` (a scope name) selects a mutant in `file` with `chain`: any chain element, or `(module)` for an empty chain. */
function nameMatches(chain: string[], name: string): boolean {
  return name === MODULE ? chain.length === 0 : chain.includes(name);
}

export function chainMatches(file: string, chain: string[], entry: string): boolean {
  const p = parseScopeEntry(entry);
  return p !== null && foldPath(p.file) === foldPath(file) && nameMatches(chain, p.name);
}

export function keyMatches(key: string, entry: string): boolean {
  // The file never holds a `#` a scope entry could name (its entry splits at the first one), so the first `#` ends it.
  const i = key.indexOf('#');
  if (i < 0) return false;
  const rest = key.slice(i + 1);
  if (rest === UNAVAILABLE) return false;
  return chainMatches(key.slice(0, i), rest === MODULE ? [] : rest.split('/'), entry);
}

/** Sums of the functions any entry selects; a function counts once however many entries match it. */
export function scopedCounts(counts: FunctionCounts, scope: string[]): { covered: number; killed: number } {
  let covered = 0;
  let killed = 0;
  for (const [key, c] of Object.entries(counts)) {
    if (!scope.some((e) => keyMatches(key, e))) continue;
    covered += c.covered;
    killed += c.killed;
  }
  return { covered, killed };
}

/** Sums of one top-level function and what is inside it. An inner function of the same name elsewhere is another function. */
export function topFunctionCounts(counts: FunctionCounts, file: string, name: string): { covered: number; killed: number } {
  let covered = 0;
  let killed = 0;
  for (const [key, c] of Object.entries(counts)) {
    const i = key.indexOf('#');
    if (i < 0 || !samePath(key.slice(0, i), file) || key.slice(i + 1).split('/')[0] !== name) continue;
    covered += c.covered;
    killed += c.killed;
  }
  return { covered, killed };
}

/** Every scope name `enclosingChain` produces anywhere in the file, plus `(module)`; null when it cannot be read. */
function namesIn(src: Source): Set<string> | null {
  if (!src) return null;
  const names = new Set<string>([MODULE]);
  const visit = (node: ts.Node): void => {
    if (node.kind !== ts.SyntaxKind.SourceFile) for (const n of enclosingChain(src.sf, node.getStart(src.sf))) names.add(n);
    ts.forEachChild(node, visit);
  };
  visit(src.sf);
  return names;
}

/**
 * Entries that select nothing now and cannot: unparsable, or matching no counted function while the file is not a
 * target or has no such scope name (a renamed or removed function).
 */
export function staleScopeEntries(root: string, counts: FunctionCounts, scope: string[], targets: ReadonlySet<string>): string[] {
  const inSet = new Set([...targets].map(foldPath));
  const names = new Map<string, Set<string> | null>();
  return scope.filter((e) => {
    const p = parseScopeEntry(e);
    if (p === null) return true;
    if (Object.keys(counts).some((k) => keyMatches(k, e))) return false;
    if (!inSet.has(foldPath(p.file))) return true;
    if (!names.has(p.file)) names.set(p.file, namesIn(loadSource(root, p.file)));
    const known = names.get(p.file);
    return !known || !known.has(p.name);
  });
}

/**
 * Stryker `mutate` entries for a scoped rule: each entry's scope as a `file:start-end` line range (every node that opens a
 * scope of that name, the same naming as the survivor list), merged per file. `(module)` or an unreadable file
 * mutates the whole file. An entry naming no scope in the file, or a file that is not a target, adds nothing (it is
 * stale). Ranges may hold a little more than the scope (a shared line); scoring still filters by chain.
 */
export function scopeMutateRanges(root: string, scope: string[], targets: ReadonlySet<string>): string[] {
  const byFold = new Map([...targets].map((t) => [foldPath(t), t] as const));
  const whole = new Set<string>();
  const spans = new Map<string, [number, number][]>();
  const sources = new Map<string, Source>();
  for (const e of scope) {
    const p = parseScopeEntry(e);
    const file = p === null ? undefined : byFold.get(foldPath(p.file));
    if (p === null || file === undefined) continue;
    if (!sources.has(file)) sources.set(file, loadSource(root, file));
    const src = sources.get(file)!;
    if (p.name === MODULE || src === null) {
      whole.add(file);
      continue;
    }
    const { sf } = src;
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const visit = (node: ts.Node, chain: string[]): void => {
      const name = scopeName(node);
      const next = name !== null && chain[chain.length - 1] !== name ? [...chain, name] : chain;
      if (next.includes(p.name) && !chain.includes(p.name)) {
        const list = spans.get(file) ?? [];
        list.push([lineOf(node.getStart(sf)), lineOf(node.end)]);
        spans.set(file, list);
        return;
      }
      ts.forEachChild(node, (c) => visit(c, next));
    };
    ts.forEachChild(sf, (c) => visit(c, []));
  }
  const out: { file: string; text: string; start: number }[] = [...whole].map((file) => ({ file, text: file, start: 0 }));
  for (const [file, list] of spans) {
    if (whole.has(file)) continue;
    const merged: [number, number][] = [];
    for (const [s, e] of list.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }
    for (const [s, e] of merged) out.push({ file, text: `${file}:${s}-${e}`, start: s });
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start)).map((o) => o.text);
}

export function survivorInScope(r: Pick<SurvivorRecord, 'file' | 'chain'>, scope: string[]): boolean {
  return scope.some((e) => chainMatches(r.file, r.chain, e));
}


/** Names a chain shows to be classes: a level followed by one of its members (`Class`, then `Class.member`). */
function classLevels(chain: string[], into: Set<string>): void {
  for (const [i, e] of chain.entries()) if (chain[i + 1]?.startsWith(`${e}.`)) into.add(e);
}

/**
 * A chain's group: its first level that is not a class; `(module)` when empty; null when every level is a class
 * (class-body code outside any member). `classes` holds the names known to be classes in the chain's file, so a
 * one-level chain naming one of them is class-body code, not a function.
 */
function groupOf(chain: string[], classes: ReadonlySet<string>): string | null {
  for (const [i, e] of chain.entries()) {
    const next = chain[i + 1];
    if (next === undefined ? !classes.has(e) : !next.startsWith(`${e}.`)) return e;
  }
  return chain.length === 0 ? MODULE : null;
}

export type ScopeProposalResult = {
  scope: string[];
  /** groups left out: every survivor not about the rule, none killed; `reasonIndex` is one of its survivors */
  excluded: { entry: string; survivors: number; reasonIndex: number }[];
  /** class-body code outside any member, left out of the scope: `file#Class` would take every member of the class */
  classBody: { entry: string; mutants: number }[];
  /** excluded groups a kept entry still selects (a function of the same name elsewhere in the file) */
  reincluded: { entry: string; by: string }[];
};

/**
 * A scope for a rule without one: every `file#group` with covered mutants (group: the outermost function or method),
 * minus the groups where every survivor is in `notAbout` (indexes into `survivors`) and nothing was killed, and minus
 * class-body code. Null when nothing is excluded, or nothing is left.
 */
export function proposeScope(counts: FunctionCounts, survivors: SurvivorRecord[], notAbout: ReadonlySet<number>): ScopeProposalResult | null {
  const keys: { file: string; chain: string[]; c: { covered: number; killed: number } }[] = [];
  for (const [key, c] of Object.entries(counts)) {
    const i = key.indexOf('#');
    if (i < 0) continue;
    const rest = key.slice(i + 1);
    if (rest === UNAVAILABLE) continue;
    keys.push({ file: key.slice(0, i), chain: rest === MODULE ? [] : rest.split('/'), c });
  }
  const listed = survivors.flatMap((r, i) => (r.function === UNAVAILABLE ? [] : [{ r, i }]));
  const classes = new Map<string, Set<string>>();
  const classesOf = (file: string): Set<string> => {
    const f = foldPath(file);
    if (!classes.has(f)) classes.set(f, new Set());
    return classes.get(f)!;
  };
  for (const k of keys) classLevels(k.chain, classesOf(k.file));
  for (const { r } of listed) classLevels(r.chain, classesOf(r.file));

  type Group = { entry: string; killed: number; covered: number; idx: number[]; classBody: boolean };
  const groups = new Map<string, Group>();
  const keyOf = (file: string, chain: string[]) => {
    const g = groupOf(chain, classesOf(file));
    const name = g ?? chain[0]!;
    return { k: `${g === null ? 'class' : 'fn'}\u0000${foldPath(file)}#${name}`, entry: `${file}#${name}`, classBody: g === null };
  };
  const groupFor = (file: string, chain: string[]): Group => {
    const { k, entry, classBody } = keyOf(file, chain);
    if (!groups.has(k)) groups.set(k, { entry, killed: 0, covered: 0, idx: [], classBody });
    return groups.get(k)!;
  };
  for (const k of keys) {
    const g = groupFor(k.file, k.chain);
    g.killed += k.c.killed;
    g.covered += k.c.covered;
  }
  // A survivor always has a count key; one without (an inconsistent cache entry) forms no group of its own.
  for (const { r, i } of listed) {
    groups.get(keyOf(r.file, r.chain).k)?.idx.push(i);
  }

  const byEntry = (a: { entry: string }, b: { entry: string }) => (a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0);
  const scope: string[] = [];
  const excluded: (ScopeProposalResult['excluded'][number] & { idx: number[] })[] = [];
  const classBody: ScopeProposalResult['classBody'] = [];
  for (const g of [...groups.values()].sort(byEntry)) {
    if (g.classBody) classBody.push({ entry: g.entry, mutants: g.covered });
    else if (g.killed === 0 && g.idx.length > 0 && g.idx.every((i) => notAbout.has(i))) {
      excluded.push({ entry: g.entry, survivors: g.idx.length, reasonIndex: g.idx[0]!, idx: g.idx });
    } else scope.push(g.entry);
  }
  if (excluded.length === 0 || scope.length === 0) return null;
  const reincluded: ScopeProposalResult['reincluded'] = [];
  for (const x of excluded) {
    const by = scope.find((e) => x.idx.some((i) => chainMatches(survivors[i]!.file, survivors[i]!.chain, e)));
    if (by !== undefined) reincluded.push({ entry: x.entry, by });
  }
  return { scope, excluded: excluded.map(({ idx: _idx, ...x }) => x), classBody, reincluded };
}
