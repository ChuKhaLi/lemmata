import ts from 'typescript';

const TS_EXT = /\.(tsx?|jsx?|mjs|cjs)$/;

/** Top-level declared or exported names of a source file, for the file-to-rule mapping prompt. */
export function topLevelNames(path: string, text: string): string[] {
  const names: string[] = [];
  if (TS_EXT.test(path)) {
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
    for (const st of sf.statements) {
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
      } else if (
        (ts.isFunctionDeclaration(st) ||
          ts.isClassDeclaration(st) ||
          ts.isInterfaceDeclaration(st) ||
          ts.isTypeAliasDeclaration(st) ||
          ts.isEnumDeclaration(st)) &&
        st.name
      ) {
        names.push(st.name.text);
      } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const e of st.exportClause.elements) names.push(e.name.text);
      }
    }
  } else if (path.endsWith('.py')) {
    for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+(\w+)/gm)) names.push(m[1]!);
  }
  return [...new Set(names)];
}
