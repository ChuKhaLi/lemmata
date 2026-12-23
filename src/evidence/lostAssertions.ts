import ts from 'typescript';
import { isAssertCall, unparen } from './cheats.js';

/**
 * Assertions in evidence whose failure cannot reach the test: caught and thrown away, or on a promise nobody waits for.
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
  if (isAllSettled(node)) return node.arguments.some((a) => canThrow(a, fcFns)) && isUnused(node, true);
  if (isLaterAssertion(node)) return isUnused(node, false) && !hasRejectionHandler(node);
  const handler = rejectionHandler(node);
  return handler !== null && isInertHandler(handler) && canThrow((node.expression as ts.PropertyAccessExpression).expression, fcFns) && isUnused(node, true);
}

/** Contains an assertion that throws where it stands; `expect.soft` is recorded by vitest whatever catches it. */
function canThrow(node: ts.Node, fcFns: Set<string>): boolean {
  if (ts.isCallExpression(node) && isAssertCall(node, fcFns) && !(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'soft')) return true;
  return ts.forEachChild(node, (c) => canThrow(c, fcFns) || undefined) ?? false;
}

function losesInTry(node: ts.TryStatement, fcFns: Set<string>): boolean {
  const at = node.tryBlock.statements.findIndex((s) => canThrow(s, fcFns));
  if (at < 0) return false;
  // A `return` in `finally` replaces the error, whatever the catch does.
  if (node.finallyBlock?.statements.some((s) => ts.isReturnStatement(s))) return true;
  const c = node.catchClause;
  if (!c || !(c.block.statements.every((s) => isInert(s)) || asksNothing(c))) return false;
  // Anything after the assertion runs only when it held, so the code can tell the two apart.
  const [asserting, ...after] = node.tryBlock.statements.slice(at);
  if (ts.isReturnStatement(asserting!)) return false;
  return after.every((s) => isInert(s) || canThrow(s, fcFns)) && !leavesARetry(node, after, fcFns);
}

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

/** The name is used anywhere in the file other than where it is declared, set or counted up. */
function isRead(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node) && node.text === name) {
    const p = node.parent;
    const declared = (ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === node;
    const set = ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    const counted = (ts.isPostfixUnaryExpression(p) || ts.isPrefixUnaryExpression(p)) && ts.isExpressionStatement(p.parent);
    const member = ts.isPropertyAccessExpression(p) && p.name === node;
    if (!declared && !set && !counted && !member) return true;
  }
  return ts.forEachChild(node, (c) => isRead(c, name) || undefined) ?? false;
}

/** A bare `return` after the assertion, and something after the `try` that complains when it was not reached. */
function leavesARetry(node: ts.TryStatement, after: ts.Statement[], fcFns: Set<string>): boolean {
  if (!after.some((s) => ts.isReturnStatement(s))) return false;
  let around: ts.Node = node;
  while (around.parent && !ts.isFunctionLike(around)) around = around.parent;
  const complains = (n: ts.Node): boolean => {
    if (n.end <= node.end) return false;
    if (n.pos >= node.end) {
      if (ts.isThrowStatement(n) || (ts.isReturnStatement(n) && !!n.expression)) return true;
      // `expect(true).toBe(true)` complains about nothing.
      if (ts.isCallExpression(n) && isAssertCall(n, fcFns)) return !n.arguments.every((a) => isConstant(unparen(a))) || (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'unreachable');
      if (ts.isCallExpression(n) && n.expression.getText() === 'expect.fail') return true;
    }
    return ts.forEachChild(n, (c) => complains(c) || undefined) ?? false;
  };
  return complains(around);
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

function hasRejectionHandler(node: ts.Expression): boolean {
  for (let n = nextStep(node); n; n = nextStep(n)) if (rejectionHandler(n)) return true;
  return false;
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

/** Nobody looks at the value: the end of the chain is a statement of its own. awaited: `await p;` counts too. */
function isUnused(node: ts.Expression, awaited: boolean): boolean {
  let n: ts.Node = node;
  for (;;) {
    const step = nextStep(n);
    if (step) {
      // A later callback gets the value and may look at it.
      if (awaited && ts.isPropertyAccessExpression(step.expression) && step.expression.name.text === 'then' && step.arguments.length > 0) return false;
      n = step;
      continue;
    }
    const p = n.parent;
    if (ts.isParenthesizedExpression(p) || ts.isVoidExpression(p) || (awaited && ts.isAwaitExpression(p))) n = p;
    else return ts.isExpressionStatement(p);
  }
}

/** `expect(p).resolves.toBe(1)`, `expect(p).rejects.not.toThrow()`: an assertion that only happens later. */
function isLaterAssertion(node: ts.CallExpression): boolean {
  let later = false;
  let on: ts.Expression = node.expression;
  while (ts.isPropertyAccessExpression(on)) {
    if (on.name.text === 'resolves' || on.name.text === 'rejects') later = true;
    on = unparen(on.expression);
  }
  return later && ts.isCallExpression(on) && ts.isIdentifier(on.expression) && on.expression.text === 'expect';
}

/** `Promise.allSettled` never rejects: only its result says what failed. */
const isAllSettled = (node: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'allSettled' && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Promise';
