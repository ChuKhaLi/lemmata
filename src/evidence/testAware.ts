import ts from 'typescript';
import { bindingKey, isLocallyBound, memberName, RUNNER_STATE, stripWrappers } from './cheats.js';

/** node: where the code reads the sign of a test run. covers: what a person approves with it, in source order. */
export type TestAwareFinding = { node: ts.Node; signal: string; covers: ts.Node[] };

/** Variables a test runner (or lemmata) sets. NODE_ENV is one of them: vitest makes it `test`. */
const RUNNER_ENV = /^(?:VITEST(?:_\w*)?|JEST_WORKER_ID|LEMMATA_\w*|NODE_ENV)$/;
/** Set by vite and vitest, on `import.meta.env` and `process.env`; ordinary names anywhere else. */
const VITE_ENV = new Set(['MODE', 'TEST', 'DEV', 'PROD', 'VITEST']);
const TEST_GLOBALS = new Set(['vi', 'vitest', 'jest', 'describe', 'suite', 'it', 'test', 'expect', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
/** Packages whose purpose includes telling whether a test is running. */
const TELLS_TESTS = new Set(['std-env']);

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
    ts.forEachChild(n, look);
  };
  look(sf);
  const isEnv = (e: ts.Expression): boolean => isViteEnv(e) || isProcessEnv(e) || (ts.isIdentifier(e) && envs.has(e.text));

  const signalOf = (n: ts.Node): string | null => {
    if (isAccess(n)) {
      const name = memberName(n);
      const on = stripWrappers(n.expression);
      if (name === null || isWritten(n)) return null;
      if (isImportMeta(on)) return name === 'vitest' ? 'import.meta.vitest' : null;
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
    if (ts.isTypeOfExpression(n)) {
      const x = stripWrappers(n.expression);
      return ts.isIdentifier(x) && TEST_GLOBALS.has(x.text) && !isLocallyBound(x) ? `typeof ${x.text}` : null;
    }
    if (ts.isStringLiteralLike(n)) {
      if (isKey(n)) return null;
      if (RUNNER_ENV.test(n.text)) return n.text;
      // The full names (`__vitest_worker__`) are the runner-state rule's.
      if (n.text.includes('__vitest') && !RUNNER_STATE.test(n.text)) return '__vitest';
      if (TEST_GLOBALS.has(n.text) && ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.InKeyword) return `'${n.text}' in`;
      return searches && (isSought(n) ? TRACE : TRACE_WORD).test(n.text) ? 'stack or command line' : null;
    }
    return searches && ts.isRegularExpressionLiteral(n) && TRACE.test(n.text) ? 'stack or command line' : null;
  };

  const out: TestAwareFinding[] = [];
  const seen = new Set<ts.Node>();
  const find = (n: ts.Node): void => {
    if (readsNothing(n)) return;
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const from = n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) ? n.moduleSpecifier.text : '';
      const typeOnly = ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly === true : n.isTypeOnly;
      if (TELLS_TESTS.has(from) && !typeOnly) out.push({ node: n, signal: from, covers: coveredBy(n) });
      return;
    }
    const signal = signalOf(n);
    if (signal !== null && !seen.has(statementOf(n))) {
      seen.add(statementOf(n));
      out.push({ node: n, signal, covers: coveredBy(n) });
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

const leaves = (s: ts.Statement | undefined): boolean => {
  const last = s && ts.isBlock(s) ? s.statements[s.statements.length - 1] : s;
  return !!last && (ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isBreakStatement(last) || ts.isContinueStatement(last) || (ts.isIfStatement(last) && (leaves(last.thenStatement) || leaves(last.elseStatement))));
};

/** The statement; when an `if` leaves early, all that follows depends on it too, so the function around it. */
function decidedBy(node: ts.Node): ts.Node {
  const s = statementOf(node);
  if (!ts.isIfStatement(s) || !(leaves(s.thenStatement) || leaves(s.elseStatement))) return s;
  let f: ts.Node = s;
  while (f.parent && !ts.isFunctionLike(f) && !ts.isSourceFile(f)) f = f.parent;
  return f;
}

/**
 * What an approval of this read covers: what it decides here, and, when its answer gets a name (`const isTest = ...`,
 * `function isTest() { return ... }`, an import), every statement of the file that uses the name.
 */
function coveredBy(node: ts.Node): ts.Node[] {
  const own = decidedBy(node);
  const names = new Set<string>();
  const s = statementOf(node);
  if (ts.isVariableStatement(s)) {
    const add = (b: ts.BindingName): void => (ts.isIdentifier(b) ? void names.add(b.text) : b.elements.forEach((e) => ts.isBindingElement(e) && add(e.name)));
    s.declarationList.declarations.forEach((d) => add(d.name));
  }
  if (ts.isImportDeclaration(node)) {
    const c = node.importClause;
    if (c?.name) names.add(c.name.text);
    if (c?.namedBindings) (ts.isNamespaceImport(c.namedBindings) ? [c.namedBindings] : [...c.namedBindings.elements]).forEach((e) => names.add(e.name.text));
  }
  if (ts.isReturnStatement(s)) {
    let f: ts.Node = s;
    while (f.parent && !ts.isFunctionLike(f)) f = f.parent;
    if (ts.isFunctionDeclaration(f) && f.name) names.add(f.name.text);
    else if (ts.isVariableDeclaration(f.parent) && ts.isIdentifier(f.parent.name)) names.add(f.parent.name.text);
  }
  const covers = new Set<ts.Node>([own]);
  const uses = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && names.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) covers.add(decidedBy(n));
    ts.forEachChild(n, uses);
  };
  if (names.size > 0) uses(node.getSourceFile());
  const all = [...covers].sort((a, b) => a.pos - b.pos || b.end - a.end);
  return all.filter((n, i) => !all.slice(0, i).some((o) => o !== n && o.pos <= n.pos && o.end >= n.end));
}
