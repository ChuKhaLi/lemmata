import ts from 'typescript';
import { containsAssertion, unparen } from './cheats.js';

/**
 * Assertions in evidence whose failure cannot reach the test: caught and thrown away, or on a promise nobody waits for.
 * The finding cannot be approved, so honest forms must pass: a caught error kept for later, a retry loop, a flag checked
 * after the `try`, a rejection handed to a promise's own `reject`.
 */
export function losesAssertion(node: ts.Node, fcFns: Set<string>): boolean {
  if (ts.isTryStatement(node)) {
    const c = node.catchClause;
    return !!c && containsAssertion(node.tryBlock, fcFns) && (discards(c.block) || forgets(c) || asksNothing(c)) && !recordsSuccess(node, fcFns);
  }
  if (!ts.isCallExpression(node)) return false;
  if (isAllSettled(node)) return node.arguments.some((a) => containsAssertion(a, fcFns)) && isDropped(node, true);
  if (isLaterAssertion(node)) return isDropped(node, false) && rejectionHandlers(node).length === 0;
  const handler = rejectionHandler(node);
  return handler !== null && discardsRejection(handler) && containsAssertion((node.expression as ts.PropertyAccessExpression).expression, fcFns);
}

const isConsoleCall = (e: ts.Expression): boolean =>
  ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === 'console';
const isUndefined = (e: ts.Expression): boolean => ts.isVoidExpression(e) || (ts.isIdentifier(e) && e.text === 'undefined');

/** The names a statement assigns (`failed = true`), or null when it does anything else. */
function assigns(s: ts.Statement): string[] | null {
  const e = ts.isExpressionStatement(s) ? unparen(s.expression) : undefined;
  if (!e) return null;
  if (ts.isBinaryExpression(e) && ts.isIdentifier(e.left) && e.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && e.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return [e.left.text];
  if ((ts.isPostfixUnaryExpression(e) || ts.isPrefixUnaryExpression(e)) && ts.isIdentifier(e.operand)) return [e.operand.text];
  return null;
}

/** Does nothing with the failure: logging, `return`, or `return true`, which even calls it a success. */
const discardsIn = (s: ts.Statement): boolean => {
  if (ts.isEmptyStatement(s)) return true;
  if (ts.isReturnStatement(s)) return !s.expression || isUndefined(unparen(s.expression)) || unparen(s.expression).kind === ts.SyntaxKind.TrueKeyword;
  return ts.isExpressionStatement(s) && isConsoleCall(unparen(s.expression));
};
const discards = (block: ts.Block): boolean => block.statements.every(discardsIn);

/** `catch { failed = true; }` where nothing ever reads `failed`. */
function forgets(c: ts.CatchClause): boolean {
  const names: string[] = [];
  for (const s of c.block.statements) {
    const a = assigns(s);
    if (a) names.push(...a);
    else if (!discardsIn(s)) return false;
  }
  return names.length > 0 && names.every((n) => !isRead(c.getSourceFile(), n, 0));
}

/** `catch (e) { expect(e).toBeDefined(); }`: true of every error, a failed assertion included. */
const ASKS_NOTHING = /^expect\((\w+)\)\.(?:toBeDefined\(\)|toBeTruthy\(\)|not\.(?:toBeUndefined|toBeNull|toBeFalsy)\(\));?$/;
function asksNothing(c: ts.CatchClause): boolean {
  const e = c.variableDeclaration?.name;
  return !!e && ts.isIdentifier(e) && c.block.statements.length > 0 && c.block.statements.every((s) => ASKS_NOTHING.exec(s.getText().replace(/\s+/g, ''))?.[1] === e.text);
}

/** `name` is read somewhere after `from` (declaring it or assigning to it is no reading). */
function isRead(root: ts.Node, name: string, from: number): boolean {
  if (ts.isIdentifier(root) && root.text === name && root.pos >= from) {
    const p = root.parent;
    const declared = (ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === root;
    const target = ts.isBinaryExpression(p) && p.left === root && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    const member = ts.isPropertyAccessExpression(p) && p.name === root;
    if (!declared && !target && !member) return true;
  }
  return ts.forEachChild(root, (c) => isRead(c, name, from) || undefined) ?? false;
}

/**
 * The `try` notes that the assertion held, and the code after it depends on that: it returns or leaves a loop and a throw
 * or an assertion follows (a retry), or it sets a variable that is read later.
 */
function recordsSuccess(node: ts.TryStatement, fcFns: Set<string>): boolean {
  let around: ts.Node = node;
  while (around.parent && !ts.isFunctionLike(around)) around = around.parent;
  const complainsLater = (n: ts.Node): boolean =>
    n.end > node.end && ((n.pos >= node.end && (ts.isThrowStatement(n) || (ts.isCallExpression(n) && containsAssertion(n, fcFns)))) || (ts.forEachChild(n, (c) => complainsLater(c) || undefined) ?? false));
  const first = node.tryBlock.statements.findIndex((s) => containsAssertion(s, fcFns));
  return node.tryBlock.statements.slice(first + 1).some((s) => {
    if (ts.isReturnStatement(s) || ts.isBreakStatement(s)) return complainsLater(around);
    return assigns(s)?.some((n) => isRead(around, n, node.end)) ?? false;
  });
}

/** What a chain step does with a rejection: the argument of `.catch(h)`, the second of `.then(f, h)`. */
function rejectionHandler(node: ts.CallExpression): ts.Expression | null {
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const step = node.expression.name.text;
  return (step === 'catch' ? node.arguments[0] : step === 'then' ? node.arguments[1] : undefined) ?? null;
}

/** The handlers of the steps after `node` in its chain. */
function rejectionHandlers(node: ts.Expression): ts.Expression[] {
  const out: ts.Expression[] = [];
  for (let n: ts.Node = node; ; ) {
    const p = n.parent;
    if (ts.isParenthesizedExpression(p)) n = p;
    else if (ts.isPropertyAccessExpression(p) && p.expression === n && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      n = p.parent;
      const h = rejectionHandler(p.parent);
      if (h) out.push(h);
    } else return out;
  }
}

/** `() => {}`, `() => undefined`, `() => false`, `noop`, `(e) => console.log(e)`: after it nothing is wrong any more. */
function discardsRejection(h: ts.Expression): boolean {
  const f = unparen(h);
  if (ts.isIdentifier(f)) return f.text === 'noop';
  if (!ts.isArrowFunction(f) && !ts.isFunctionExpression(f)) return false;
  const constant = (e: ts.Expression): boolean =>
    isUndefined(e) || isConsoleCall(e) || ts.isLiteralExpression(e) || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(e.kind);
  if (!ts.isBlock(f.body)) return constant(unparen(f.body));
  return f.body.statements.every((s) => discardsIn(s) || (ts.isReturnStatement(s) && !!s.expression && constant(unparen(s.expression))));
}

/** The end of a call chain is a statement of its own (`p.then(...)`, `void p.then(...)`). awaited: `await p` counts too. */
function isDropped(node: ts.Expression, awaited: boolean): boolean {
  let n: ts.Node = node;
  for (;;) {
    const p = n.parent;
    if (ts.isParenthesizedExpression(p) || ts.isVoidExpression(p) || (awaited && ts.isAwaitExpression(p))) n = p;
    else if (ts.isPropertyAccessExpression(p) && p.expression === n && ts.isCallExpression(p.parent) && p.parent.expression === p) n = p.parent;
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
