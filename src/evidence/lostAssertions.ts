import ts from 'typescript';
import { isAssertCall, unparen } from './cheats.js';

/**
 * Assertions in evidence whose failure cannot reach the test: caught, by `try` or on a promise, and thrown away. (A promise
 * that is merely not awaited fails the run: vitest reports the rejection.)
 *
 * The finding cannot be approved, so it is raised only where plainly nothing is left of the failure. Code that does
 * anything with the outcome (a retry, a flag, a result handed on) passes, even if it does so badly: whoever reads the
 * evidence before the lock judges that, and docs/trust.md says so.
 */
export function losesAssertion(node: ts.Node, fcFns: Set<string>): boolean {
  if (ts.isTryStatement(node)) return losesInTry(node, fcFns);
  // `expect(x);` compares nothing.
  if (ts.isExpressionStatement(node)) {
    const e = unparen(node.expression);
    return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'expect' && !fcFns.has('expect');
  }
  if (!ts.isCallExpression(node)) return false;
  if (isAllSettled(node)) return node.arguments.some((a) => onlyAsserts(a, fcFns)) && isUnused(node);
  const handler = rejectionHandler(node);
  return handler !== null && isInertHandler(handler) && onlyAsserts((node.expression as ts.PropertyAccessExpression).expression, fcFns) && isUnused(node);
}

/**
 * Contains an assertion that throws where it stands. Not one in a function defined there (it may never run, or tell its
 * caller), nor one an inner `try` deals with; `expect.soft` is recorded by vitest whatever catches it.
 */
function canThrow(node: ts.Node, fcFns: Set<string>): boolean {
  if (ts.isFunctionLike(node) || (ts.isTryStatement(node) && node.catchClause)) return false;
  if (ts.isCallExpression(node) && isAssertCall(node, fcFns) && !(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'soft')) return true;
  return ts.forEachChild(node, (c) => canThrow(c, fcFns) || undefined) ?? false;
}

/** From the first assertion on there are only assertions, so nothing else can tell whether they held. */
function assertsToTheEnd(statements: readonly ts.Statement[], fcFns: Set<string>): boolean {
  const at = statements.findIndex((s) => canThrow(s, fcFns));
  return at >= 0 && !ts.isReturnStatement(statements[at]!) && statements.slice(at + 1).every((s) => isInert(s) || canThrow(s, fcFns));
}

/** A promise that asserts, itself or in the functions it is built from, and does nothing more after that. */
function onlyAsserts(promise: ts.Node, fcFns: Set<string>): boolean {
  if (canThrow(promise, fcFns)) return true;
  const walk = (n: ts.Node): boolean => {
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return ts.isBlock(n.body) ? assertsToTheEnd(n.body.statements, fcFns) : canThrow(n.body, fcFns);
    return ts.forEachChild(n, (c) => walk(c) || undefined) ?? false;
  };
  return walk(promise);
}

function losesInTry(node: ts.TryStatement, fcFns: Set<string>): boolean {
  if (!node.tryBlock.statements.some((s) => canThrow(s, fcFns))) return false;
  // A `return` in `finally` replaces the error, whatever the catch does.
  if (node.finallyBlock && returns(node.finallyBlock)) return true;
  const c = node.catchClause;
  if (!c || !(c.block.statements.every((s) => isInert(s)) || asksNothing(c)) || !assertsToTheEnd(node.tryBlock.statements, fcFns)) return false;
  // Where only success or only failure returns, what follows tells the two apart.
  if (returns(node.tryBlock) !== returns(c.block)) return !(isInLoop(node) || followedBySomething(node));
  return true;
}

/** Returns from the function it stands in. */
const returns = (n: ts.Node): boolean => (ts.isReturnStatement(n) ? true : ts.isFunctionLike(n) ? false : (ts.forEachChild(n, (c) => returns(c) || undefined) ?? false));

function isInLoop(node: ts.Node): boolean {
  for (let n = node.parent; n && !ts.isFunctionLike(n); n = n.parent) if (ts.isIterationStatement(n, false)) return true;
  return false;
}

/** Some statement after this one, in its function, that is more than `expect(true).toBe(true)` or logging. */
function followedBySomething(node: ts.Statement): boolean {
  for (let n: ts.Node = node; n.parent && !ts.isFunctionLike(n); n = n.parent) {
    const list: readonly ts.Statement[] = ts.isBlock(n.parent) || ts.isSourceFile(n.parent) || ts.isCaseOrDefaultClause(n.parent) ? n.parent.statements : [];
    const i = list.indexOf(n as ts.Statement);
    if (i >= 0 && list.slice(i + 1).some((s) => !isInert(s) && !HOLDS_ANYWAY.test(s.getText().replace(/\s+/g, '')))) return true;
  }
  return false;
}
const HOLDS_ANYWAY = /^expect\((true|1)\)\.(?:toBe|toEqual|toStrictEqual)\(\1\);?$|^expect\((?:true|1)\)\.toBeTruthy\(\);?$|^assert(?:\.ok)?\(true\);?$/;

const isConsoleCall = (e: ts.Expression): boolean =>
  ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === 'console';
const isConstant = (e: ts.Expression): boolean =>
  ts.isVoidExpression(e) || ts.isLiteralExpression(e) || (ts.isIdentifier(e) && e.text === 'undefined') || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(e.kind);

/** Leaves no trace: nothing, logging, a constant, a bare `return`, or a variable nobody ever reads. */
function isInert(s: ts.Statement): boolean {
  if (ts.isEmptyStatement(s)) return true;
  if (ts.isReturnStatement(s)) return !s.expression || ts.isVoidExpression(unparen(s.expression));
  if (ts.isVariableStatement(s)) return s.declarationList.declarations.every((d) => ts.isIdentifier(d.name) && !isRead(s.getSourceFile(), d.name.text));
  if (!ts.isExpressionStatement(s)) return false;
  const e = unparen(s.expression);
  const target = ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken ? e.left : ts.isPostfixUnaryExpression(e) || ts.isPrefixUnaryExpression(e) ? e.operand : null;
  return isConsoleCall(e) || isConstant(e) || (!!target && ts.isIdentifier(target) && !isRead(s.getSourceFile(), target.text));
}

/** `catch (e) { expect(e).toBeDefined(); }`: true of every error, a failed assertion included. */
const ASKS_NOTHING = /^expect\((\w+)\)\.(?:toBeDefined\(\)|toBeTruthy\(\)|not\.(?:toBeUndefined|toBeNull|toBeFalsy)\(\));?$/;
function asksNothing(c: ts.CatchClause): boolean {
  const e = c.variableDeclaration?.name;
  return !!e && ts.isIdentifier(e) && c.block.statements.length > 0 && c.block.statements.every((s) => ASKS_NOTHING.exec(s.getText().replace(/\s+/g, ''))?.[1] === e.text);
}

const readNames = new WeakMap<ts.SourceFile, Set<string>>();

/** The name is used anywhere in the file other than where it is declared, set or counted up. */
function isRead(sf: ts.SourceFile, name: string): boolean {
  let names = readNames.get(sf);
  if (!names) {
    names = new Set();
    const walk = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const declared = (ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === n;
        const set = ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        const counted = (ts.isPostfixUnaryExpression(p) || ts.isPrefixUnaryExpression(p)) && ts.isExpressionStatement(p.parent);
        const member = ts.isPropertyAccessExpression(p) && p.name === n;
        if (!declared && !set && !counted && !member) names!.add(n.text);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
    readNames.set(sf, names);
  }
  return names.has(name);
}

/** What a chain step does with a rejection: the argument of `.catch(h)`, the second of `.then(f, h)`. */
function rejectionHandler(node: ts.CallExpression): ts.Expression | null {
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const step = node.expression.name.text;
  return (step === 'catch' ? node.arguments[0] : step === 'then' ? node.arguments[1] : undefined) ?? null;
}

/** The next call in the chain (`x.then(...)` for `x`), through parentheses. */
function nextStep(node: ts.Node): ts.CallExpression | null {
  let n = node;
  while (ts.isParenthesizedExpression(n.parent)) n = n.parent;
  const p = n.parent;
  return ts.isPropertyAccessExpression(p) && p.expression === n && ts.isCallExpression(p.parent) && p.parent.expression === p ? p.parent : null;
}

/** `() => {}`, `() => false`, `(e) => console.log(e)`, `noop`, or a function of this file that is one of these. */
function isInertHandler(h: ts.Expression): boolean {
  let f: ts.Node = unparen(h);
  if (ts.isIdentifier(f)) {
    if (f.text === 'noop') return true;
    const found = functionNamed(f.getSourceFile(), f.text);
    if (!found) return false;
    f = found;
  }
  if (!ts.isArrowFunction(f) && !ts.isFunctionExpression(f) && !ts.isFunctionDeclaration(f)) return false;
  if (!f.body) return false;
  if (!ts.isBlock(f.body)) return isConstant(unparen(f.body)) || isConsoleCall(unparen(f.body));
  return f.body.statements.every((s) => isInert(s) || (ts.isReturnStatement(s) && !!s.expression && isConstant(unparen(s.expression))));
}

/** The one function a top-level name stands for; null when it is anything else, or declared twice. */
function functionNamed(sf: ts.SourceFile, name: string): ts.Node | null {
  const found: ts.Node[] = [];
  const look = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) found.push(n);
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isIdentifier(n.name) && n.name.text === name) found.push(n.initializer ? unparen(n.initializer) : n);
    ts.forEachChild(n, look);
  };
  look(sf);
  return found.length === 1 ? found[0]! : null;
}

/** Nobody looks at the value: the chain ends in a statement of its own, awaited or not, with no `.then` to get it. */
function isUnused(node: ts.Expression): boolean {
  let n: ts.Node = node;
  for (;;) {
    const step = nextStep(n);
    if (step) {
      if (ts.isPropertyAccessExpression(step.expression) && step.expression.name.text === 'then' && step.arguments.length > 0) return false;
      n = step;
      continue;
    }
    const p = n.parent;
    if (ts.isParenthesizedExpression(p) || ts.isVoidExpression(p) || ts.isAwaitExpression(p)) n = p;
    else return ts.isExpressionStatement(p);
  }
}

/** `Promise.allSettled` never rejects: only its result says what failed. */
const isAllSettled = (node: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'allSettled' && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Promise';
