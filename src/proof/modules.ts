import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { globSync } from 'tinyglobby';
import ts from 'typescript';
import { DECL, isTestCode, loadOptions, resolveImport } from '../evidence/imports.js';

export type Problem = { file: string; line: number; why: string };

const posix = (p: string): string => p.split(path.sep).join('/');
const real = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** What a file's top level says a name is. */
export type Top =
  | { k: 'function'; node: ts.FunctionDeclaration }
  | { k: 'const'; node: ts.VariableDeclaration }
  | { k: 'class'; node: ts.ClassDeclaration }
  | { k: 'import'; spec: string; name: string }
  | { k: 'other'; what: string };
export type Found = { file: string; name: string; top: Exclude<Top, { k: 'import' }> };

type File = {
  rel: string;
  sf: ts.SourceFile;
  names: Map<string, Top>;
  /** Exported name -> local name, or a name of another module. */
  exports: Map<string, { local: string } | { spec: string; name: string }>;
  stars: string[];
};

const has = (n: ts.Node, kind: ts.SyntaxKind): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === kind);

function index(rel: string, sf: ts.SourceFile): File {
  const f: File = { rel, sf, names: new Map(), exports: new Map(), stars: [] };
  const put = (name: string, top: Top, s: ts.Statement): void => {
    // An overload has no body; the implementation follows it.
    const old = f.names.get(name);
    if (!(old && top.k === 'function' && !top.node.body)) f.names.set(name, top);
    if (has(s, ts.SyntaxKind.ExportKeyword)) f.exports.set(has(s, ts.SyntaxKind.DefaultKeyword) ? 'default' : name, { local: name });
  };
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s)) put(s.name?.text ?? 'default', { k: 'function', node: s }, s);
    else if (ts.isClassDeclaration(s)) put(s.name?.text ?? 'default', { k: 'class', node: s }, s);
    else if (ts.isEnumDeclaration(s)) put(s.name.text, { k: 'other', what: 'an enum' }, s);
    else if (ts.isVariableStatement(s)) {
      const constant = (s.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
      for (const d of s.declarationList.declarations) {
        const names: string[] = [];
        const walk = (n: ts.BindingName): void => {
          if (ts.isIdentifier(n)) names.push(n.text);
          else for (const e of n.elements) if (ts.isBindingElement(e)) walk(e.name);
        };
        walk(d.name);
        for (const n of names) {
          const plain = constant && ts.isIdentifier(d.name) && d.initializer !== undefined;
          put(n, plain ? { k: 'const', node: d } : { k: 'other', what: constant ? 'a constant taken out of another value' : 'a top-level let or var, which can change' }, s);
        }
      }
    } else if (ts.isImportDeclaration(s) && s.importClause && !s.importClause.isTypeOnly && ts.isStringLiteral(s.moduleSpecifier)) {
      const spec = s.moduleSpecifier.text;
      const { name, namedBindings: b } = s.importClause;
      if (name) f.names.set(name.text, { k: 'import', spec, name: 'default' });
      if (b && ts.isNamespaceImport(b)) f.names.set(b.name.text, { k: 'import', spec, name: '*' });
      if (b && ts.isNamedImports(b)) for (const e of b.elements) if (!e.isTypeOnly) f.names.set(e.name.text, { k: 'import', spec, name: (e.propertyName ?? e.name).text });
    } else if (ts.isExportDeclaration(s) && !s.isTypeOnly) {
      const spec = s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : null;
      if (!s.exportClause) {
        if (spec !== null) f.stars.push(spec);
      } else if (ts.isNamedExports(s.exportClause)) {
        for (const e of s.exportClause.elements) {
          const from = (e.propertyName ?? e.name).text;
          f.exports.set(e.name.text, spec === null ? { local: from } : { spec, name: from });
        }
      }
    } else if (ts.isExportAssignment(s) && ts.isIdentifier(s.expression)) f.exports.set('default', { local: s.expression.text });
  }
  return f;
}

/** The repo's modules as a proof reads them. One per reading: files are parsed once and never watched. */
export class Modules {
  readonly read = new Set<string>();
  private readonly root: string;
  private readonly options: ts.CompilerOptions;
  private readonly files = new Map<string, File>();
  private readonly generated: Set<string>;

  /** given: texts that stand in for files, by repo-relative path (the link itself, which may only be a draft). */
  constructor(root: string, tsconfig: string | null, buildOutputs: string[], private readonly given: ReadonlyMap<string, string>) {
    this.root = real(root);
    this.options = loadOptions(this.root, tsconfig);
    this.generated = new Set(buildOutputs.length > 0 ? globSync(buildOutputs, { cwd: this.root, dot: true, onlyFiles: true }).map((f) => fold(posix(f))) : []);
  }

  file(rel: string): File {
    let f = this.files.get(rel);
    if (!f) {
      const text = this.given.get(rel) ?? readFileSync(path.join(this.root, rel), 'utf8');
      const kind = /\.[cm]?js$/.test(rel) ? ts.ScriptKind.JS : rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      f = index(rel, ts.createSourceFile(rel, text.replace(/^\uFEFF/, ''), ts.ScriptTarget.ES2022, true, kind));
      this.files.set(rel, f);
    }
    return f;
  }

  /** The repo file an import means. */
  resolve(from: string, spec: string): { file: string } | { why: string } {
    const found = resolveImport(spec, path.join(this.root, from), this.options, this.root);
    if (found === null) return { why: spec.startsWith('.') ? `imports ${spec}, which is not found` : `uses ${spec}, a package; a proof reads only the repo's own source` };
    const rel = posix(path.relative(this.root, real(found)));
    if (rel.startsWith('../') || path.isAbsolute(rel)) return { why: `imports ${spec}, which is outside the repo` };
    if (rel.split('/').includes('node_modules')) return { why: `uses ${spec}, a package; a proof reads only the repo's own source` };
    if (this.generated.has(fold(rel))) return { why: `imports ${rel}, a generated file (verify.buildOutputs)` };
    if (DECL.test(rel) || !/\.[cm]?tsx?$/.test(rel)) return { why: `imports ${rel}, which is not TypeScript source` };
    return { file: rel };
  }

  /** Where a top-level name of a file is really declared, through imports and re-exports. */
  find(file: string, name: string): Found | { why: string } | null {
    const top = this.file(file).names.get(name);
    if (!top) return null;
    this.read.add(file);
    if (top.k !== 'import') return { file, name, top };
    if (top.name === '*') return { why: `uses \`import * as ${name}\`; import what it needs by name` };
    const to = this.resolve(file, top.spec);
    return 'why' in to ? to : this.exported(to.file, top.name, new Set());
  }

  private exported(file: string, name: string, seen: Set<string>): Found | { why: string } {
    const none = { why: `imports ${name} from ${file}, which has no export ${name}` };
    if (seen.has(`${file}#${name}`)) return none;
    seen.add(`${file}#${name}`);
    const f = this.file(file);
    const e = f.exports.get(name);
    if (e && 'local' in e) return this.find(file, e.local) ?? none;
    const next = (spec: string, as: string): Found | { why: string } => {
      const to = this.resolve(file, spec);
      if ('why' in to) return to;
      const found = this.exported(to.file, as, seen);
      if (!('why' in found)) this.read.add(file);
      return found;
    };
    if (e) return next(e.spec, e.name);
    if (name === 'default') return none;
    for (const s of f.stars) {
      const found = next(s, name);
      if (!('why' in found)) return found;
    }
    return none;
  }

  /** The first place that changes the constant through its name, or null. */
  changed(file: string, name: string): Problem | null {
    const id = `${file}#${name}`;
    // A module can export the constant again under a new name, which its importers then use.
    const spellings = new Set([name]);
    const all = this.sources();
    for (let before = 0; before < spellings.size; ) {
      before = spellings.size;
      for (const { rel, text } of all) {
        if (![...spellings].some((s) => text.includes(s))) continue;
        for (const exportedAs of this.file(rel).exports.keys()) if (!spellings.has(exportedAs) && exportedAs !== 'default' && this.means(this.exported(rel, exportedAs, new Set()), id)) spellings.add(exportedAs);
      }
    }
    for (const { rel, text } of all) {
      if (![...spellings].some((s) => text.includes(s))) continue;
      const f = this.file(rel);
      const locals = new Set<string>();
      const spaces = new Map<string, string>();
      for (const [local, top] of f.names) {
        if (top.k === 'import' && top.name === '*') {
          const to = this.resolve(rel, top.spec);
          if ('file' in to) spaces.set(local, to.file);
        } else if ((rel === file && local === name) || (top.k === 'import' && this.means(this.quiet(rel, local), id))) locals.add(local);
      }
      if (locals.size === 0 && spaces.size === 0) continue;
      const hit = firstChange(f.sf, (n) => {
        if (ts.isIdentifier(n)) return locals.has(n.text) && !hidden(n);
        return ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && spaces.has(n.expression.text) && !hidden(n.expression)
          && this.means(this.exported(spaces.get(n.expression.text)!, n.name.text, new Set()), id);
      });
      if (hit) return { file: rel, line: f.sf.getLineAndCharacterOfPosition(hit.getStart(f.sf)).line + 1, why: `changes ${name} of ${file}, so its value is not fixed` };
    }
    return null;
  }

  private means(found: Found | { why: string } | null, id: string): boolean {
    return found !== null && !('why' in found) && `${found.file}#${found.name}` === id;
  }

  /** `find` without counting the file as read. */
  private quiet(file: string, name: string): Found | { why: string } | null {
    const before = [...this.read];
    const found = this.find(file, name);
    this.read.clear();
    for (const f of before) this.read.add(f);
    return found;
  }

  private cached: { rel: string; text: string }[] | null = null;
  /** Every source file of the repo that ships: tests change constants only while they run. */
  private sources(): { rel: string; text: string }[] {
    this.cached ??= globSync(['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'], { cwd: this.root, ignore: ['**/node_modules/**', '**/*.d.ts', '**/.*/**'], onlyFiles: true })
      .map(posix)
      .filter((f) => !isTestCode(f))
      .sort()
      .map((rel) => ({ rel, text: readFileSync(path.join(this.root, rel), 'utf8') }));
    return this.cached;
  }
}

const CHANGERS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
const OBJECT_CHANGERS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']);

/** The value a chain of field accesses starts from: `A` in `A[0].b!.c`. */
function startOf(n: ts.Expression, is: (n: ts.Node) => boolean): boolean {
  for (;;) {
    if (is(n)) return true;
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
    else return false;
  }
}

function firstChange(sf: ts.SourceFile, is: (n: ts.Node) => boolean): ts.Node | null {
  const K = ts.SyntaxKind;
  const changes = (n: ts.Node): boolean => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) return targets(n.left);
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken)) return startOf(n.operand as ts.Expression, is);
    if (ts.isDeleteExpression(n)) return startOf(n.expression, is);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const { expression: on, name } = n.expression;
      if (CHANGERS.has(name.text) && startOf(on, is)) return true;
      return ts.isIdentifier(on) && (on.text === 'Object' || on.text === 'Reflect') && OBJECT_CHANGERS.has(name.text) && n.arguments[0] !== undefined && startOf(n.arguments[0], is);
    }
    return false;
  };
  /** `[A[0], x] = ...` and `({ a: A.b } = ...)` write as well. */
  const targets = (n: ts.Expression): boolean => {
    if (startOf(n, is)) return true;
    if (ts.isArrayLiteralExpression(n)) return n.elements.some((e) => targets(ts.isSpreadElement(e) ? e.expression : e));
    if (ts.isObjectLiteralExpression(n)) return n.properties.some((p) => (ts.isPropertyAssignment(p) ? targets(p.initializer) : ts.isSpreadAssignment(p) && targets(p.expression)));
    return false;
  };
  const walk = (n: ts.Node): ts.Node | null => (changes(n) ? n : (ts.forEachChild(n, (c) => walk(c) ?? undefined) ?? null));
  return walk(sf);
}

/** Whether a parameter or local of an enclosing function or block has the identifier's name. */
function hidden(id: ts.Identifier): boolean {
  const names = (n: ts.BindingName): boolean => (ts.isIdentifier(n) ? n.text === id.text : n.elements.some((e) => ts.isBindingElement(e) && names(e.name)));
  const list = (l: ts.Node | undefined): boolean => l !== undefined && ts.isVariableDeclarationList(l) && l.declarations.some((d) => names(d.name));
  for (let n: ts.Node = id.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isFunctionLike(n) && n.parameters.some((p) => names(p.name))) return true;
    if (ts.isBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      if (n.statements.some((s) => (ts.isVariableStatement(s) ? list(s.declarationList) : (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name?.text === id.text))) return true;
    }
    if ((ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) && list(n.initializer)) return true;
    if (ts.isCatchClause(n) && n.variableDeclaration && names(n.variableDeclaration.name)) return true;
  }
  return false;
}
