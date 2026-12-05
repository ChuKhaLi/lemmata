import { existsSync } from 'node:fs';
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
    removeComments: true,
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
 * Body-free, comment-free `.d.ts` text per existing file (keyed by the caller's repo-relative path); nothing is written
 * to disk. Missing files are omitted; unusable files are reported in `failures`; a bad tsconfig throws. `tsconfig` is
 * repo-relative (a package-root suite's own); absent or null = `tsconfig.json`.
 */
export function exportedDeclarations(root: string, files: string[], tsconfig?: string | null): DeclarationResult {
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
    if (!/\.tsx?$/.test(f) || f.endsWith('.d.ts')) {
      failures.push({ file: f, reason: 'not a .ts/.tsx source file' });
      continue;
    }
    abs.set(f, a);
  }
  if (abs.size === 0) return { declarations, failures };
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
    let text: string | undefined;
    const res = program.emit(
      sf,
      (fileName, data) => {
        if (fileName.endsWith('.d.ts')) text = data;
      },
      undefined,
      true,
    );
    if (text === undefined) {
      failures.push({ file: rel, reason: res.diagnostics[0] ? msg(res.diagnostics[0]) : 'no declaration output' });
      continue;
    }
    declarations.set(rel, text);
  }
  return { declarations, failures };
}
