import ts from 'typescript';
import { RULE_ID_PATTERN } from '../rules/schema.js';

/** Every `[R-…-NNN]` token in a test name whose body matches the rule id shape. */
export function extractRuleIds(testName: string): string[] {
  const ids: string[] = [];
  for (const m of testName.matchAll(/\[([^[\]]+)\]/g)) {
    const token = m[1]!;
    if (RULE_ID_PATTERN.test(token) && !ids.includes(token)) ids.push(token);
  }
  return ids;
}

/** Every distinct `[R-…-NNN]` token anywhere in source text, in order of appearance. */
export function ruleIdsInSource(source: string): string[] {
  return extractRuleIds(source);
}

export type RuleTestFacts = {
  /** an it/test/describe/suite call whose name carries `[ruleId]` */
  taggedTest: boolean;
  /** a call `witness('<ruleId>')` of the function imported from lemmata/witness */
  witnessCall: boolean;
  /** a call `checkProperty('<ruleId>', …)` of the function imported from lemmata/witness */
  propertyCall: boolean;
};

const TEST_CALL_ROOTS = new Set(['it', 'test', 'describe', 'suite']);
const WITNESS_MODULE = 'lemmata/witness';

/** Literal text of a string or template name (substitutions dropped), or null. */
function literalText(e: ts.Expression | undefined): string | null {
  if (!e) return null;
  if (ts.isStringLiteralLike(e)) return e.text;
  if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.map((s) => s.literal.text)].join(' ');
  return null;
}

/** Root identifier of `it`, `it.skip`, `it.each(t)` etc., when it is a test/suite function. */
function testRoot(expr: ts.Expression): string | null {
  let cur = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(cur) || ts.isCallExpression(cur) || ts.isPropertyAccessExpression(cur)) cur = cur.expression;
    else if (ts.isElementAccessExpression(cur)) cur = cur.expression;
    else if (ts.isIdentifier(cur)) return TEST_CALL_ROOTS.has(cur.text) ? cur.text : null;
    else return null;
  }
}

/**
 * What a rule's own test file really does, from its syntax tree (comments and strings do not count):
 * whether a test or suite name carries `[ruleId]`, and whether it calls the lemmata/witness
 * `witness`/`checkProperty` with that rule id. Shadowing is not tracked; the runtime only counts real calls.
 */
export function ruleTestFacts(file: string, source: string, ruleId: string): RuleTestFacts {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fns = new Map<string, 'witness' | 'checkProperty'>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.moduleSpecifier.text !== WITNESS_MODULE) continue;
    const nb = st.importClause?.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) namespaces.add(nb.name.text);
    else if (nb && !st.importClause?.isTypeOnly) {
      for (const el of nb.elements) {
        const orig = (el.propertyName ?? el.name).text;
        if (!el.isTypeOnly && (orig === 'witness' || orig === 'checkProperty')) fns.set(el.name.text, orig);
      }
    }
  }
  // A local declaration of the same name means the call may not reach lemmata/witness.
  const declared = new Set<string>();
  const collect = (n: ts.Node): void => {
    if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isParameter(n)) && n.name && ts.isIdentifier(n.name)) {
      declared.add(n.name.text);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const facts: RuleTestFacts = { taggedTest: false, witnessCall: false, propertyCall: false };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const c = node.expression;
      let fn: 'witness' | 'checkProperty' | undefined;
      if (ts.isIdentifier(c) && !declared.has(c.text)) fn = fns.get(c.text);
      else if (
        ts.isPropertyAccessExpression(c) &&
        ts.isIdentifier(c.expression) &&
        namespaces.has(c.expression.text) &&
        !declared.has(c.expression.text) &&
        (c.name.text === 'witness' || c.name.text === 'checkProperty')
      ) {
        fn = c.name.text;
      }
      if (fn !== undefined && literalText(node.arguments[0]) === ruleId) {
        if (fn === 'witness') facts.witnessCall = true;
        else facts.propertyCall = true;
      }
      if (testRoot(c) !== null && extractRuleIds(literalText(node.arguments[0]) ?? '').includes(ruleId)) facts.taggedTest = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return facts;
}
