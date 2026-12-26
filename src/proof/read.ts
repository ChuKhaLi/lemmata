import ts from 'typescript';
import type { Expr, Program, Stmt } from '../reference/tree.js';
import { ENTRY } from '../reference/tree.js';
import { Modules, type Found, type Problem } from './modules.js';
import { BUILTIN_ERRORS, type At, type Code, type CodeClass, type CodeExpr, type CodeFn, type CodeStmt, type Param, type Pattern } from './tree.js';

export type { Problem } from './modules.js';
export const problemText = (p: Problem): string => `${p.file}:${p.line} ${p.why}`;

const K = ts.SyntaxKind;
const COMPARE = new Map<ts.SyntaxKind, '===' | '!==' | '<' | '<=' | '>' | '>='>([
  [K.EqualsEqualsEqualsToken, '==='], [K.ExclamationEqualsEqualsToken, '!=='], [K.LessThanToken, '<'],
  [K.LessThanEqualsToken, '<='], [K.GreaterThanToken, '>'], [K.GreaterThanEqualsToken, '>='],
]);
const ARITH = new Map<ts.SyntaxKind, '+' | '-' | '*' | '%'>([[K.PlusToken, '+'], [K.MinusToken, '-'], [K.AsteriskToken, '*'], [K.PercentToken, '%']]);
const ASSIGN_ARITH = new Map<ts.SyntaxKind, '+' | '-' | '*' | '%'>([[K.PlusEqualsToken, '+'], [K.MinusEqualsToken, '-'], [K.AsteriskEqualsToken, '*'], [K.PercentEqualsToken, '%']]);
const LOGIC = new Map<ts.SyntaxKind, '&&' | '||' | '??'>([[K.AmpersandAmpersandToken, '&&'], [K.BarBarToken, '||'], [K.QuestionQuestionToken, '??']]);
/** Names whose meaning the reader takes as fixed. */
const RESERVED = new Set<string>(['undefined', 'Math', 'Number', 'Date', 'Object', 'Reflect', 'NaN', 'Infinity', 'globalThis', 'arguments', 'eval', '__proto__', ...BUILTIN_ERRORS]);
const MAX_SRC = 60;
/** The reader and the executor recurse. */
const MAX_DEPTH = 200;
const CAP = 'maxItems';

/** Thrown at the first refused node of a statement; the walk goes on with the next one. */
class Refused extends Error {}

type Scope = { names: Map<string, 'pending' | 'ready'>; up: Scope | null };

/**
 * Reads a link and everything it reaches. rel: where the link stands or will stand; source: its text, which need not be
 * on disk. Every refusal in the code reached is listed, in reading order; `link` is then the code as far as it was read,
 * when the link itself was.
 */
export function readLink(root: string, rel: string, source: string, opts: { tsconfig: string | null; buildOutputs: string[] }): { code: Code } | { problems: Problem[]; link?: Code } {
  try {
    return new Reader(new Modules(root, opts.tsconfig, opts.buildOutputs, new Map([[rel, source]])), rel).run();
  } catch (e) {
    // TypeScript's own parser recurses without a limit.
    if (e instanceof RangeError) return { problems: [{ file: rel, line: 1, why: 'or code it uses is nested too deeply' }] };
    throw e;
  }
}

class Reader {
  private readonly problems: Problem[] = [];
  private readonly functions = new Map<string, CodeFn>();
  private readonly constants = new Map<string, CodeExpr>();
  private readonly classes = new Map<string, CodeClass>();
  /** Ids being read, outermost first: meeting one again is recursion. */
  private readonly open: string[] = [];
  private readonly done = new Set<string>();
  private readonly checked = new Set<string>();
  /** Functions, classes and constants that hold objects or lists: whether anything changes them is asked once every file is known. */
  private readonly fixed: Found[] = [];
  private file = '';
  private depth = 0;

  constructor(private readonly modules: Modules, private readonly link: string) {}

  run(): { code: Code } | { problems: Problem[]; link?: Code } {
    const { sf } = this.modules.file(this.link);
    this.file = this.link;
    if (this.brokenSyntax(this.link)) return { problems: this.problems };
    const entry = this.modules.find(this.link, 'link');
    const exported = (n: ts.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === K.ExportKeyword);
    if (entry === null || 'why' in entry || entry.file !== this.link || entry.top.k !== 'function' || !exported(entry.top.node) || entry.top.node.parameters.length !== 1) {
      return { problems: [{ file: this.link, line: 1, why: 'must export one function `link` with one parameter, the input' }] };
    }
    const maxItems = this.cap(sf);
    this.need(entry);
    for (const c of this.fixed) {
      const changed = c.top.k === 'function' ? this.modules.reassigned(c.file, c.name) : this.modules.changed(c.file, c.name);
      if (changed) this.problems.push(changed);
    }
    const code: Code = { entry: `${this.link}#link`, functions: this.functions, constants: this.constants, classes: this.classes, files: [...this.modules.read].sort(), imports: [...this.modules.followed.values()], maxItems };
    if (this.problems.length === 0) return { code };
    return { problems: this.problems, ...(code.functions.has(code.entry) ? { link: code } : {}) };
  }

  private cap(sf: ts.SourceFile): number | null {
    const top = this.modules.file(this.link).names.get(CAP);
    if (!top) return null;
    const value = top.k === 'const' ? top.node.initializer : undefined;
    const n = value && ts.isNumericLiteral(value) ? Number(value.text.replaceAll('_', '')) : NaN;
    if (Number.isSafeInteger(n) && n > 0) return n;
    this.problems.push({ file: this.link, line: value ? sf.getLineAndCharacterOfPosition(value.getStart(sf)).line + 1 : 1, why: `${CAP} must be a whole number above 0, written out` });
    return null;
  }

  private brokenSyntax(file: string): boolean {
    if (this.checked.has(file)) return false;
    this.checked.add(file);
    const { sf } = this.modules.file(file);
    const found = (sf as unknown as { parseDiagnostics: ts.DiagnosticWithLocation[] }).parseDiagnostics;
    for (const d of found) this.problems.push({ file, line: sf.getLineAndCharacterOfPosition(d.start).line + 1, why: ts.flattenDiagnosticMessageText(d.messageText, ' ') });
    return found.length > 0;
  }

  private at(n: ts.Node): At {
    const { sf } = this.modules.file(this.file);
    const text = n.getText(sf).replace(/\s+/g, ' ');
    return { file: this.file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, src: text.length > MAX_SRC ? `${text.slice(0, MAX_SRC)}...` : text };
  }

  private refuse(n: ts.Node, why: string): never {
    const { file, line } = this.at(n);
    if (!this.problems.some((p) => p.file === file && p.line === line && p.why === why)) this.problems.push({ file, line, why });
    throw new Refused();
  }

  /** Runs work that may be refused; what follows it is still read. */
  private guarded(work: () => void): void {
    const { depth } = this;
    try {
      work();
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      this.depth = depth;
    }
  }

  // --- top level

  /** Reads a declaration once and gives its id. */
  private need(found: Found): string {
    const id = `${found.file}#${found.name}`;
    if (this.done.has(id) || this.open.includes(id)) return id;
    const { file, depth } = this;
    this.open.push(id);
    this.file = found.file;
    this.depth = 0;
    this.guarded(() => {
      if (this.brokenSyntax(found.file)) throw new Refused();
      const { top } = found;
      if (top.k === 'function') {
        this.functions.set(id, this.fn(id, top.node));
        this.fixed.push(found);
      } else if (top.k === 'class') {
        this.classes.set(id, this.cls(id, top.node));
        this.fixed.push(found);
      }
      else if (top.k === 'const') {
        const init = bare(top.node.initializer!);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) this.functions.set(id, this.fn(id, init));
        else {
          const value = this.expr(init, null);
          this.constants.set(id, value);
          if (value.k !== 'lit') this.fixed.push(found);
        }
      }
    });
    this.file = file;
    this.depth = depth;
    this.open.pop();
    this.done.add(id);
    return id;
  }

  /** What a name that is no local means, or null when the file does not have it. */
  private top(n: ts.Identifier): Found | null {
    const found = this.modules.find(this.file, n.text);
    if (found === null) return null;
    if ('why' in found) return this.refuse(n, found.why);
    if (found.top.k === 'other') return this.refuse(n, `uses ${n.text}, ${found.top.what}`);
    const id = `${found.file}#${found.name}`;
    if (this.open.includes(id)) this.refuse(n, `uses ${n.text} inside itself; recursion cannot be followed`);
    return found;
  }

  private isFn(found: Found): boolean {
    if (found.top.k === 'function') return true;
    if (found.top.k !== 'const') return false;
    const init = bare(found.top.node.initializer!);
    return ts.isArrowFunction(init) || ts.isFunctionExpression(init);
  }

  private fn(id: string, n: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression): CodeFn {
    if (!n.body) return this.refuse(n, 'declares a function without its code');
    if (n.asteriskToken) this.refuse(n, 'is a generator, which cannot be followed');
    if ((ts.getModifiers(n) ?? []).some((m) => m.kind === K.AsyncKeyword)) this.refuse(n, 'is async, which cannot be followed; move the decision into a plain function');
    if (ts.isFunctionExpression(n) && n.name) this.refuse(n, 'names a function inside an expression');
    const scope: Scope = { names: new Map(), up: null };
    const params = this.params(n.parameters, scope);
    const body = ts.isBlock(n.body) ? this.block(n.body.statements, scope) : [{ ...this.at(n.body), k: 'return' as const, value: this.expr(n.body, scope) }];
    return { ...this.at(n), id, params, body };
  }

  private params(list: readonly ts.ParameterDeclaration[], scope: Scope): Param[] {
    return list.map((p) => {
      if (p.dotDotDotToken) this.refuse(p, 'takes a rest parameter; name each one');
      const def = p.initializer ? this.expr(p.initializer, scope) : null;
      return { to: this.pattern(p.name, scope), default: def };
    });
  }

  private pattern(n: ts.BindingName, scope: Scope): Pattern {
    if (ts.isIdentifier(n)) {
      if (RESERVED.has(n.text) || n.text === 'this') this.refuse(n, `${n.text} cannot be declared: lemmata takes its meaning as fixed`);
      scope.names.set(n.text, 'ready');
      return { k: 'name', name: n.text };
    }
    if (ts.isArrayBindingPattern(n)) return this.refuse(n, 'takes a list apart; use an index');
    return {
      k: 'fields',
      fields: n.elements.map((e) => {
        if (e.dotDotDotToken) this.refuse(e, 'uses rest (...) in a pattern; name each field');
        const from = e.propertyName ?? e.name;
        if (!ts.isIdentifier(from) && !ts.isStringLiteral(from)) return this.refuse(e, 'uses a computed field name');
        const def = e.initializer ? this.expr(e.initializer, scope) : null;
        return { from: from.text, to: this.pattern(e.name, scope), default: def };
      }),
    };
  }

  private cls(id: string, n: ts.ClassDeclaration): CodeClass {
    const base = n.heritageClauses?.find((h) => h.token === K.ExtendsKeyword)?.types[0]?.expression;
    if (!base || !ts.isIdentifier(base)) return this.refuse(n, `is a class that extends no error class; only errors can be made with new`);
    const parent = this.errorClass(base);
    const out: CodeClass = { ...this.at(n), id, parent, make: null, own: [] };
    const simple = 'has an error class whose constructor or members do more than pass the message on and set fields';
    for (const m of n.members) {
      const mods = ts.canHaveModifiers(m) ? (ts.getModifiers(m) ?? []) : [];
      if (ts.isPropertyDeclaration(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) && !mods.some((x) => x.kind === K.StaticKeyword || x.kind === K.AccessorKeyword)) {
        // `declare x` makes no field; a field without a value is set to undefined.
        if (!mods.some((x) => x.kind === K.DeclareKeyword)) out.own.push({ name: m.name.text, value: m.initializer ? this.expr(m.initializer, null) : { ...this.at(m), k: 'lit', value: undefined } });
      } else if (ts.isConstructorDeclaration(m)) {
        if (!m.body) continue;
        const scope: Scope = { names: new Map(), up: null };
        const params = this.params(m.parameters, scope);
        const [first, ...rest] = m.body.statements;
        const call = first && ts.isExpressionStatement(first) && ts.isCallExpression(first.expression) && first.expression.expression.kind === K.SuperKeyword ? first.expression : null;
        if (!call) return this.refuse(m, simple);
        const make: NonNullable<CodeClass['make']> = { params, toParent: call.arguments.map((a) => this.expr(a, scope)), set: [] };
        for (const p of m.parameters) if ((ts.getModifiers(p) ?? []).length > 0 && ts.isIdentifier(p.name)) make.set.push({ name: p.name.text, value: { ...this.at(p), k: 'var', name: p.name.text } });
        for (const s of rest) {
          const e = ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === K.EqualsToken ? s.expression : null;
          if (!e || !ts.isPropertyAccessExpression(e.left) || e.left.expression.kind !== K.ThisKeyword) return this.refuse(s, simple);
          make.set.push({ name: e.left.name.text, value: this.expr(e.right, scope) });
        }
        out.make = make;
      } else if (!ts.isSemicolonClassElement(m)) this.refuse(m, simple);
    }
    return out;
  }

  /** An error class by its name in the file: a class id, or a builtin error. */
  private errorClass(n: ts.Expression): string {
    if (!ts.isIdentifier(n)) return this.refuse(n, 'names an error class in a way that cannot be followed');
    const found = this.top(n);
    if (found === null) return (BUILTIN_ERRORS as readonly string[]).includes(n.text) ? n.text : this.refuse(n, `uses ${n.text}; only Error, RangeError, TypeError and the repo's own error classes can be followed`);
    if (found.top.k !== 'class') return this.refuse(n, `uses ${n.text}, which is not a class`);
    return this.need(found);
  }

  // --- statements

  private block(list: readonly ts.Statement[], up: Scope): CodeStmt[] {
    const scope: Scope = { names: new Map(), up };
    // The names a block declares hide outer ones from its first line on.
    const announce = (n: ts.BindingName): void => {
      if (ts.isIdentifier(n)) scope.names.set(n.text, 'pending');
      else for (const e of n.elements) if (ts.isBindingElement(e)) announce(e.name);
    };
    for (const s of list) if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) announce(d.name);
    return this.statements(list, scope);
  }

  private statements(list: readonly ts.Statement[], scope: Scope): CodeStmt[] {
    const out: CodeStmt[] = [];
    for (const s of list) {
      this.guarded(() => {
        if (++this.depth > MAX_DEPTH) this.refuse(s, 'is nested too deeply');
        out.push(...this.stmt(s, scope));
        this.depth--;
      });
    }
    return out;
  }

  private body(n: ts.Statement, scope: Scope): CodeStmt[] {
    return this.block(ts.isBlock(n) ? n.statements : [n], scope);
  }

  private stmt(n: ts.Statement, scope: Scope): CodeStmt[] {
    const at = this.at(n);
    if (ts.isEmptyStatement(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) return [];
    if (ts.isVariableStatement(n)) {
      const flags = n.declarationList.flags & ts.NodeFlags.BlockScoped;
      if (flags !== ts.NodeFlags.Const && flags !== ts.NodeFlags.Let) return this.refuse(n, 'uses var or using; write const or let');
      return n.declarationList.declarations.map((d): CodeStmt => {
        // Even when its value is refused the name is there, or every later use would be reported too.
        try {
          const value: CodeExpr = d.initializer ? this.expr(d.initializer, scope) : { ...this.at(d), k: 'lit', value: undefined };
          return { ...this.at(d), k: 'declare', to: this.pattern(d.name, scope), value };
        } catch (e) {
          if (e instanceof Refused && ts.isIdentifier(d.name)) scope.names.set(d.name.text, 'ready');
          throw e;
        }
      });
    }
    if (ts.isReturnStatement(n)) return [{ ...at, k: 'return', value: n.expression ? this.expr(n.expression, scope) : { ...at, k: 'lit', value: undefined } }];
    if (ts.isBlock(n)) return [{ ...at, k: 'block', body: this.block(n.statements, scope) }];
    if (ts.isIfStatement(n)) return [{ ...at, k: 'if', test: this.expr(n.expression, scope), then: this.body(n.thenStatement, scope), else: n.elseStatement ? this.body(n.elseStatement, scope) : [] }];
    if (ts.isForOfStatement(n)) {
      const d = n.initializer;
      if (n.awaitModifier || !ts.isVariableDeclarationList(d) || (d.flags & ts.NodeFlags.BlockScoped) === 0) return this.refuse(n, 'loops in a way that cannot be followed; use `for (const x of list)`');
      const of = this.expr(n.expression, scope);
      if ((of.k === 'lit' && typeof of.value === 'string') || of.k === 'template') this.refuse(n, 'has a loop over a text, which cannot be followed');
      const inner: Scope = { names: new Map(), up: scope };
      return [{ ...at, k: 'each', to: this.pattern(d.declarations[0]!.name, inner), of, body: this.body(n.statement, inner) }];
    }
    if (ts.isIterationStatement(n, false)) return this.refuse(n, 'loops in a way that cannot be followed; use `for (const x of list)`');
    if (ts.isThrowStatement(n)) return [{ ...at, k: 'throw', value: this.thrown(n.expression, scope) }];
    if (ts.isTryStatement(n)) return [this.attempt(n, scope)];
    if (ts.isSwitchStatement(n)) {
      const on = this.expr(n.expression, scope);
      const inner: Scope = { names: new Map(), up: scope };
      const cases = n.caseBlock.clauses.map((c) => {
        const declares = c.statements.find((s) => ts.isVariableStatement(s));
        if (declares) this.refuse(declares, 'declares a name inside a switch; put the case in { }');
        return { test: ts.isCaseClause(c) ? this.expr(c.expression, inner) : null, body: this.statements(c.statements, inner) };
      });
      return [{ ...at, k: 'switch', on, cases }];
    }
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) return n.label ? this.refuse(n, 'jumps to a label') : [{ ...at, k: ts.isBreakStatement(n) ? 'break' : 'continue' }];
    if (ts.isExpressionStatement(n)) return [this.effect(n, at, scope)];
    if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) return this.refuse(n, 'declares a function or class inside a function; move it to the top level');
    return this.refuse(n, 'uses a statement that cannot be followed');
  }

  private effect(n: ts.ExpressionStatement, at: At, scope: Scope): CodeStmt {
    const e = bare(n.expression);
    if (ts.isBinaryExpression(e) && e.operatorToken.kind >= K.FirstAssignment && e.operatorToken.kind <= K.LastAssignment) {
      const to = bare(e.left);
      if (!ts.isIdentifier(to)) return this.refuse(n, 'changes an object or list; build a new value instead');
      if (!this.local(to, scope)) return this.refuse(n, `changes ${to.text}, which is not a local variable`);
      const value = this.expr(e.right, scope);
      if (e.operatorToken.kind === K.EqualsToken) return { ...at, k: 'assign', name: to.text, value };
      const op = ASSIGN_ARITH.get(e.operatorToken.kind);
      if (!op) return this.refuse(n, `uses ${e.operatorToken.getText()}, which cannot be followed`);
      return { ...at, k: 'assign', name: to.text, value: { ...this.at(e), k: 'arith', op, a: { ...this.at(to), k: 'var', name: to.text }, b: value } };
    }
    if (ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e)) return this.refuse(n, 'uses ++ or --; write `x += 1`');
    if (ts.isDeleteExpression(e)) return this.refuse(n, 'changes an object or list; build a new value instead');
    const value = this.expr(e, scope);
    return value.k === 'call' ? { ...at, k: 'do', value } : this.refuse(n, 'has a value nobody uses');
  }

  private thrown(n: ts.Expression, scope: Scope): CodeExpr {
    const e = bare(n);
    if (ts.isIdentifier(e) && this.local(e, scope)) return { ...this.at(e), k: 'var', name: e.text };
    if (!ts.isNewExpression(e)) return this.refuse(n, 'throws something other than `new <Error class>(...)`');
    const args = (e.arguments ?? []).map((a) => this.expr(a, scope));
    return { ...this.at(e), k: 'new', cls: this.errorClass(e.expression), args };
  }

  private attempt(n: ts.TryStatement, scope: Scope): CodeStmt {
    if (this.file !== this.link) return this.refuse(n, 'uses try, which is allowed only in the link');
    if (!n.catchClause || n.finallyBlock) return this.refuse(n, 'uses finally, or try without catch');
    const { variableDeclaration: v, block } = n.catchClause;
    if (v && !ts.isIdentifier(v.name)) return this.refuse(v, 'takes the caught error apart');
    const inner: Scope = { names: new Map(), up: scope };
    if (v) this.pattern(v.name, inner);
    return { ...this.at(n), k: 'try', body: this.block(n.tryBlock.statements, scope), name: v ? (v.name as ts.Identifier).text : null, handler: this.block(block.statements, inner) };
  }

  // --- expressions

  /** Whether the name is a parameter or local here; one used before its line is refused. */
  private local(n: ts.Identifier, scope: Scope | null): boolean {
    for (let s = scope; s; s = s.up) {
      const state = s.names.get(n.text);
      if (state === 'pending') this.refuse(n, `uses ${n.text} before it has a value`);
      if (state === 'ready') return true;
    }
    return false;
  }

  private expr(n: ts.Expression, scope: Scope | null, inChain = false): CodeExpr {
    if (++this.depth > MAX_DEPTH) this.refuse(n, 'is nested too deeply');
    const out = this.exprAt(n, scope, inChain);
    this.depth--;
    return out;
  }

  private exprAt(n: ts.Expression, scope: Scope | null, inChain: boolean): CodeExpr {
    const at = this.at(n);
    const sub = (e: ts.Expression): CodeExpr => this.expr(e, scope);
    // Types say nothing at run time. A `!` inside `a?.b!.c` leaves the chain whole; parentheses end it.
    if (ts.isNonNullExpression(n)) return this.expr(n.expression, scope, inChain);
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n)) return sub(n.expression);
    if (ts.isOptionalChain(n) && !inChain) return { ...at, k: 'chain', body: this.expr(n, scope, true) };
    if (ts.isNumericLiteral(n)) {
      const value = Number(n.text.replaceAll('_', ''));
      return Number.isSafeInteger(value) ? { ...at, k: 'lit', value } : this.refuse(n, `uses ${n.getText()}: a proof has no fraction or number beyond the safe range`);
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return { ...at, k: 'lit', value: n.text };
    if (n.kind === K.TrueKeyword) return { ...at, k: 'lit', value: true };
    if (n.kind === K.FalseKeyword) return { ...at, k: 'lit', value: false };
    if (n.kind === K.NullKeyword) return { ...at, k: 'lit', value: null };
    if (ts.isIdentifier(n)) return this.name(n, scope);
    if (ts.isTemplateExpression(n)) return { ...at, k: 'template', parts: [n.head.text, ...n.templateSpans.flatMap((s) => [sub(s.expression), s.literal.text])] };
    if (ts.isObjectLiteralExpression(n)) return { ...at, k: 'object', fields: n.properties.map((p) => this.field(p, scope)) };
    if (ts.isArrayLiteralExpression(n)) return { ...at, k: 'array', items: n.elements.map((e) => (ts.isSpreadElement(e) || ts.isOmittedExpression(e) ? this.refuse(e, 'uses spread (...) or a hole in a list') : sub(e))) };
    if (ts.isPropertyAccessExpression(n)) {
      if (!ts.isIdentifier(n.name)) return this.refuse(n, 'uses a private field');
      this.notGlobal(n.expression, scope);
      return { ...at, k: 'get', of: this.expr(n.expression, scope, inChain && ts.isOptionalChain(n.expression)), name: n.name.text, optional: n.questionDotToken !== undefined };
    }
    if (ts.isElementAccessExpression(n)) {
      this.notGlobal(n.expression, scope);
      const of = this.expr(n.expression, scope, inChain && ts.isOptionalChain(n.expression));
      const optional = n.questionDotToken !== undefined;
      const by = bare(n.argumentExpression);
      return ts.isStringLiteralLike(by) ? { ...at, k: 'get', of, name: by.text, optional } : { ...at, k: 'index', of, at: sub(by), optional };
    }
    if (ts.isPrefixUnaryExpression(n)) {
      if (n.operator === K.ExclamationToken) return { ...at, k: 'not', a: sub(n.operand) };
      if (n.operator === K.MinusToken) {
        const a = sub(n.operand);
        return a.k === 'lit' && typeof a.value === 'number' ? { ...at, k: 'lit', value: 0 - a.value } : { ...at, k: 'negate', a };
      }
      return this.refuse(n, `uses ${ts.tokenToString(n.operator)}, which cannot be followed`);
    }
    if (ts.isConditionalExpression(n)) return { ...at, k: 'choose', test: sub(n.condition), a: sub(n.whenTrue), b: sub(n.whenFalse) };
    if (ts.isBinaryExpression(n)) return this.binary(n, at, scope);
    if (ts.isCallExpression(n)) return this.call(n, at, scope);
    if (ts.isNewExpression(n)) return this.refuse(n, `uses new ${n.expression.getText()}, which cannot be followed`);
    if (n.kind === K.RegularExpressionLiteral) return this.refuse(n, 'uses a regular expression, which cannot be followed');
    if (n.kind === K.ThisKeyword) return this.refuse(n, 'uses this');
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return this.refuse(n, 'makes a function inside a function; move the decision into a function without callbacks');
    if (ts.isAwaitExpression(n)) return this.refuse(n, 'uses await; move the decision into a plain function');
    return this.refuse(n, `uses ${at.src}, which cannot be followed`);
  }

  /** `process.env`, `window.x`, ...: say which global it is rather than that a name is unknown. */
  private notGlobal(n: ts.Expression, scope: Scope | null): void {
    const e = bare(n);
    if (ts.isIdentifier(e) && !this.local(e, scope) && this.modules.find(this.file, e.text) === null) this.refuse(e, `uses ${e.text}, which a proof cannot know`);
  }

  private name(n: ts.Identifier, scope: Scope | null): CodeExpr {
    if (this.local(n, scope)) return { ...this.at(n), k: 'var', name: n.text };
    const found = this.top(n);
    if (found === null) return n.text === 'undefined' ? { ...this.at(n), k: 'lit', value: undefined } : this.refuse(n, `uses ${n.text}, which a proof cannot know`);
    if (found.top.k !== 'const' || this.isFn(found)) return this.refuse(n, `uses ${n.text}, a function or class, as a value`);
    return { ...this.at(n), k: 'top', id: this.need(found) };
  }

  private field(p: ts.ObjectLiteralElementLike, scope: Scope | null): { name: string; value: CodeExpr } {
    if (ts.isSpreadAssignment(p)) return this.refuse(p, 'uses spread (...); name each field');
    const plain = (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name : null) ?? this.refuse(p, 'has a field with a computed name');
    if (plain.text === '__proto__') this.refuse(p, 'sets __proto__');
    if (ts.isShorthandPropertyAssignment(p)) return { name: plain.text, value: this.name(p.name, scope) };
    return ts.isPropertyAssignment(p) ? { name: plain.text, value: this.expr(p.initializer, scope) } : this.refuse(p, 'has a method or getter in an object');
  }

  private binary(n: ts.BinaryExpression, at: At, scope: Scope | null): CodeExpr {
    const op = n.operatorToken.kind;
    const both = (): { a: CodeExpr; b: CodeExpr } => ({ a: this.expr(n.left, scope), b: this.expr(n.right, scope) });
    const compare = COMPARE.get(op);
    if (compare) return { ...at, k: 'compare', op: compare, ...both() };
    const arith = ARITH.get(op);
    if (arith) return { ...at, k: 'arith', op: arith, ...both() };
    const logic = LOGIC.get(op);
    if (logic) return { ...at, k: 'logic', op: logic, ...both() };
    if (op === K.InstanceOfKeyword) return { ...at, k: 'instanceof', a: this.expr(n.left, scope), cls: this.errorClass(n.right) };
    if (op === K.EqualsEqualsToken || op === K.ExclamationEqualsToken) {
      const nothing = (e: ts.Expression): boolean => bare(e).kind === K.NullKeyword;
      if (nothing(n.left) === nothing(n.right)) return this.refuse(n, 'uses == or != between values; write === or !==');
      const missing: CodeExpr = { ...at, k: 'missing', a: this.expr(nothing(n.right) ? n.left : n.right, scope) };
      return op === K.EqualsEqualsToken ? missing : { ...at, k: 'not', a: missing };
    }
    if (op === K.SlashToken) return this.refuse(n, 'has a division that is not rounded; write Math.floor(a / b), Math.ceil or Math.trunc');
    if (op >= K.FirstAssignment && op <= K.LastAssignment) return this.refuse(n, 'assigns inside an expression');
    return this.refuse(n, `uses ${n.operatorToken.getText()}, which cannot be followed`);
  }

  private call(n: ts.CallExpression, at: At, scope: Scope | null): CodeExpr {
    if (n.questionDotToken) return this.refuse(n, 'uses ?.( )');
    const spread = n.arguments.find((a) => ts.isSpreadElement(a));
    if (spread) this.refuse(spread, 'uses spread (...) in a call');
    const args = (): CodeExpr[] => n.arguments.map((a) => this.expr(a, scope));
    const c = bare(n.expression);
    if (ts.isIdentifier(c)) {
      if (this.local(c, scope)) return this.refuse(n, `has a call of ${c.text}, a value handed in; only functions of the repo can be followed`);
      const found = this.top(c);
      if (found === null) return this.refuse(n, `uses ${c.text}(...), which a proof cannot know`);
      if (!this.isFn(found)) return this.refuse(n, `has a call of ${c.text}, which is not a plain function`);
      // Arguments first: problems are listed in the order the code is read.
      const list = args();
      return { ...at, k: 'call', fn: this.need(found), args: list };
    }
    if (!ts.isPropertyAccessExpression(c)) return this.refuse(n, 'has a call that cannot be followed');
    const { name } = c;
    const on = bare(c.expression);
    const global = ts.isIdentifier(on) && !this.local(on, scope) && this.modules.find(this.file, on.text) === null ? on.text : null;
    if (global === 'Math') return this.math(n, at, name.text, scope);
    if (global === 'Number' && (name.text === 'isInteger' || name.text === 'isSafeInteger') && n.arguments.length === 1) return { ...at, k: 'isInteger', a: args()[0]! };
    if (global === 'Date' && name.text === 'UTC') return { ...at, k: 'utc', args: args() };
    if (global !== null) return this.refuse(n, `uses ${global}.${name.text}(...), which cannot be followed`);
    if ((name.text === 'includes' || name.text === 'startsWith' || name.text === 'endsWith') && n.arguments.length === 1 && !ts.isOptionalChain(c)) {
      return { ...at, k: 'method', name: name.text, of: this.expr(c.expression, scope), arg: args()[0]! };
    }
    if (ts.isRegularExpressionLiteral(on)) this.refuse(on, 'uses a regular expression, which cannot be followed');
    // `import * as x` and names from packages explain themselves better than the method does.
    if (ts.isIdentifier(on) && !this.local(on, scope)) this.top(on);
    return this.refuse(n, `uses .${name.text}(...); move the decision into a function without callbacks`);
  }

  private math(n: ts.CallExpression, at: At, fn: string, scope: Scope | null): CodeExpr {
    if (fn === 'floor' || fn === 'ceil' || fn === 'trunc') {
      const arg = n.arguments[0] ? bare(n.arguments[0]) : undefined;
      if (n.arguments.length !== 1 || !arg || !ts.isBinaryExpression(arg) || arg.operatorToken.kind !== K.SlashToken) return this.refuse(n, `uses Math.${fn} on something other than one division; write Math.${fn}(a / b)`);
      return { ...at, k: 'divide', round: fn, a: this.expr(arg.left, scope), b: this.expr(arg.right, scope) };
    }
    if (fn === 'min' || fn === 'max' || fn === 'abs') {
      if (fn === 'abs' ? n.arguments.length !== 1 : n.arguments.length < 1) return this.refuse(n, `uses Math.${fn} with a wrong number of arguments`);
      return { ...at, k: 'math', fn, args: n.arguments.map((a) => this.expr(a, scope)) };
    }
    return this.refuse(n, `uses Math.${fn}, which cannot be followed; only min, max, abs, floor, ceil and trunc can`);
  }

}

/** The expression without parentheses and type syntax. */
function bare(n: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)) n = n.expression;
  return n;
}

const REFERENCE_FILE = 'reference';

/** The reference as `Code`, so one executor runs both sides. */
export function referenceCode(program: Program): Code {
  const at = (n: { line: number; src: string }): At => ({ file: REFERENCE_FILE, line: n.line, src: n.src });
  const id = (name: string): string => `${REFERENCE_FILE}#${name}`;
  const tops = new Set(program.constants.flatMap((c) => (c.k === 'declare' ? [c.name] : [])));
  /** hidden: the names declared around a node, which hide top-level constants. */
  const expr = (n: Expr, hidden: ReadonlySet<string>): CodeExpr => {
    const sub = (e: Expr): CodeExpr => expr(e, hidden);
    switch (n.k) {
      case 'lit': return { ...at(n), k: 'lit', value: n.value };
      case 'var': return tops.has(n.name) && !hidden.has(n.name) ? { ...at(n), k: 'top', id: id(n.name) } : { ...at(n), k: 'var', name: n.name };
      case 'object': return { ...at(n), k: 'object', ...(n.base ? { base: sub(n.base) } : {}), fields: n.fields.map((f) => ({ name: f.name, value: sub(f.value) })) };
      case 'array': return { ...at(n), k: 'array', items: n.items.map(sub) };
      case 'spread': return { ...at(n), k: 'spread', of: sub(n.of) };
      case 'get': return { ...at(n), k: 'get', of: sub(n.of), name: n.name, optional: false };
      case 'index': return { ...at(n), k: 'index', of: sub(n.of), at: sub(n.at), optional: false };
      case 'compare': return { ...at(n), k: 'compare', op: n.op, a: sub(n.a), b: sub(n.b) };
      case 'arith': return { ...at(n), k: 'arith', op: n.op, a: sub(n.a), b: sub(n.b) };
      case 'logic': return { ...at(n), k: 'logic', op: n.op, a: sub(n.a), b: sub(n.b) };
      case 'not': return { ...at(n), k: 'not', a: sub(n.a) };
      case 'negate': return { ...at(n), k: 'negate', a: sub(n.a) };
      case 'choose': return { ...at(n), k: 'choose', test: sub(n.test), a: sub(n.a), b: sub(n.b) };
      case 'divide': return { ...at(n), k: 'divide', round: n.round, a: sub(n.a), b: sub(n.b) };
      case 'math': return { ...at(n), k: 'math', fn: n.fn, args: n.args.map(sub) };
      case 'method': return { ...at(n), k: 'method', name: n.name, of: sub(n.of), arg: sub(n.arg) };
      case 'call': return { ...at(n), k: 'call', fn: id(n.fn), args: n.args.map(sub) };
    }
  };
  const block = (list: Stmt[], outer: ReadonlySet<string>): CodeStmt[] => {
    const hidden = new Set([...outer, ...list.flatMap((s) => (s.k === 'declare' ? [s.name] : []))]);
    return list.map((s): CodeStmt => {
      switch (s.k) {
        case 'declare': return { ...at(s), k: 'declare', to: { k: 'name', name: s.name }, value: expr(s.value, hidden) };
        case 'assign': return { ...at(s), k: 'assign', name: s.name, value: expr(s.value, hidden) };
        case 'if': return { ...at(s), k: 'if', test: expr(s.test, hidden), then: block(s.then, hidden), else: block(s.else, hidden) };
        case 'each': return { ...at(s), k: 'each', to: { k: 'name', name: s.name }, of: expr(s.of, hidden), body: block(s.body, new Set([...hidden, s.name])) };
        case 'return': return { ...at(s), k: 'return', value: expr(s.value, hidden) };
        case 'block': return { ...at(s), k: 'block', body: block(s.body, hidden) };
      }
    });
  };
  return {
    entry: id(ENTRY),
    functions: new Map(program.functions.map((f) => [id(f.name), { ...at(f), id: id(f.name), params: f.params.map((p) => ({ to: { k: 'name', name: p }, default: null })), body: block(f.body, new Set(f.params)) }])),
    constants: new Map(program.constants.flatMap((c) => (c.k === 'declare' ? [[id(c.name), expr(c.value, new Set())] as const] : []))),
    classes: new Map(),
    files: [],
    imports: [],
    maxItems: null,
  };
}
