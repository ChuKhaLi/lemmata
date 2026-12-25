import ts from 'typescript';
import { enclosingChain, loadSource } from '../evidence/survivors.js';

/** An expression without the parentheses and type assertions around it. */
export function unwrapped(n: ts.Expression): ts.Expression {
  let e = n;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

/** Code in which Stryker has nothing to change, so that hiding it hides nothing. */
function bare(n: ts.Expression): boolean {
  const e = unwrapped(n);
  if (ts.isIdentifier(e) || ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isPropertyAccessExpression(e)) return !e.questionDotToken && bare(e.expression);
  if (ts.isElementAccessExpression(e)) return !e.questionDotToken && bare(e.expression) && bare(e.argumentExpression);
  return ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.arguments.every(bare);
}

/**
 * Where these top-level functions (`file#name`) have code inside a type assertion, as `file:line`. Stryker plants no faults
 * there, and no report says so.
 */
export function castsIn(root: string, functions: readonly string[]): string[] {
  const names = new Map<string, Set<string>>();
  for (const f of functions) {
    const i = f.lastIndexOf('#');
    names.set(f.slice(0, i), (names.get(f.slice(0, i)) ?? new Set()).add(f.slice(i + 1)));
  }
  const out = new Set<string>();
  for (const [file, wanted] of names) {
    const sf = loadSource(root, file)?.sf;
    if (!sf) continue;
    const visit = (n: ts.Node): void => {
      // An anonymous default export has no name to find it by; module-level code stands in for it.
      if ((ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n)) && !bare(n.expression) && wanted.has(enclosingChain(sf, n.getStart(sf))[0] ?? 'default')) {
        out.add(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...out];
}
