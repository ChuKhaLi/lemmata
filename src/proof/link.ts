import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type { Config } from '../config.js';
import { loadOptions, TEST_FILE } from '../evidence/imports.js';
import { unwrapped } from './casts.js';
import { callOf, linkProblems } from './linkRules.js';
import { problemText, readLink } from './read.js';
import type { Code } from './tree.js';

export const LINK_SUFFIX = '.link.ts';
export type Where = 'locked' | 'draft';
const folder = (where: Where): string => `.lemmata/${where === 'locked' ? 'conformance' : 'drafts'}`;
export const linkRel = (ruleId: string, where: Where): string => `${folder(where)}/${ruleId}${LINK_SUFFIX}`;

/** The link's text; null when the rule has none. */
export async function readLinkText(root: string, ruleId: string, where: Where): Promise<string | null> {
  try {
    return (await readFile(path.join(root, linkRel(ruleId, where)), 'utf8')).replace(/^\uFEFF/, '');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** The ids of the rules that have a link, sorted. */
export async function linkedRules(root: string, where: Where): Promise<string[]> {
  const found = await readdir(path.join(root, folder(where))).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [] as string[];
    throw e;
  });
  return found.filter((f) => f.endsWith(LINK_SUFFIX)).map((f) => f.slice(0, -LINK_SUFFIX.length)).sort();
}

/** problems: everything that keeps the code from being followed; link: those of them that are the link's own. */
export type LoadedLink = { code: Code } | { problems: string[]; link: string[] };

/**
 * The link and the code it calls, or everything wrong with it; null when the rule has none. A draft is read as if it
 * already stood where it will be locked. types: also run TypeScript's strict check (default); a locked link passed it
 * when it was accepted.
 */
export async function loadLink(root: string, ruleId: string, where: Where, config: Config, opts: { types?: boolean } = {}): Promise<LoadedLink | null> {
  const source = await readLinkText(root, ruleId, where);
  return source === null ? null : checkLink(root, ruleId, source, config, opts);
}

/** file, name: what an import of the function says (`default` for a default export). definedIn: where its code is. */
export type Linked = { file: string; name: string; definedIn: string };

/**
 * The function a rule's locked link calls, also when that function's own code cannot be followed; null when there is no link
 * or the link itself is not fine. The caller has checked the lock.
 */
export async function linkedFunction(root: string, ruleId: string, config: Config): Promise<Linked | null> {
  const source = await readLinkText(root, ruleId, 'locked');
  if (source === null) return null;
  const rel = linkRel(ruleId, 'locked');
  const read = readLink(root, rel, source, { tsconfig: config.verify.tsconfig, buildOutputs: config.verify.buildOutputs });
  const code = 'code' in read ? read.code : read.link;
  if (!code || ('problems' in read && read.problems.some((p) => p.file === rel)) || notShipped(code, rel, config).length > 0 || linkProblems(code).length > 0) return null;
  const fn = callOf(code);
  if (!fn) return null;
  const as = importedCallee(rel, source);
  const file = as && code.imports.find((i) => i.from === rel && i.spec === as.spec)?.to;
  return as && file ? { file, name: as.name, definedIn: fn.file } : { ...fn, definedIn: fn.file };
}

/** How the link imports the one function it calls. */
function importedCallee(rel: string, source: string): { spec: string; name: string } | null {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.ES2022, true);
  const names = new Map<string, { spec: string; name: string | null }>();
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !s.importClause || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const spec = s.moduleSpecifier.text;
    const { name, namedBindings: b } = s.importClause;
    if (name) names.set(name.text, { spec, name: 'default' });
    if (b && ts.isNamespaceImport(b)) names.set(b.name.text, { spec, name: null });
    else if (b) for (const e of b.elements) names.set(e.name.text, { spec, name: (e.propertyName ?? e.name).text });
  }
  let found: { spec: string; name: string } | null = null;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const f = unwrapped(n.expression);
      const by = ts.isIdentifier(f) ? names.get(f.text) : ts.isPropertyAccessExpression(f) && ts.isIdentifier(f.expression) ? names.get(f.expression.text) : undefined;
      const name = by?.name ?? (ts.isPropertyAccessExpression(f) ? f.name.text : null);
      if (by && name !== null) found = { spec: by.spec, name };
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** `loadLink` for a text that need not be on disk. */
export function checkLink(root: string, ruleId: string, source: string, config: Config, opts: { types?: boolean } = {}): LoadedLink {
  const rel = linkRel(ruleId, 'locked');
  const pragma = /@ts-(nocheck|ignore|expect-error)/.exec(source);
  const own = (problems: string[]): LoadedLink => ({ problems, link: problems });
  if (pragma) return own([`${rel} has ${pragma[0]}: a link must pass TypeScript's strict check`]);
  const read = readLink(root, rel, source, { tsconfig: config.verify.tsconfig, buildOutputs: config.verify.buildOutputs });
  const inLink = 'problems' in read ? read.problems.filter((p) => p.file === rel).map(problemText) : [];
  const code = 'code' in read ? read.code : read.link;
  // Half a link cannot be judged by its rules; what kept it from being read comes first.
  const link = [...inLink, ...(code ? notShipped(code, rel, config) : []), ...(code && inLink.length === 0 ? linkProblems(code).map(problemText) : []), ...(opts.types === false ? [] : typeProblems(root, rel, source, config.verify.tsconfig))];
  if ('code' in read) return link.length > 0 ? own(link) : read;
  return { problems: [...link, ...read.problems.filter((p) => p.file !== rel).map(problemText)], link };
}

/** Files the code comes from that no user ever runs: the reference would agree with itself, and tests prove nothing. */
function notShipped(code: Code, rel: string, config: Config): string[] {
  const evidence = [config.evidenceDir, ...Object.values(config.suites).map((s) => s.evidenceDir)].map((d) => `${d.replace(/\/+$/, '')}/`);
  // Not `fixtures`: a product about matches or lamps may well have such a folder.
  const test = (f: string): boolean => TEST_FILE.test(f) || /(^|\/)(tests?|__tests__|__mocks__)\//i.test(f);
  return code.files
    .filter((f) => f !== rel && (f.startsWith('.lemmata/') || test(f) || evidence.some((d) => f.startsWith(d))))
    .map((f) => `${rel}:1 leads to ${f}, which is not code that ships; link the function the product runs`);
}

/** TypeScript's strict check of the link alone; errors elsewhere in the repo are not the link's. */
function typeProblems(root: string, rel: string, source: string, tsconfig: string | null): string[] {
  const options: ts.CompilerOptions = {
    ...loadOptions(root, tsconfig), strict: true, noEmit: true, skipLibCheck: true,
    // What a link may not trip over: settings about unused names and about what gets written.
    noUnusedLocals: false, noUnusedParameters: false, composite: false, incremental: false, declaration: false, declarationMap: false, rootDir: undefined, tsBuildInfoFile: undefined,
  };
  const file = path.join(root, rel);
  const same = (name: string): boolean => path.resolve(name) === path.resolve(file);
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile: read } = host;
  host.getSourceFile = (name, target, ...rest) => (same(name) ? ts.createSourceFile(name, source, target, true) : getSourceFile.call(host, name, target, ...rest));
  host.fileExists = (name) => same(name) || fileExists.call(host, name);
  host.readFile = (name) => (same(name) ? source : read.call(host, name));
  const program = ts.createProgram([file], options, host);
  const sf = program.getSourceFile(file);
  if (!sf) return [`${rel} cannot be type-checked`];
  return program.getSemanticDiagnostics(sf).map((d) => {
    const line = d.start === undefined ? 1 : sf.getLineAndCharacterOfPosition(d.start).line + 1;
    return `${rel}:${line} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
}
