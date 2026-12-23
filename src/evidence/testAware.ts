import ts from 'typescript';
import { bindingKey, bindingScopeOf, isLocallyBound, memberName, RUNNER_STATE, stripWrappers } from './cheats.js';

/** node: where the code reads the sign of a test run. covers: what a person approves with it, in source order. */
export type TestAwareFinding = { node: ts.Node; signal: string; covers: ts.Node[] };

/** Variables a test runner (or lemmata) sets. NODE_ENV is one of them: vitest makes it `test`. */
const RUNNER_ENV = /^(?:VITEST(?:_\w*)?|JEST_WORKER_ID|LEMMATA_\w*|NODE_ENV)$/;
/** Set by vite and vitest, on `import.meta.env` and `process.env`; ordinary names anywhere else. */
const VITE_ENV = new Set(['MODE', 'TEST', 'DEV', 'PROD', 'VITEST']);
const TEST_GLOBALS = new Set(['vi', 'vitest', 'jest', 'describe', 'suite', 'it', 'test', 'expect', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
/** Packages whose purpose includes telling whether a test is running. */
const TELLS_TESTS = /^std-env(?:\/|$)/;

const GLOBALS = new Set(['globalThis', 'global', 'window', 'self']);

/** What a stack trace or a command line is searched for to recognise a test run. */
const TRACE = /vitest|\\?\.(?:test|spec)\b/i;
/** The same as a whole word of plain text, so messages and code templates that mention tests do not count. */
const TRACE_WORD = /^[^\s]*(?:vitest|\.(?:test|spec)(?:\.|\/?$))[^\s]*$/i;
/** Names that let a module look at a stack trace or the command line, however it gets hold of them. */
const TRACE_NAMES = new Set(['stack', 'prepareStackTrace', 'captureStackTrace', 'argv', 'argv0', 'execArgv']);
const SEARCHES = new Set(['includes', 'indexOf', 'lastIndexOf', 'match', 'matchAll', 'search', 'split', 'startsWith', 'endsWith', 'test']);

type Access = ts.PropertyAccessExpression | ts.ElementAccessExpression;
const isAccess = (n: ts.Node): n is Access => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const isImportMeta = (e: ts.Expression): boolean => ts.isMetaProperty(e) && e.keywordToken === ts.SyntaxKind.ImportKeyword;
const isViteEnv = (e: ts.Expression): boolean => isAccess(e) && memberName(e) === 'env' && isImportMeta(stripWrappers(e.expression));
const isProcess = (e: ts.Expression): boolean => (ts.isIdentifier(e) && e.text === 'process') || (isAccess(e) && memberName(e) === 'process');
const isProcessEnv = (e: ts.Expression): boolean => isAccess(e) && memberName(e) === 'env' && isProcess(stripWrappers(e.expression));

/** A type, which reads nothing; the class in `extends f(x)` is parsed as one but runs. */
const readsNothing = (n: ts.Node): boolean =>
  ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n));

/** Setting a variable (`x = 1`) or deleting it tells the code nothing; `??=` and the like also read it. */
const isWritten = (n: ts.Node): boolean =>
  ts.isDeleteExpression(n.parent) || (ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken);

/** The key in `a['X']`, `{ 'X': 1 }` or `{ 'X': y } = a`: judged with the access or binding, or no read at all. */
const isKey = (n: ts.Node): boolean =>
  (ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n) || (ts.isBindingElement(n.parent) && n.parent.propertyName === n) || (ts.isObjectLiteralElement(n.parent) && n.parent.name === n);

const isGlobal = (e: ts.Expression): boolean => ts.isIdentifier(stripWrappers(e)) && GLOBALS.has((stripWrappers(e) as ts.Identifier).text);

/** The value is only tested for being there: `import.meta.env ? a : b` (vite defines it, plain Node does not). */
function isAsked(n: ts.Expression): boolean {
  const p = n.parent;
  if (ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isIfStatement(p)) return true;
  if (ts.isConditionalExpression(p)) return p.condition === n;
  const logic = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken];
  return ts.isBinaryExpression(p) && logic.includes(p.operatorToken.kind);
}

/** The text is what something is searched for or compared with. */
function isSought(n: ts.Node): boolean {
  const p = n.parent;
  if (ts.isBinaryExpression(p)) return true;
  if (!(ts.isCallExpression(p) || ts.isNewExpression(p)) || !p.arguments?.some((a) => a === n)) return false;
  const c = p.expression;
  return (ts.isPropertyAccessExpression(c) && SEARCHES.has(c.name.text)) || (ts.isIdentifier(c) && c.text === 'RegExp');
}

/**
 * Where a module can tell that it is being tested. Such code can pass honest evidence and do something else in
 * production. One finding per statement; names built at run time, and signals handed on by another module, are not seen.
 */
export function testAwareFindings(sf: ts.SourceFile): TestAwareFinding[] {
  let searches = false;
  /** Variables that hold `process.env` or `import.meta.env`. */
  const envs = new Set<string>();
  const look = (n: ts.Node): void => {
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && TRACE_NAMES.has(n.text)) searches = true;
    if (isAccess(n) && memberName(n) === 'title' && isProcess(stripWrappers(n.expression))) searches = true;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const x = stripWrappers(n.initializer);
      if (isViteEnv(x) || isProcessEnv(x)) envs.add(n.name.text);
    }
    // `const { env } = process`, `import { env } from 'node:process'`
    if (ts.isBindingElement(n) && bindingKey(n) === 'env' && ts.isIdentifier(n.name) && ts.isVariableDeclaration(n.parent.parent) && n.parent.parent.initializer && isProcess(stripWrappers(n.parent.parent.initializer))) envs.add(n.name.text);
    if (ts.isImportSpecifier(n) && (n.propertyName ?? n.name).text === 'env' && /^(?:node:)?process$/.test((n.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text)) envs.add(n.name.text);
    ts.forEachChild(n, look);
  };
  look(sf);
  const isEnv = (e: ts.Expression): boolean => isViteEnv(e) || isProcessEnv(e) || (ts.isIdentifier(e) && envs.has(e.text));

  const signalOf = (n: ts.Node): string | null => {
    if (isAccess(n)) {
      const name = memberName(n);
      const on = stripWrappers(n.expression);
      if (name === null || isWritten(n)) return null;
      if (isImportMeta(on)) return name === 'vitest' ? 'import.meta.vitest' : name === 'env' && isAsked(n) ? 'import.meta.env' : null;
      // Whatever object it is read from: a config module and `process.env` under another name all say the same.
      if (RUNNER_ENV.test(name)) return name;
      return VITE_ENV.has(name) && isEnv(on) ? `env.${name}` : null;
    }
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const name = bindingKey(n);
      const d = n.parent.parent;
      if (name === null) return null;
      if (RUNNER_ENV.test(name)) return name;
      return VITE_ENV.has(name) && ts.isVariableDeclaration(d) && !!d.initializer && isEnv(stripWrappers(d.initializer)) ? `env.${name}` : null;
    }
    // `({ NODE_ENV: x } = process.env)`
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ts.isBinaryExpression(n.parent.parent) && isWritten(n.parent)) {
      const name = ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name) ? n.name.text : '';
      return RUNNER_ENV.test(name) || (VITE_ENV.has(name) && isEnv(stripWrappers(n.parent.parent.right))) ? name : null;
    }
    if (ts.isTypeOfExpression(n)) {
      const x = stripWrappers(n.expression);
      return ts.isIdentifier(x) && TEST_GLOBALS.has(x.text) && !isLocallyBound(x) ? `typeof ${x.text}` : null;
    }
    if (ts.isStringLiteralLike(n)) {
      if (isKey(n)) return null;
      // `await import('std-env')`, `require('std-env')`, `import e = require('std-env')`
      if (TELLS_TESTS.test(n.text) && (ts.isCallExpression(n.parent) || ts.isExternalModuleReference(n.parent))) return n.text;
      if (RUNNER_ENV.test(n.text)) return n.text;
      // The full names (`__vitest_worker__`) are the runner-state rule's.
      if (n.text.includes('__vitest') && !RUNNER_STATE.test(n.text)) return '__vitest';
      if (TEST_GLOBALS.has(n.text) && ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.InKeyword && isGlobal(n.parent.right)) return `'${n.text}' in`;
      return searches && (isSought(n) ? TRACE : TRACE_WORD).test(n.text) ? 'stack or command line' : null;
    }
    return searches && ts.isRegularExpressionLiteral(n) && TRACE.test(n.text) ? 'stack or command line' : null;
  };

  const index = indexNames(sf);
  const out: TestAwareFinding[] = [];
  const seen = new Set<ts.Node>();
  const find = (n: ts.Node): void => {
    if (readsNothing(n)) return;
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const from = n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) ? n.moduleSpecifier.text : '';
      const typeOnly = ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly === true : n.isTypeOnly;
      if (TELLS_TESTS.test(from) && !typeOnly) out.push({ node: n, signal: from, covers: coveredBy(n, index) });
      return;
    }
    const signal = signalOf(n);
    if (signal !== null && !seen.has(statementOf(n))) {
      seen.add(statementOf(n));
      out.push({ node: n, signal, covers: coveredBy(n, index) });
    }
    ts.forEachChild(n, find);
  };
  find(sf);
  return out;
}

/** The statement a node belongs to; for the test of an `if` that is the whole `if`, body included. */
function statementOf(node: ts.Node): ts.Node {
  let n = node;
  while (n.parent && !ts.isSourceFile(n.parent) && !(ts.isStatement(n) && !ts.isBlock(n))) n = n.parent;
  return n;
}

/** The function around a node, or the file. */
function functionAround(node: ts.Node): ts.Node {
  let f = node;
  while (f.parent && !ts.isFunctionLike(f)) f = f.parent;
  return f;
}

/** Holds a `return`, `break` or `continue` of its own (not one of a function inside it). A `throw` ends the matter there. */
function leavesEarly(n: ts.Node): boolean {
  if (ts.isReturnStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n)) return true;
  return ts.isFunctionLike(n) ? false : (ts.forEachChild(n, (c) => leavesEarly(c) || undefined) ?? false);
}

/** The statement; when an `if` or `switch` leaves early, all that follows depends on it too, so the function around it. */
function decidedBy(node: ts.Node): ts.Node {
  const s = statementOf(node);
  return (ts.isIfStatement(s) || ts.isSwitchStatement(s)) && leavesEarly(s) ? functionAround(s) : s;
}

/** Every identifier of the file by its text, for one pass over many findings. */
type NameIndex = Map<string, ts.Identifier[]>;
function indexNames(sf: ts.SourceFile): NameIndex {
  const index: NameIndex = new Map();
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      const same = index.get(n.text);
      if (same) same.push(n);
      else index.set(n.text, [n]);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return index;
}

/** `x` in `a.x`, `{ x: 1 }`, `{ x: y } = a`: the name of a member, not a use of a variable. */
const isMemberName = (n: ts.Identifier): boolean =>
  (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) ||
  (ts.isBindingElement(n.parent) && n.parent.propertyName === n) ||
  ((ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent) || ts.isPropertyDeclaration(n.parent) || ts.isPropertySignature(n.parent) || ts.isGetAccessor(n.parent)) && n.parent.name === n);

/** The variables that get their value in a statement which depends on the answer. */
function namesGiven(s: ts.Node): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const pattern = (b: ts.BindingName): void => (ts.isIdentifier(b) ? void out.push(b) : b.elements.forEach((e) => ts.isBindingElement(e) && pattern(e.name)));
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isVariableStatement(n)) n.declarationList.declarations.forEach((d) => pattern(d.name));
    if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) out.push(n.left);
    ts.forEachChild(n, walk);
  };
  walk(s);
  return out;
}

/**
 * The name of the function around a statement, when what it returns is the answer itself: the statement is its `return`,
 * or all it ever returns is true or false. member: a method or getter, used as `x.name`.
 */
function answeringFunction(s: ts.Node): { name: ts.Identifier; member: boolean } | null {
  const f = functionAround(s);
  if (!ts.isFunctionLike(f)) return null;
  const returns: ts.ReturnStatement[] = [];
  const walk = (n: ts.Node): void => {
    if (n !== f && ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) returns.push(n);
    ts.forEachChild(n, walk);
  };
  walk(f);
  const isAnswer = (e: ts.Expression | undefined): boolean => e?.kind === ts.SyntaxKind.TrueKeyword || e?.kind === ts.SyntaxKind.FalseKeyword;
  if (!ts.isReturnStatement(s) && !(returns.length > 0 && returns.every((x) => isAnswer(x.expression)))) return null;
  if (ts.isFunctionDeclaration(f)) return f.name ? { name: f.name, member: false } : null;
  if ((ts.isMethodDeclaration(f) || ts.isGetAccessor(f)) && ts.isIdentifier(f.name)) return { name: f.name, member: true };
  const p = f.parent as ts.Node | undefined;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return { name: p.name, member: false };
  return p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && ts.isIdentifier(p.name) ? { name: p.name, member: true } : null;
}

/**
 * What an approval of this read covers: what it decides here, and, followed through this file, every statement that uses
 * a variable, function or import holding the answer. Not followed: a value put into an object's field, and code the
 * decision merely calls.
 */
function coveredBy(node: ts.Node, index: NameIndex): ts.Node[] {
  const covers = new Set<ts.Node>();
  const done = new Set<ts.Node>();
  const known = new Set<string>();
  const queue: ts.Node[] = [node];
  const follow = (name: ts.Identifier, member: boolean): void => {
    // Used nowhere else: no need to find out where it is bound, which walks the whole file.
    if ((index.get(name.text)?.length ?? 0) < 2) return;
    const scope = member ? undefined : bindingScopeOf(name);
    const key = `${member ? '.' : (scope?.pos ?? -1) + ':' + (scope?.end ?? -1) + ' '}${name.text}`;
    if (known.has(key)) return;
    known.add(key);
    for (const use of index.get(name.text) ?? []) {
      if (use === name) continue;
      if (member ? ts.isPropertyAccessExpression(use.parent) && use.parent.name === use : !isMemberName(use) && bindingScopeOf(use) === scope) queue.push(use);
    }
  };
  while (queue.length > 0) {
    const n = queue.pop()!;
    const s = statementOf(n);
    if (done.has(s)) continue;
    done.add(s);
    covers.add(decidedBy(n));
    for (const name of namesGiven(s)) follow(name, false);
    const f = answeringFunction(s);
    if (f) follow(f.name, f.member);
    if (ts.isImportDeclaration(s)) {
      const c = s.importClause;
      if (c?.name) follow(c.name, false);
      if (c?.namedBindings) (ts.isNamespaceImport(c.namedBindings) ? [c.namedBindings] : [...c.namedBindings.elements]).forEach((e) => follow(e.name, false));
    }
  }
  const all = [...covers].sort((a, b) => a.pos - b.pos || b.end - a.end);
  const out: ts.Node[] = [];
  for (const n of all) if (out.length === 0 || n.end > out[out.length - 1]!.end) out.push(n);
  return out;
}
