import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type { Config } from '../config.js';
import { loadOptions } from '../evidence/imports.js';
import { linkProblems } from './linkRules.js';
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

/**
 * The link and the code it calls, or everything wrong with it; null when the rule has none. A draft is read as if it
 * already stood where it will be locked. types: also run TypeScript's strict check (default); a locked link passed it
 * when it was accepted.
 */
export async function loadLink(root: string, ruleId: string, where: Where, config: Config, opts: { types?: boolean } = {}): Promise<{ code: Code } | { problems: string[] } | null> {
  const source = await readLinkText(root, ruleId, where);
  if (source === null) return null;
  const rel = linkRel(ruleId, 'locked');
  const pragma = /@ts-(nocheck|ignore|expect-error)/.exec(source);
  if (pragma) return { problems: [`${rel} has ${pragma[0]}: a link must pass TypeScript's strict check`] };
  const read = readLink(root, rel, source, { tsconfig: null, buildOutputs: config.verify.buildOutputs });
  if ('problems' in read) return { problems: read.problems.map(problemText) };
  const problems = [...linkProblems(read.code).map(problemText), ...(opts.types === false ? [] : typeProblems(root, rel, source))];
  return problems.length > 0 ? { problems } : read;
}

/** TypeScript's strict check of the link alone; errors elsewhere in the repo are not the link's. */
function typeProblems(root: string, rel: string, source: string): string[] {
  const options: ts.CompilerOptions = {
    ...loadOptions(root), strict: true, noEmit: true, skipLibCheck: true,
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
