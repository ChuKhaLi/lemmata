import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'tinyglobby';
import ts from 'typescript';
import { ruleIdsInSource } from '../evidence/ruleIds.js';

/** Names a module exports directly (declarations and `export { a, b }`); `export *` is not followed. */
export function exportedNames(text: string): Set<string> {
  const sf = ts.createSourceFile('m.ts', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) out.add(e.name.text);
      continue;
    }
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.add(d.name.text);
    } else if (
      (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      out.add(st.name.text);
    }
  }
  return out;
}

/** The repo-relative module a relative import from `fromFile` points at, as candidate file paths. */
function candidates(fromFile: string, spec: string): string[] {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)).replace(/\.(c|m)?js$/, '');
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`];
}

/**
 * For each module path, the names the evidence files import from it, with the importing file.
 * onlyRules: skip files that name rule ids but none of these (verify `only` never runs them); files naming
 * no rule id (helpers) are always kept, since an in-scope test may import them.
 */
export async function evidenceImports(
  root: string,
  evidenceDirs: string[],
  modules: string[],
  onlyRules?: readonly string[],
): Promise<Map<string, { name: string; file: string }[]>> {
  const out = new Map<string, { name: string; file: string }[]>();
  const wanted = new Set(modules);
  const only = onlyRules === undefined ? null : new Set(onlyRules);
  const dirs = evidenceDirs.map((d) => d.replace(/\/+$/, ''));
  const files = await glob(dirs.map((dir) => `${dir}/**/*.{ts,tsx}`), { cwd: root, onlyFiles: true, ignore: ['**/node_modules/**'] });
  for (const f of [...new Set(files)].sort()) {
    const text = await readFile(path.join(root, f), 'utf8').catch(() => '');
    if (only !== null) {
      const ids = ruleIdsInSource(text);
      if (ids.length > 0 && !ids.some((id) => only.has(id))) continue;
    }
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const spec = st.moduleSpecifier.text;
      if (!spec.startsWith('.')) continue;
      const target = candidates(f, spec).find((c) => wanted.has(c));
      const named = st.importClause?.namedBindings;
      if (target === undefined || !named || !ts.isNamedImports(named)) continue;
      for (const el of named.elements) {
        const name = (el.propertyName ?? el.name).text;
        out.set(target, [...(out.get(target) ?? []), { name, file: f }]);
      }
    }
  }
  return out;
}
