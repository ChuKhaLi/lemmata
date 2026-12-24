import ts from 'typescript';

/**
 * What a function takes and gives, with the types it names, and nothing of what it does: no body, no comment. For the
 * call that writes a rule's cases, so that the input has the fields and values the function takes.
 * files: the function's own file first, then files whose types it may use.
 */
export function signatureOf(name: string, files: { file: string; text: string }[]): string | null {
  const printer = ts.createPrinter({ removeComments: true });
  const parsed = files.map((f) => ts.createSourceFile(f.file, f.text, ts.ScriptTarget.ES2022, true));
  const types = new Map<string, { node: ts.Node; sf: ts.SourceFile }>();
  // The function's own file wins over a type of the same name elsewhere.
  for (const sf of [...parsed].reverse()) {
    for (const s of sf.statements) if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isEnumDeclaration(s)) types.set(s.name.text, { node: s, sf });
  }
  const own = parsed[0];
  const fn = own && functionNamed(own, name);
  if (!own || !fn) return null;
  const print = (n: ts.Node, sf: ts.SourceFile): string => printer.printNode(ts.EmitHint.Unspecified, n, sf);
  const params = fn.parameters.map((p) => `${print(p.name, own)}${p.questionToken || p.initializer ? '?' : ''}${p.type ? `: ${print(p.type, own)}` : ''}`);
  const line = `${name}(${params.join(', ')})${fn.type ? `: ${print(fn.type, own)}` : ''}`;
  const used = new Map<string, string>();
  const collect = (n: ts.Node): void => {
    const ref = ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) ? n.typeName.text : ts.isExpressionWithTypeArguments(n) && ts.isIdentifier(n.expression) ? n.expression.text : null;
    const t = ref === null ? undefined : types.get(ref);
    if (t && !used.has(ref!)) {
      used.set(ref!, '');
      collect(t.node);
      used.set(ref!, print(t.node, t.sf).replace(/^(export |declare )+/, ''));
    }
    ts.forEachChild(n, collect);
  };
  for (const p of fn.parameters) if (p.type) collect(p.type);
  if (fn.type) collect(fn.type);
  return [...used.values(), line].join('\n');
}

function functionNamed(sf: ts.SourceFile, name: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null;
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && s.name?.text === name) found = s;
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) found = d.initializer;
    }
  }
  return found;
}
