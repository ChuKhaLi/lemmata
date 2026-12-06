import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { isRepoRelativePosixPath } from './contract.js';

export type DeclarationFailure = { file: string; reason: string };
export type DeclarationResult = { declarations: Map<string, string>; failures: DeclarationFailure[] };

const msg = (d: ts.Diagnostic) => ts.flattenDiagnosticMessageText(d.messageText, ' ');

function compilerOptions(root: string, tsconfig: string): ts.CompilerOptions {
  const configPath = path.join(root, ...tsconfig.split('/'));
  let base: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    skipLibCheck: true,
  };
  if (existsSync(configPath)) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error) throw new Error(`Cannot read ${configPath}: ${msg(read.error)}`);
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath), undefined, configPath);
    // TS18003 (no inputs found) is irrelevant: root names are passed explicitly.
    const errors = parsed.errors.filter((e) => e.code !== 18003);
    if (errors.length > 0) throw new Error(`Invalid ${configPath}: ${msg(errors[0]!)}`);
    base = parsed.options;
  }
  return {
    ...base,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    removeComments: false,
    composite: false,
    incremental: false,
    tsBuildInfoFile: undefined,
    declarationMap: false,
    sourceMap: false,
    outDir: undefined,
    declarationDir: undefined,
    noEmitOnError: false,
  };
}

/**
 * `.d.ts` output keeps the string values of constants and class fields: a literal initializer
 * (`export declare const API_KEY = "sk-...";`) or a literal type (`as const`: `readonly apiKey: "sk-..."`). In those
 * value positions strings are declared as `string`, so a hardcoded key in a constant never reaches the model. Type
 * aliases and interfaces keep their string literals (`kind: "circle"`); numbers and booleans stay (rules pin them).
 * Not covered: string enums and literal function return types (documented in docs/config.md).
 */
const redactStrings: ts.TransformerFactory<ts.SourceFile | ts.Bundle> = (ctx) => {
  const f = ctx.factory;
  const isStringValue = (e: ts.Expression | undefined): boolean => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));
  const widen = (node: ts.Node): ts.Node =>
    ts.isLiteralTypeNode(node) && (ts.isStringLiteral(node.literal) || ts.isNoSubstitutionTemplateLiteral(node.literal))
      ? f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword)
      : ts.visitEachChild(node, widen, ctx);
  const valueType = (type: ts.TypeNode | undefined, init: ts.Expression | undefined): ts.TypeNode | undefined =>
    isStringValue(init) ? f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword) : type && (ts.visitNode(type, widen) as ts.TypeNode);
  const keptInit = (init: ts.Expression | undefined) => (isStringValue(init) ? undefined : init);
  const visit = (node: ts.Node): ts.Node => {
    if (ts.isVariableDeclaration(node)) {
      return f.updateVariableDeclaration(node, node.name, node.exclamationToken, valueType(node.type, node.initializer), keptInit(node.initializer));
    }
    if (ts.isPropertyDeclaration(node)) {
      return f.updatePropertyDeclaration(node, node.modifiers, node.name, node.questionToken ?? node.exclamationToken, valueType(node.type, node.initializer), keptInit(node.initializer));
    }
    return ts.visitEachChild(node, visit, ctx);
  };
  return (root) => ts.visitNode(root, visit) as typeof root;
};

/** Nodes whose doc comments describe data (what a type or field means): the writer needs them to build inputs. */
const keepsDocs = (n: ts.Node): boolean =>
  ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isPropertySignature(n) || ts.isIndexSignatureDeclaration(n) ||
  ts.isEnumDeclaration(n) || ts.isEnumMember(n);

/** Whether the source comments in front of `n` hold an `@example` (code that would reach the writer). */
function hasExample(n: ts.Node): boolean {
  const original = ts.getOriginalNode(n);
  const text = original.getSourceFile?.()?.text;
  if (text === undefined || original.pos < 0) return false;
  return (ts.getLeadingCommentRanges(text, original.pos) ?? []).some((r) => text.slice(r.pos, r.end).includes('@example'));
}

/**
 * Comments on functions, classes, methods and variables describe the code's own behavior: a test built on them would
 * check what the code claims instead of what the spec demands, so only type docs are kept (an `@example` drops them).
 */
const keepTypeDocs: ts.TransformerFactory<ts.SourceFile | ts.Bundle> = (ctx) => {
  const visit = (node: ts.Node): ts.Node => {
    if (!keepsDocs(node) || hasExample(node)) ts.setCommentRange(node, { pos: -1, end: -1 });
    return ts.visitEachChild(node, visit, ctx);
  };
  return (root) => (ts.isSourceFile(root) ? ts.visitEachChild(root, visit, ctx) : root) as typeof root;
};

const TEST_FILE =/\.(?:test|spec)\.[cm]?tsx?$/;

/**
 * In-repo `.ts`/`.tsx` sources that `files` import (import, `export ... from`, `import()`), resolved with the same
 * compiler options as `exportedDeclarations` (so tsconfig `paths` and `.js` specifiers work). One hop only. Never
 * returns an input, a `.d.ts`, a test file, anything under `node_modules`, `.lemmata/` or `skipDirs`, or a file
 * whose resolved path is outside the repo. Missing and non-TypeScript inputs are ignored. Sorted repo-relative paths.
 */
export function importedModules(root: string, files: string[], tsconfig?: string | null, skipDirs: string[] = []): string[] {
  const options = compilerOptions(root, tsconfig ?? 'tsconfig.json');
  const rootAbs = path.resolve(root);
  const inputs = new Set(files);
  const skip = ['.lemmata', ...skipDirs].map((d) => d.replace(/\/+$/, ''));
  const out = new Set<string>();
  const realRoot = realpathSync.native(rootAbs);
  const insideRealRoot = (file: string): boolean => {
    let real: string;
    try {
      real = realpathSync.native(file);
    } catch {
      return false;
    }
    const r = path.relative(realRoot, real);
    return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
  };
  for (const f of files) {
    if (!isRepoRelativePosixPath(f) || !/\.tsx?$/.test(f) || f.endsWith('.d.ts')) continue;
    const a = path.resolve(rootAbs, f);
    const relIn = path.relative(rootAbs, a);
    if (relIn.startsWith('..') || path.isAbsolute(relIn) || !existsSync(a)) continue;
    const text = ts.sys.readFile(a);
    if (text === undefined) continue;
    for (const imp of ts.preProcessFile(text, true, true).importedFiles) {
      const resolved = ts.resolveModuleName(imp.fileName, a, options, ts.sys).resolvedModule;
      if (!resolved) continue;
      const rel = path.relative(rootAbs, path.resolve(resolved.resolvedFileName)).split(path.sep).join('/');
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (rel.split('/').includes('node_modules') || resolved.isExternalLibraryImport) continue;
      if (!/\.tsx?$/.test(rel) || rel.endsWith('.d.ts') || TEST_FILE.test(rel)) continue;
      if (skip.some((d) => rel === d || rel.startsWith(`${d}/`))) continue;
      if (inputs.has(rel) || out.has(rel)) continue;
      // Relative and `paths` resolutions keep link paths: a junction or symlink inside the repo can point outside it.
      if (!insideRealRoot(resolved.resolvedFileName)) continue;
      out.add(rel);
    }
  }
  return [...out].sort();
}

/**
 * Body-free, comment-free `.d.ts` text per existing file (keyed by the caller's repo-relative path); nothing is written
 * to disk. Missing files are omitted; unusable files are reported in `failures`; a bad tsconfig throws. `tsconfig` is
 * repo-relative (a package-root suite's own); absent or null = `tsconfig.json`.
 */
export function exportedDeclarations(
  root: string,
  files: string[],
  tsconfig?: string | null,
  /** allComments: keep every comment (the spec's own evidence helpers); otherwise only type docs survive. */
  opts: { allComments?: boolean } = {},
): DeclarationResult {
  const declarations = new Map<string, string>();
  const failures: DeclarationFailure[] = [];
  const options = compilerOptions(root, tsconfig ?? 'tsconfig.json');
  const rootAbs = path.resolve(root);
  const abs = new Map<string, string>();
  for (const f of files) {
    const a = path.resolve(rootAbs, f);
    const rel = path.relative(rootAbs, a);
    if (!isRepoRelativePosixPath(f) || rel.startsWith('..') || path.isAbsolute(rel)) {
      failures.push({ file: f, reason: 'outside the repository' });
      continue;
    }
    if (!existsSync(a)) continue;
    if (!/\.tsx?$/.test(f)) {
      failures.push({ file: f, reason: 'not a .ts/.tsx source file' });
      continue;
    }
    abs.set(f, a);
  }
  if (abs.size === 0) return { declarations, failures };
  const transformers = opts.allComments ? [redactStrings] : [redactStrings, keepTypeDocs];
  const program = ts.createProgram({ rootNames: [...abs.values()], options });
  for (const [rel, a] of abs) {
    const sf = program.getSourceFile(a);
    if (!sf) {
      failures.push({ file: rel, reason: 'not part of the program' });
      continue;
    }
    const syn = program.getSyntacticDiagnostics(sf);
    if (syn.length > 0) {
      failures.push({ file: rel, reason: msg(syn[0]!) });
      continue;
    }
    // A .d.ts (e.g. a test env's binding types) emits nothing: it already is declarations. The same transforms apply,
    // so its string values and non-type comments never reach the writer either.
    if (sf.isDeclarationFile) {
      // Re-parsed with parent pointers: the comment transform walks from a node to its source file.
      const parsed = ts.createSourceFile(sf.fileName, sf.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const out = ts.transform(parsed, transformers as ts.TransformerFactory<ts.SourceFile>[]);
      declarations.set(rel, ts.createPrinter({ removeComments: false }).printFile(out.transformed[0]!));
      out.dispose();
      continue;
    }
    let text: string | undefined;
    const res = program.emit(
      sf,
      (fileName, data) => {
        if (fileName.endsWith('.d.ts')) text = data;
      },
      undefined,
      true,
      { afterDeclarations: transformers },
    );
    if (text === undefined) {
      failures.push({ file: rel, reason: res.diagnostics[0] ? msg(res.diagnostics[0]) : 'no declaration output' });
      continue;
    }
    declarations.set(rel, text);
  }
  return { declarations, failures };
}
