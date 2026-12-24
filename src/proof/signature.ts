import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { secretName, writtenOut } from '../evidence/declarations.js';
import { loadOptions, relatedSources, resolveImport } from '../evidence/imports.js';

const printer = ts.createPrinter({ removeComments: true });
const posix = (p: string): string => p.split(path.sep).join('/');
type TypeNode = ts.TypeAliasDeclaration | ts.InterfaceDeclaration | ts.EnumDeclaration | ts.ClassDeclaration;
type Found = { node: ts.Node; file: string };

/** Looks names up the way the files import them. */
class Sources {
  private readonly files = new Map<string, ts.SourceFile | null>();
  private readonly options: ts.CompilerOptions;
  constructor(private readonly root: string, tsconfig: string | null) {
    this.options = loadOptions(root, tsconfig);
  }

  file(rel: string): ts.SourceFile | null {
    let sf = this.files.get(rel);
    if (sf === undefined) {
      try {
        sf = ts.createSourceFile(rel, readFileSync(path.join(this.root, rel), 'utf8').replace(/^\uFEFF/, ''), ts.ScriptTarget.ES2022, true);
      } catch {
        sf = null;
      }
      this.files.set(rel, sf);
    }
    return sf;
  }

  private target(from: string, spec: string): string | null {
    const found = resolveImport(spec, path.join(this.root, from), this.options, this.root);
    const rel = found === null ? null : posix(path.relative(this.root, found));
    return rel === null || rel.startsWith('../') || path.isAbsolute(rel) || rel.split('/').includes('node_modules') ? null : rel;
  }

  /** A declaration by the name a file uses for it. is: which declarations count. */
  find(file: string, name: string, is: (n: ts.Node) => string | null, seen = new Set<string>()): Found | null {
    const key = `${file}#${name}`;
    const sf = this.file(file);
    if (!sf || seen.has(key)) return null;
    seen.add(key);
    for (const s of sf.statements) {
      for (const n of ts.isVariableStatement(s) ? s.declarationList.declarations : [s]) if (is(n) === name) return { node: n, file };
      if (!ts.isImportDeclaration(s) || !s.importClause || !ts.isStringLiteral(s.moduleSpecifier)) continue;
      const { name: def, namedBindings: b } = s.importClause;
      const from = def?.text === name ? 'default' : b && ts.isNamedImports(b) ? b.elements.filter((e) => e.name.text === name).map((e) => (e.propertyName ?? e.name).text)[0] : undefined;
      const to = from === undefined ? null : this.target(file, s.moduleSpecifier.text);
      if (to !== null) return this.exported(to, from!, is, seen);
    }
    return null;
  }

  /** The module `T` stands for in `import * as T`. */
  whole(file: string, name: string): string | null {
    for (const s of this.file(file)?.statements ?? []) {
      const b = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : undefined;
      if (b && ts.isNamespaceImport(b) && b.name.text === name) return this.target(file, ((s as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral).text);
    }
    return null;
  }

  exported(file: string, name: string, is: (n: ts.Node) => string | null, seen = new Set<string>()): Found | null {
    const sf = this.file(file);
    if (!sf) return null;
    const stars: string[] = [];
    for (const s of sf.statements) {
      if (name === 'default' && ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) && is(s) !== null) return { node: s, file };
      if (name === 'default' && ts.isExportAssignment(s) && ts.isIdentifier(s.expression)) return this.find(file, s.expression.text, is, seen);
      if (!ts.isExportDeclaration(s)) continue;
      const spec = s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : null;
      if (!s.exportClause && spec !== null) stars.push(spec);
      const e = s.exportClause && ts.isNamedExports(s.exportClause) ? s.exportClause.elements.find((x) => x.name.text === name) : undefined;
      if (!e) continue;
      const from = (e.propertyName ?? e.name).text;
      const to = spec === null ? null : this.target(file, spec);
      return spec === null ? this.find(file, from, is, seen) : to === null ? null : this.exported(to, from, is, seen);
    }
    const own = this.find(file, name, is, seen);
    if (own) return own;
    for (const spec of stars) {
      const to = this.target(file, spec);
      const found = to === null ? null : this.exported(to, name, is, seen);
      if (found) return found;
    }
    return null;
  }
}

const bare = (n: ts.Expression): ts.Expression => {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
};
const functionIn = (n: ts.Node): ts.FunctionLikeDeclaration | null => {
  if (ts.isFunctionDeclaration(n)) return n;
  const value = ts.isVariableDeclaration(n) && n.initializer ? bare(n.initializer) : null;
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : null;
};
const typeName = (n: ts.Node): string | null => (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isEnumDeclaration(n) || ts.isClassDeclaration(n) ? (n.name?.text ?? null) : null);
const constName = (n: ts.Node): string | null => (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !functionIn(n) ? n.name.text : null);
const functionName = (n: ts.Node): string | null => {
  if (!functionIn(n)) return null;
  if (ts.isFunctionDeclaration(n)) return n.name?.text ?? 'default';
  return ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) ? n.name.text : null;
};

/**
 * What a function takes and gives, with the types it names, and nothing of what it does: no body, no default, no
 * comment. For the call that writes a rule's cases, so that the input has the fields and values the function takes.
 */
export function signatureOf(root: string, tsconfig: string | null, file: string, name: string): string | null {
  const sources = new Sources(root, tsconfig);
  const found = sources.exported(file, name, functionName);
  if (!found) return null;
  const sf = sources.file(found.file)!;
  const print = (n: ts.Node, from = sf): string => printer.printNode(ts.EmitHint.Unspecified, n, from);
  const said = functionName(found.node)!;
  const lines = new Map<string, string>();
  const collect = (n: ts.Node, at: string): void => {
    let q: ts.EntityName | ts.Expression | null = null;
    if (ts.isTypeReferenceNode(n)) q = n.typeName;
    else if (ts.isExpressionWithTypeArguments(n)) q = n.expression;
    if (q && ts.isIdentifier(q)) type(q.text, sources.find(at, q.text, typeName));
    else if (q && ts.isQualifiedName(q) && ts.isIdentifier(q.left)) {
      const module = sources.whole(at, q.left.text);
      if (module !== null) type(q.right.text, sources.exported(module, q.right.text, typeName));
    } else if (ts.isTypeQueryNode(n) && ts.isIdentifier(n.exprName)) {
      const c = sources.find(at, n.exprName.text, constName);
      const key = `value ${n.exprName.text}`;
      // The same rule as for the declarations evidence is drafted from: no value that may be a secret, none of another file.
      if (c && c.file === found.file && !lines.has(key) && ts.isVariableDeclaration(c.node) && !secretName(c.node.name) && writtenOut(c.node.initializer!)) lines.set(key, `const ${n.exprName.text} = ${print(c.node.initializer!, sources.file(c.file)!)};`);
    }
    ts.forEachChild(n, (x) => collect(x, at));
  };
  const type = (as: string, d: Found | null): void => {
    if (!d || lines.has(as)) return;
    lines.set(as, '');
    const from = sources.file(d.file)!;
    const node = d.node as TypeNode;
    if (ts.isClassDeclaration(node)) {
      // Its fields say what an input holds; its methods say what it does.
      const hidden = (m: ts.ClassElement): boolean => ts.canHaveModifiers(m) && (ts.getModifiers(m) ?? []).some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword || x.kind === ts.SyntaxKind.StaticKeyword);
      const fields = node.members.filter((m): m is ts.PropertyDeclaration => ts.isPropertyDeclaration(m) && !hidden(m) && !ts.isPrivateIdentifier(m.name));
      fields.forEach((m) => m.type && collect(m.type, d.file));
      lines.delete(as);
      lines.set(as, `interface ${as} { ${fields.map((m) => `${print(m.name, from)}${m.questionToken ? '?' : ''}${m.type ? `: ${print(m.type, from)}` : ''}`).join('; ')} }`);
      return;
    }
    collect(node, d.file);
    // Set again last, after the types it needs; under the name the using file knows it by.
    lines.delete(as);
    lines.set(as, print(node, from).replace(/^(export |default |declare )+/, '').replace(/^((?:const )?(?:type|interface|enum) )\w+/, `$1${as}`));
  };
  // A pattern without its defaults: those are decisions of the function.
  const pattern = (n: ts.BindingName): string => {
    if (ts.isIdentifier(n)) return n.text;
    const parts = n.elements.map((e) => (ts.isOmittedExpression(e) ? '' : `${e.dotDotDotToken ? '...' : ''}${e.propertyName ? `${print(e.propertyName)}: ` : ''}${pattern(e.name)}`));
    return ts.isObjectBindingPattern(n) ? `{ ${parts.join(', ')} }` : `[${parts.join(', ')}]`;
  };
  const line = (fn: ts.FunctionLikeDeclaration): string => {
    for (const t of fn.typeParameters ?? []) collect(t, found.file);
    for (const p of fn.parameters) if (p.type) collect(p.type, found.file);
    if (fn.type) collect(fn.type, found.file);
    const params = fn.parameters.map((p) => `${p.dotDotDotToken ? '...' : ''}${pattern(p.name)}${p.questionToken || p.initializer ? '?' : ''}${p.type ? `: ${print(p.type)}` : ''}`);
    const generic = fn.typeParameters ? `<${fn.typeParameters.map((t) => print(t)).join(', ')}>` : '';
    return `${said}${generic}(${params.join(', ')})${fn.type ? `: ${print(fn.type)}` : ''}`;
  };
  let own: string[];
  if (ts.isVariableDeclaration(found.node) && found.node.type) {
    collect(found.node.type, found.file);
    own = [`${said}: ${print(found.node.type)}`];
  } else {
    // The implementation behind overloads is not what callers see.
    const all = ts.isFunctionDeclaration(found.node) ? sf.statements.filter((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && functionName(s) === said) : [functionIn(found.node)!];
    own = (all.some((f) => !f.body) ? all.filter((f) => !f.body) : all).map(line);
  }
  return [...lines.values(), ...own].join('\n');
}

const MAX_ERRORS = 20_000;
/** The error classes that files a function's file imports declare, nearest first, up to a fixed size in all. */
export async function errorClasses(root: string, file: string, evidenceDir: string, tsconfig: string | null): Promise<{ file: string; text: string }[]> {
  const near = new Set((await relatedSources(root, [file], evidenceDir, tsconfig)).filter((f) => /\.[cm]?tsx?$/.test(f) && f !== file));
  const own = await readFile(path.join(root, file), 'utf8');
  const classes: { file: string; name: string; base: string; text: string }[] = [];
  for (const f of near) {
    const text = await readFile(path.join(root, f), 'utf8');
    if (!/\bclass\s+\w+\s+extends\b/.test(text)) continue;
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, true);
    for (const s of sf.statements) {
      const base = ts.isClassDeclaration(s) ? s.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression : undefined;
      if (ts.isClassDeclaration(s) && s.name && base && ts.isIdentifier(base)) classes.push({ file: f, name: s.name.text, base: base.text, text: s.getText(sf) });
    }
  }
  const errors = new Set(['Error', 'RangeError', 'TypeError']);
  for (let before = 0; before < errors.size; ) {
    before = errors.size;
    for (const c of classes) if (errors.has(c.base)) errors.add(c.name);
  }
  // What the function's file names comes first: with much imported, the size runs out on the rest.
  const list = classes.filter((c) => errors.has(c.base)).map((c, i) => ({ ...c, rank: new RegExp(`\\b${c.name}\\b`).test(own) ? 0 : 1, i })).sort((a, b) => a.rank - b.rank || a.i - b.i);
  const named = new Set(list.filter((c) => c.rank === 0).flatMap((c) => [c.file]));
  const out = new Map<string, string[]>();
  let size = 0;
  for (const c of [...list.filter((x) => named.has(x.file)), ...list.filter((x) => !named.has(x.file))]) {
    if (size + c.text.length + 1 > MAX_ERRORS) continue;
    size += c.text.length + 1;
    out.set(c.file, [...(out.get(c.file) ?? []), c.text]);
  }
  return [...out].map(([f, texts]) => ({ file: f, text: classes.filter((c) => c.file === f && texts.includes(c.text)).map((c) => c.text).join('\n') }));
}
