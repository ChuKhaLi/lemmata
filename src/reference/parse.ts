import { basename, dirname, resolve } from 'node:path';
import ts from 'typescript';
import { ENTRY, type ArithmeticOp, type CompareOp, type Expr, type Field, type Fn, type Program, type Stmt } from './tree.js';

/** Thrown at the first refused node of a statement; the walk goes on with the next statement. */
class Refused extends Error {}

const K = ts.SyntaxKind;
const COMPARE = new Map<ts.SyntaxKind, CompareOp>([
  [K.EqualsEqualsEqualsToken, '==='],
  [K.ExclamationEqualsEqualsToken, '!=='],
  [K.LessThanToken, '<'],
  [K.LessThanEqualsToken, '<='],
  [K.GreaterThanToken, '>'],
  [K.GreaterThanEqualsToken, '>='],
]);
const ARITH = new Map<ts.SyntaxKind, ArithmeticOp>([[K.PlusToken, '+'], [K.MinusToken, '-'], [K.AsteriskToken, '*'], [K.PercentToken, '%']]);
const ASSIGN_ARITH = new Map<ts.SyntaxKind, ArithmeticOp>([[K.PlusEqualsToken, '+'], [K.MinusEqualsToken, '-'], [K.AsteriskEqualsToken, '*'], [K.PercentEqualsToken, '%']]);
const LOGIC = new Map<ts.SyntaxKind, '&&' | '||' | '??'>([[K.AmpersandAmpersandToken, '&&'], [K.BarBarToken, '||'], [K.QuestionQuestionToken, '??']]);
/** Names that mean something fixed; declaring one would change what the code says. */
const RESERVED = new Set(['undefined', 'Math', 'NaN', 'Infinity', 'globalThis', 'arguments', 'eval', '__proto__']);
const MAX_SRC = 60;
const MAX_SOURCE = 20_000;
/** The checker and the runner recurse; real reference functions nest a handful of levels. */
const MAX_DEPTH = 200;

const FILE = 'reference.ts';
const OPTIONS: ts.CompilerOptions = {
  strict: true, noEmit: true, noImplicitReturns: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  lib: ['lib.es2022.d.ts'], types: [], skipLibCheck: true,
};

/**
 * types: also run TypeScript's strict check (default). `verify` leaves it out: a locked file passed it when it was
 * accepted, and the check costs more than everything else a reference does.
 */
export function parseReference(source: string, opts: { types?: boolean } = {}): { program: Program } | { problems: string[] } {
  try {
    return parse(source, opts);
  } catch (e) {
    // TypeScript's own parser and checker recurse without a limit.
    if (e instanceof RangeError) return { problems: ['the file is nested too deeply'] };
    throw e;
  }
}

function parse(source: string, opts: { types?: boolean }): { program: Program } | { problems: string[] } {
  if (source.length > MAX_SOURCE) return { problems: [`the file is longer than ${MAX_SOURCE} characters; a reference is a short statement of the rule`] };
  const sf = ts.createSourceFile(FILE, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const lineAt = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const syntax = (sf as unknown as { parseDiagnostics: ts.DiagnosticWithLocation[] }).parseDiagnostics;
  if (syntax.length > 0) return { problems: syntax.map((d) => `line ${lineAt(d.start)}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`) };
  const problems: string[] = [];
  // A directive makes the compiler open the file it names, which may be anywhere, a network share included.
  const directive = [...sf.referencedFiles, ...sf.typeReferenceDirectives, ...sf.libReferenceDirectives][0];
  if (directive || sf.amdDependencies.length > 0 || sf.hasNoDefaultLib) {
    return { problems: [`line ${lineAt(directive?.pos ?? 0)}: \`/// <...>\` directives are not allowed`] };
  }
  const pragma = /@ts-(nocheck|ignore|expect-error)/.exec(source);
  if (pragma) problems.push(`line ${lineAt(pragma.index)}: ${pragma[0]} is not allowed: the file must pass TypeScript's strict check`);

  const at = (n: ts.Node): { line: number; src: string } => {
    const text = n.getText(sf).replace(/\s+/g, ' ');
    return { line: lineAt(n.getStart(sf)), src: text.length > MAX_SRC ? text.slice(0, MAX_SRC) + '...' : text };
  };
  const refuse = (n: ts.Node, why: string): never => {
    problems.push(`line ${at(n).line}: ${why}: ${at(n).src}`);
    throw new Refused();
  };
  const nameOf = (n: ts.Node): string => {
    if (!ts.isIdentifier(n)) return refuse(n, 'only a plain name is allowed here (no destructuring)');
    return RESERVED.has(n.text) ? refuse(n, 'this name cannot be declared') : n.text;
  };

  let depth = 0;
  const expr = (n: ts.Expression): Expr => {
    if (++depth > MAX_DEPTH) refuse(n, 'nested too deeply');
    try {
      return exprAt(n);
    } finally {
      depth--;
    }
  };
  const mathCall = (n: ts.CallExpression, fn: string): Expr => {
    if (fn === 'floor' || fn === 'ceil' || fn === 'trunc') {
      let arg = n.arguments[0];
      while (arg && ts.isParenthesizedExpression(arg)) arg = arg.expression;
      if (n.arguments.length !== 1 || !arg || !ts.isBinaryExpression(arg) || arg.operatorToken.kind !== K.SlashToken) {
        return refuse(n, `Math.${fn} takes exactly one division, Math.${fn}(a / b)`);
      }
      return { ...at(n), k: 'divide', round: fn, a: expr(arg.left), b: expr(arg.right) };
    }
    if (fn === 'min' || fn === 'max' || fn === 'abs') {
      if (fn === 'abs' ? n.arguments.length !== 1 : n.arguments.length < 1) return refuse(n, `wrong number of arguments for Math.${fn}`);
      return { ...at(n), k: 'math', fn, args: n.arguments.map(expr) };
    }
    return refuse(n, 'only Math.min, max, abs, floor, ceil and trunc are allowed');
  };
  const exprAt = (n: ts.Expression): Expr => {
    if (ts.isParenthesizedExpression(n)) return expr(n.expression);
    // `as const` only narrows a type; any other assertion could hide a type error.
    if (ts.isAsExpression(n)) return n.type.getText(sf) === 'const' ? expr(n.expression) : refuse(n, 'type assertions are not allowed (except `as const`)');
    if (ts.isNumericLiteral(n)) {
      const value = Number(n.text);
      return Number.isSafeInteger(value) ? { ...at(n), k: 'lit', value } : refuse(n, 'only integers in the safe range are allowed');
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return { ...at(n), k: 'lit', value: n.text };
    if (n.kind === K.TrueKeyword) return { ...at(n), k: 'lit', value: true };
    if (n.kind === K.FalseKeyword) return { ...at(n), k: 'lit', value: false };
    if (n.kind === K.NullKeyword) return { ...at(n), k: 'lit', value: null };
    if (ts.isIdentifier(n)) {
      if (n.text === 'undefined') return { ...at(n), k: 'lit', value: undefined };
      return RESERVED.has(n.text) ? refuse(n, 'this name is not allowed here') : { ...at(n), k: 'var', name: n.text };
    }
    if (ts.isObjectLiteralExpression(n)) {
      const first = n.properties[0];
      const base = first && ts.isSpreadAssignment(first) ? expr(first.expression) : null;
      const fields = n.properties.slice(base ? 1 : 0).map((p): Field => {
        if (ts.isShorthandPropertyAssignment(p)) return { ...at(p), k: 'field', name: nameOf(p.name), value: expr(p.name) };
        if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return refuse(p, 'only `name: value` fields are allowed, after at most one spread that comes first (no methods or computed names)');
        if (p.name.text === '__proto__') return refuse(p, 'this name cannot be declared');
        return { ...at(p), k: 'field', name: p.name.text, value: expr(p.initializer) };
      });
      return { ...at(n), k: 'object', ...(base ? { base } : {}), fields };
    }
    if (ts.isArrayLiteralExpression(n)) {
      return { ...at(n), k: 'array', items: n.elements.map((e) => (ts.isOmittedExpression(e) ? refuse(n, 'a hole is not allowed in an array') : ts.isSpreadElement(e) ? { ...at(e), k: 'spread', of: expr(e.expression) } : expr(e))) };
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (n.questionDotToken) return refuse(n, '`?.` is not allowed; test with `=== undefined` first');
      return { ...at(n), k: 'get', of: expr(n.expression), name: n.name.text };
    }
    if (ts.isElementAccessExpression(n)) {
      if (n.questionDotToken) return refuse(n, '`?.` is not allowed; test with `=== undefined` first');
      return { ...at(n), k: 'index', of: expr(n.expression), at: expr(n.argumentExpression) };
    }
    if (ts.isPrefixUnaryExpression(n)) {
      if (n.operator === K.ExclamationToken) return { ...at(n), k: 'not', a: expr(n.operand) };
      if (n.operator === K.MinusToken) {
        const a = expr(n.operand);
        return a.k === 'lit' && typeof a.value === 'number' ? { ...at(n), k: 'lit', value: 0 - a.value } : { ...at(n), k: 'negate', a };
      }
      return refuse(n, 'this operator is not allowed (write `x = x + 1` for `++x`)');
    }
    if (ts.isConditionalExpression(n)) return { ...at(n), k: 'choose', test: expr(n.condition), a: expr(n.whenTrue), b: expr(n.whenFalse) };
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      const compare = COMPARE.get(op);
      if (compare) return { ...at(n), k: 'compare', op: compare, a: expr(n.left), b: expr(n.right) };
      const arith = ARITH.get(op);
      if (arith) return { ...at(n), k: 'arith', op: arith, a: expr(n.left), b: expr(n.right) };
      const logic = LOGIC.get(op);
      if (logic) return { ...at(n), k: 'logic', op: logic, a: expr(n.left), b: expr(n.right) };
      if (op === K.SlashToken) return refuse(n, 'a division must be rounded: Math.floor(a / b), Math.ceil or Math.trunc');
      if (op === K.EqualsEqualsToken || op === K.ExclamationEqualsToken) return refuse(n, 'use === or !==');
      return refuse(n, `the operator ${n.operatorToken.getText(sf)} is not allowed here`);
    }
    if (ts.isCallExpression(n)) {
      if (n.questionDotToken || n.typeArguments) return refuse(n, 'only a plain call is allowed');
      const c = n.expression;
      if (n.arguments.some((a) => ts.isSpreadElement(a))) return refuse(n, 'spread is not allowed');
      if (ts.isIdentifier(c)) return { ...at(n), k: 'call', fn: c.text, args: n.arguments.map(expr) };
      if (ts.isPropertyAccessExpression(c) && !c.questionDotToken) {
        const name = c.name.text;
        if (ts.isIdentifier(c.expression) && c.expression.text === 'Math') return mathCall(n, name);
        if (name === 'includes' || name === 'startsWith' || name === 'endsWith') {
          if (n.arguments.length !== 1) return refuse(n, `${name} takes one argument`);
          return { ...at(n), k: 'method', name, of: expr(c.expression), arg: expr(n.arguments[0]!) };
        }
      }
      return refuse(n, 'only functions of this file, Math functions, includes, startsWith and endsWith can be called');
    }
    return refuse(n, 'this syntax is not allowed in a reference');
  };

  const declared = (list: ts.VariableDeclarationList): Stmt[] => {
    if (!(list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) || (list.flags & ts.NodeFlags.Using) === ts.NodeFlags.Using) return refuse(list, 'use const or let');
    return list.declarations.map((d): Stmt => {
      const name = nameOf(d.name);
      // Without a value JavaScript gives undefined; saying it keeps the runner free of a second kind of "nothing".
      return { ...at(d), k: 'declare', name, value: d.initializer ? expr(d.initializer) : { ...at(d), k: 'lit', value: undefined } };
    });
  };
  const body = (n: ts.Statement): Stmt[] => (ts.isBlock(n) ? stmts(n.statements) : stmts([n]));
  const stmts = (list: readonly ts.Statement[]): Stmt[] => {
    if (++depth > MAX_DEPTH) refuse(list[0]!, 'nested too deeply');
    const out: Stmt[] = [];
    for (const s of list) {
      const before = depth;
      try {
        out.push(...stmt(s));
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        depth = before;
      }
    }
    depth--;
    return out;
  };
  const stmt = (n: ts.Statement): Stmt[] => {
    if (ts.isVariableStatement(n)) return declared(n.declarationList);
    if (ts.isReturnStatement(n)) return [{ ...at(n), k: 'return', value: n.expression ? expr(n.expression) : refuse(n, 'return needs a value') }];
    if (ts.isBlock(n)) return [{ ...at(n), k: 'block', body: stmts(n.statements) }];
    if (ts.isIfStatement(n)) return [{ ...at(n), k: 'if', test: expr(n.expression), then: body(n.thenStatement), else: n.elseStatement ? body(n.elseStatement) : [] }];
    if (ts.isForOfStatement(n)) {
      const d = n.initializer;
      if (n.awaitModifier || !ts.isVariableDeclarationList(d) || d.declarations.length !== 1 || !(d.flags & ts.NodeFlags.Const)) return refuse(n, 'only `for (const x of list)` is allowed');
      return [{ ...at(n), k: 'each', name: nameOf(d.declarations[0]!.name), of: expr(n.expression), body: body(n.statement) }];
    }
    if (ts.isExpressionStatement(n) && ts.isBinaryExpression(n.expression) && ts.isIdentifier(n.expression.left)) {
      const { left, right, operatorToken } = n.expression;
      if (operatorToken.kind === K.EqualsToken) return [{ ...at(n), k: 'assign', name: nameOf(left), value: expr(right) }];
      const op = ASSIGN_ARITH.get(operatorToken.kind);
      if (op) return [{ ...at(n), k: 'assign', name: nameOf(left), value: { ...at(n.expression), k: 'arith', op, a: expr(left), b: expr(right) } }];
    }
    return refuse(n, 'only const, let, assignment to a variable, if, for...of and return are allowed');
  };

  const program: Program = { k: 'program', constants: [], functions: [] };
  let exported = 0;
  for (const s of sf.statements) {
    try {
      const isExported = ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((m) => m.kind === K.ExportKeyword);
      if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s) || s.kind === K.EmptyStatement) continue;
      if (ts.isVariableStatement(s)) {
        if (isExported || !(s.declarationList.flags & ts.NodeFlags.Const)) refuse(s, 'at the top level only plain `const` is allowed');
        program.constants.push(...declared(s.declarationList));
        continue;
      }
      if (!ts.isFunctionDeclaration(s) || !s.body || !s.name) {
        refuse(s, 'only types, constants and functions are allowed at the top level (no imports)');
        continue;
      }
      const name = nameOf(s.name);
      const extra = (ts.getModifiers(s) ?? []).some((m) => m.kind !== K.ExportKeyword);
      if (extra || s.asteriskToken || s.typeParameters) refuse(s, 'only plain functions are allowed (not async, generator, default or generic)');
      if (isExported !== (name === ENTRY)) refuse(s, `\`${ENTRY}\` must be exported, and nothing else`);
      if (isExported) exported++;
      const params = s.parameters.map((p) => (p.dotDotDotToken || p.questionToken || p.initializer || p.modifiers ? refuse(p, 'only plain parameters are allowed') : nameOf(p.name)));
      if (name === ENTRY && params.length !== 1) refuse(s, `\`${ENTRY}\` takes one parameter, the input`);
      program.functions.push({ ...at(s), k: 'function', name, params, body: stmts(s.body.statements) });
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      depth = 0;
    }
  }
  if (problems.length > 0) return { problems };
  if (exported !== 1) return { problems: [`the file must export one function named \`${ENTRY}\``] };
  const loop = recursion(program.functions);
  if (loop !== null) return { problems: [`recursion is not allowed: ${loop.join(' → ')}`] };
  const types = opts.types === false ? [] : checkTypes(source);
  return types.length > 0 ? { problems: types } : { program };
}

/** Function names called anywhere under a node. */
function calls(node: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(node)) for (const x of node) calls(x, out);
  else if (typeof node === 'object' && node !== null) {
    const n = node as { k?: string; fn?: string };
    if (n.k === 'call') out.add(n.fn!);
    for (const v of Object.values(node)) if (typeof v === 'object') calls(v, out);
  }
  return out;
}

function recursion(functions: Fn[]): string[] | null {
  const graph = new Map(functions.map((f) => [f.name, [...calls(f.body, new Set())]]));
  const done = new Set<string>();
  const visit = (name: string, path: string[]): string[] | null => {
    if (path.includes(name)) return [...path.slice(path.indexOf(name)), name];
    if (done.has(name)) return null;
    for (const next of graph.get(name) ?? []) {
      const found = visit(next, [...path, name]);
      if (found) return found;
    }
    done.add(name);
    return null;
  };
  for (const f of functions) {
    const found = visit(f.name, []);
    if (found) return found;
  }
  return null;
}

/** The library files never change within a process, and parsing them is most of a check's time. */
const libs = new Map<string, ts.SourceFile | undefined>();

function checkTypes(source: string): string[] {
  const host = ts.createCompilerHost(OPTIONS);
  const read = host.getSourceFile.bind(host);
  // Only TypeScript's own library files are ever read, whatever a source manages to name.
  const libDir = resolve(dirname(ts.getDefaultLibFilePath(OPTIONS)));
  const isLib = (name: string): boolean => resolve(dirname(name)) === libDir && /^lib\.[a-z0-9.]+\.d\.ts$/.test(basename(name));
  host.getSourceFile = (name, target) => {
    if (name === FILE) return ts.createSourceFile(name, source, target, true);
    if (!isLib(name)) return undefined;
    if (!libs.has(name)) libs.set(name, read(name, target));
    return libs.get(name);
  };
  host.fileExists = (name) => name === FILE;
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => (isLib(name) ? readFile(name) : undefined);
  host.directoryExists = () => false;
  host.getDirectories = () => [];
  const program = ts.createProgram([FILE], OPTIONS, host);
  const sf = program.getSourceFile(FILE)!;
  return [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics(), ...program.getSemanticDiagnostics(sf)].map((d) => {
    const line = d.start === undefined ? '' : `line ${sf.getLineAndCharacterOfPosition(d.start).line + 1}: `;
    return `${line}${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
}
