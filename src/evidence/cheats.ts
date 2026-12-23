/**
 * Static cheat scanning for evidence tests, evidence helpers and the modules tests reach.
 * Static scanning is defense in depth: dynamic code (eval, new Function) can evade it, and the
 * hash-locked, human-reviewed evidence dir is the primary control.
 */
import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import ts from 'typescript';
import { DEFAULT_ALLOWED_BUILTINS, isHardLoader, LOADER_MODULES, normalizeBuiltin } from './builtins.js';
import { normalizeFindingText } from './findings.js';
import { extractRuleIds } from './ruleIds.js';

export { DEFAULT_ALLOWED_BUILTINS, normalizeBuiltin } from './builtins.js';

export type CheatCode =
  | 'skip'
  | 'only'
  | 'todo'
  | 'any-cast'
  | 'double-cast'
  | 'no-assertion'
  | 'obscured-test'
  | 'raw-fc-assert'
  | 'async-property'
  | 'helper-registers-test'
  | 'helper-imports-test-runtime'
  | 'unscanned-evidence-file'
  | 'file-snapshot'
  | 'junk-file-reference'
  | 'test-task-access'
  | 'unsafe-import'
  | 'runtime-refused-import'
  | 'runtime-refused-witness'
  | 'source-map-comment'
  | 'test-aware-code'
  | 'lost-assertion';

/**
 * Snapshot matchers that read a .snap file: Vitest runs .snap files as code and nothing scans them.
 * Inline snapshots live in the scanned, locked test file and stay allowed.
 */
const FILE_SNAPSHOT = new Set(['toMatchSnapshot', 'toMatchFileSnapshot', 'toThrowErrorMatchingSnapshot']);
/** OS junk files are not locked, so evidence must not name (and so read) them. */
const JUNK_FILE_NAME = /\.ds_store|thumbs\.db|desktop\.ini/i;
/**
 * The witness sink symbol (`lemmata.witness.sink`) and run keys (`lemmata_…`): evidence must not write
 * "lemmata." or "lemmata_" in any string or template part. Other uses (`'lemmata-tmp-'`, `.lemmata/rules`)
 * name no channel; a computed `Symbol.for(...)` key is refused on its own.
 */
const WITNESS_CHANNEL = /lemmata[._]/i;
/** Vitest runner internals that hand out the current test (and so its task.meta) without `.task`. */
const TASK_GETTERS = new Set(['getCurrentTest', 'getCurrentSuite']);
/**
 * Modules that hand out the current test or the witness sink. vitest exports "./*", so every `vitest/…`
 * subpath can reach the runner: evidence may import only bare `vitest`. Case-folded for case-insensitive disks.
 */
const isTaskRuntime = (spec: string): boolean => {
  const s = spec.toLowerCase().split(String.fromCharCode(92)).join('/');
  return s.startsWith('vitest/') || s === '@vitest/runner' || s.startsWith('@vitest/runner/');
};
const isWitnessModule = (spec: string): boolean => {
  const s = spec.toLowerCase().split(String.fromCharCode(92)).join('/');
  return s === 'lemmata/witness' || s.startsWith('lemmata/witness/');
};
/** The only values evidence may take from lemmata/witness (SINK would hand over the record channel). */
const WITNESS_EXPORTS = new Set(['witness', 'checkProperty']);
/** vi helpers whose first argument is loaded (or resolved) through the vite loader like an import specifier. */
const VI_LOADERS = new Set(['importActual', 'importMock', 'mock', 'doMock', 'unmock', 'doUnmock']);
/** Reflect reads that take a property key: `Reflect.get(ctx, 'task')` is `ctx.task`. */
const REFLECT_KEYED = new Set(['get', 'has', 'getOwnPropertyDescriptor', 'ownKeys']);
/**
 * `text`: the finding's first source line (whitespace collapsed), with ` …` when the flagged construct spans more
 * lines. `span`: for such a multi-line construct, the normalized text of all its lines (start line to end line); the
 * approval fingerprint covers it, so no line of an approved construct can change without re-approval.
 */
export type Cheat = { file: string; line: number; code: CheatCode; ruleIds: string[]; detail?: string; text?: string; span?: string };

const TEST_ROOTS = new Set(['it', 'test', 'xit', 'xtest']);
const SUITE_ROOTS = new Set(['describe', 'suite', 'xdescribe']);
const X_ROOTS = new Set(['xit', 'xtest', 'xdescribe']);

const DYNAMIC = '<dynamic>';

type Callee = { root: string; mods: string[]; rootNode: ts.Identifier };

/** Resolve `it`, `it.skip`, `it.skip.each(t)`, `it.skipIf(c)` etc. to a root name + modifiers. */
function resolveCallee(expr: ts.Expression): Callee | null {
  const mods: string[] = [];
  let cur: ts.Expression = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur)) cur = cur.expression;
    else if (ts.isPropertyAccessExpression(cur)) {
      mods.push(cur.name.text);
      cur = cur.expression;
    } else if (
      ts.isElementAccessExpression(cur) &&
      ts.isStringLiteralLike(cur.argumentExpression)
    ) {
      mods.push(cur.argumentExpression.text);
      cur = cur.expression;
    } else if (ts.isElementAccessExpression(cur)) {
      mods.push(DYNAMIC);
      cur = cur.expression;
    } else if (ts.isIdentifier(cur)) {
      const root = cur.text;
      if (!TEST_ROOTS.has(root) && !SUITE_ROOTS.has(root)) return null;
      return { root, mods, rootNode: cur };
    } else return null;
  }
}

function nameOf(arg: ts.Expression | undefined): string {
  if (!arg) return '';
  if (ts.isStringLiteralLike(arg)) return arg.text;
  return arg.getText();
}

const ASSERT_EXPECT_MEMBERS = new Set(['assertions', 'hasAssertions', 'soft', 'poll', 'unreachable']);

function isAssertCall(node: ts.CallExpression, fcFns: Set<string>): boolean {
  const c = node.expression;
  if (ts.isIdentifier(c)) {
    if (fcFns.has(c.text)) return false;
    return c.text === 'expect' || c.text === 'assert' || c.text === 'checkProperty';
  }
  if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression)) {
    const o = c.expression.text;
    if (o === 'assert') return !fcFns.has(o);
    if (o === 'expect') return ASSERT_EXPECT_MEMBERS.has(c.name.text);
  }
  return false;
}

function containsAssertion(node: ts.Node, fcFns: Set<string>): boolean {
  if (ts.isCallExpression(node) && isAssertCall(node, fcFns)) return true;
  return ts.forEachChild(node, (child) => (containsAssertion(child, fcFns) ? true : undefined)) ?? false;
}

/** A catch that throws the failure away: nothing in it, or only console calls and a bare `return`. */
function discardsFailure(block: ts.Block): boolean {
  return block.statements.every((s) => {
    if (ts.isEmptyStatement(s)) return true;
    if (ts.isReturnStatement(s)) return s.expression === undefined;
    const e = ts.isExpressionStatement(s) ? unparen(s.expression) : undefined;
    return !!e && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === 'console';
  });
}

const PROMISE_STEPS = new Set(['then', 'catch', 'finally']);

/** The end of a call chain is a statement of its own (`p.then(...)`, `void p.then(...)`): nobody waits for it. */
function isDropped(node: ts.Expression): boolean {
  let n: ts.Node = node;
  for (;;) {
    const p = n.parent;
    if (ts.isParenthesizedExpression(p) || ts.isVoidExpression(p)) n = p;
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

/** `() => {}`, `() => undefined`, `(e) => console.log(e)`: a rejection handler after which nothing is wrong any more. */
function discardsRejection(h: ts.Expression): boolean {
  const f = unparen(h);
  if (!ts.isArrowFunction(f) && !ts.isFunctionExpression(f)) return false;
  if (ts.isBlock(f.body)) return discardsFailure(f.body);
  const e = unparen(f.body);
  if (ts.isVoidExpression(e) || (ts.isIdentifier(e) && e.text === 'undefined') || e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.TrueKeyword) return true;
  return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === 'console';
}



/** A failure of an assertion here can never reach the test: it is caught and thrown away, or nobody waits for it. */
function losesAssertion(node: ts.Node, fcFns: Set<string>): boolean {
  if (ts.isTryStatement(node)) return !!node.catchClause && discardsFailure(node.catchClause.block) && containsAssertion(node.tryBlock, fcFns);
  if (!ts.isCallExpression(node)) return false;
  if (isLaterAssertion(node)) return isDropped(node);
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  const step = node.expression.name.text;
  if (!PROMISE_STEPS.has(step)) return false;
  // Awaited, but a later `.catch(() => undefined)` has already thrown the failure away.
  const handler = node.arguments[step === 'catch' ? 0 : step === 'then' ? 1 : -1];
  if (handler && discardsRejection(handler) && !isDropped(node) && containsAssertion(node.expression.expression, fcFns)) return true;
  return node.arguments.some((a) => (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) && containsAssertion(a.body, fcFns)) && isDropped(node);
}

const FC_RAW = new Set(['assert', 'check']);

/**
 * Names bound to fast-check in a file: `ns` holds the module object (default/namespace import,
 * aliases of it, and the conventional `fc`), `fns` holds names bound to its assert/check
 * (named imports, destructuring, `const a = fc.assert`). Over-approximates (no scope analysis): fail closed.
 */
function fastCheckBindings(sf: ts.SourceFile): { ns: Set<string>; fns: Set<string> } {
  const ns = new Set<string>(['fc']);
  const fns = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (st.moduleSpecifier.text !== 'fast-check') continue;
    const clause = st.importClause;
    if (!clause) continue;
    if (clause.name) ns.add(clause.name.text);
    const nb = clause.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) ns.add(nb.name.text);
    else if (nb) {
      for (const el of nb.elements) {
        const orig = (el.propertyName ?? el.name).text;
        if (FC_RAW.has(orig)) fns.add(el.name.text);
        else if (orig === 'default' || orig === 'fc') ns.add(el.name.text);
      }
    }
  }
  const decls: ts.VariableDeclaration[] = [];
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer) decls.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const rawMember = (e: ts.Expression): boolean => {
    e = unparen(e);
    if (ts.isPropertyAccessExpression(e)) return ts.isIdentifier(e.expression) && ns.has(e.expression.text) && FC_RAW.has(e.name.text);
    if (ts.isElementAccessExpression(e)) {
      return (
        ts.isIdentifier(e.expression) &&
        ns.has(e.expression.text) &&
        ts.isStringLiteralLike(e.argumentExpression) &&
        FC_RAW.has(e.argumentExpression.text)
      );
    }
    return false;
  };
  for (let changed = true; changed; ) {
    changed = false;
    const add = (set: Set<string>, name: string) => {
      if (!set.has(name)) {
        set.add(name);
        changed = true;
      }
    };
    for (const d of decls) {
      const init = unparen(d.initializer!);
      if (ts.isIdentifier(d.name)) {
        if (ts.isIdentifier(init) && ns.has(init.text)) add(ns, d.name.text);
        else if (ts.isIdentifier(init) && fns.has(init.text)) add(fns, d.name.text);
        else if (rawMember(init)) add(fns, d.name.text);
      } else if (ts.isObjectBindingPattern(d.name) && ts.isIdentifier(init) && ns.has(init.text)) {
        for (const el of d.name.elements) {
          const key = el.propertyName ?? el.name;
          const orig = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : null;
          if (orig !== null && FC_RAW.has(orig) && ts.isIdentifier(el.name)) add(fns, el.name.text);
        }
      }
    }
  }
  return { ns, fns };
}

/** True when an identifier is a value reference (not a declaration name or a property name). */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isBindingElement(p)) return false;
  if (ts.isVariableDeclaration(p) && p.name === id) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p)) && p.name === id) return false;
  if ((ts.isParameter(p) || ts.isFunctionDeclaration(p)) && p.name === id) return false;
  if (isDeclaredMemberName(id)) return false;
  return true;
}

/**
 * The name of a declared member (`require?: …` in an interface, a class field or method, an accessor,
 * an enum member) names a property; it never reads the variable or global of that name. Object-literal
 * keys are NOT covered: as a destructuring-assignment target (`({ createRequire: r } = mod)`) a key
 * reads the property. Reads such as `m.createRequire` or `{ createRequire }` are not covered either.
 */
function isDeclaredMemberName(id: ts.Identifier): boolean {
  const p = id.parent;
  return (
    !!p &&
    (ts.isPropertySignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p)) &&
    p.name === id
  );
}

function unparen(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/**
 * Local names of `checkProperty` imported from lemmata/witness that nothing else in the file
 * declares (a shadowing parameter, variable, function or other import makes the name untrusted).
 */
function trustedCheckPropertyNames(sf: ts.SourceFile): Set<string> {
  const trusted = new Set<string>();
  const imported = new Set<ts.Identifier>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (st.moduleSpecifier.text !== 'lemmata/witness' || st.importClause?.isTypeOnly) continue;
    const nb = st.importClause?.namedBindings;
    if (!nb || !ts.isNamedImports(nb)) continue;
    for (const el of nb.elements) {
      if (!el.isTypeOnly && (el.propertyName ?? el.name).text === 'checkProperty') {
        trusted.add(el.name.text);
        imported.add(el.name);
      }
    }
  }
  if (trusted.size === 0) return trusted;
  const visit = (n: ts.Node): void => {
    const name = (n as { name?: ts.Node }).name;
    if (
      name &&
      ts.isIdentifier(name) &&
      !imported.has(name) &&
      (ts.isVariableDeclaration(n) ||
        ts.isParameter(n) ||
        ts.isBindingElement(n) ||
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isClassDeclaration(n) ||
        ts.isClassExpression(n) ||
        ts.isImportSpecifier(n) ||
        ts.isImportClause(n) ||
        ts.isNamespaceImport(n) ||
        ts.isImportEqualsDeclaration(n) ||
        ts.isEnumDeclaration(n) ||
        ts.isModuleDeclaration(n))
    ) {
      trusted.delete(name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return trusted;
}

function leaksNamespace(id: ts.Identifier, trustedCheckProperty: Set<string>): boolean {
  let top: ts.Node = id;
  while (ts.isParenthesizedExpression(top.parent) || ts.isNonNullExpression(top.parent)) top = top.parent;
  const p = top.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === top) return false;
  // Only literal keys: `fc[k]` could be any member, including assert/check (literal raw keys are flagged elsewhere).
  if (ts.isElementAccessExpression(p) && p.expression === top) return !ts.isStringLiteralLike(p.argumentExpression);
  if (ts.isTypeOfExpression(p)) return false;
  // Export specifiers are judged by reExportsFastCheck.
  if (ts.isExportSpecifier(p)) return false;
  if (ts.isVariableDeclaration(p) && p.initializer === top) {
    const stmt = p.parent.parent;
    if (ts.isVariableStatement(stmt) && (ts.getCombinedModifierFlags(p) & ts.ModifierFlags.Export) !== 0) return true;
    // fastCheckBindings tracks `const F = fc` and destructuring with static keys; anything else
    // (`...rest`, computed keys, array patterns) hides assert/check under an untracked name.
    if (ts.isIdentifier(p.name)) return false;
    if (!ts.isObjectBindingPattern(p.name)) return true;
    return p.name.elements.some((el) => {
      if (el.dotDotDotToken) return true;
      const key = el.propertyName ?? el.name;
      return !(ts.isIdentifier(key) || ts.isStringLiteralLike(key)) || !ts.isIdentifier(el.name);
    });
  }
  if (ts.isCallExpression(p) && p.arguments.includes(top as ts.Expression)) {
    const c = unparen(p.expression);
    return !(ts.isIdentifier(c) && trustedCheckProperty.has(c.text));
  }
  return true;
}

function reExportsFastCheck(node: ts.ExportDeclaration, ns: Set<string>): boolean {
  const spec = node.moduleSpecifier;
  const clause = node.exportClause;
  if (spec) {
    if (!ts.isStringLiteralLike(spec) || spec.text !== 'fast-check') return false;
    if (!clause || ts.isNamespaceExport(clause)) return true;
    return clause.elements.some((el) => {
      const orig = (el.propertyName ?? el.name).text;
      return !el.isTypeOnly && (FC_RAW.has(orig) || orig === 'default' || orig === 'fc');
    });
  }
  // Local `export { fc as F }`: the namespace leaves under a name importers will not treat as fast-check.
  if (!clause || !ts.isNamedExports(clause)) return false;
  return clause.elements.some((el) => !el.isTypeOnly && ns.has((el.propertyName ?? el.name).text));
}

/** The property a binding element reads: `task` in both `{ task }` and `{ task: t }`. */
function bindingKey(el: ts.BindingElement): string | null {
  const key = el.propertyName ?? el.name;
  return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : null;
}

/** The literal specifier of a static import/re-export, `import x = require()`, `import()` or `require()`. */
function moduleSpecifierOf(node: ts.Node): ts.StringLiteralLike | null {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return node.moduleSpecifier;
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  ) {
    return node.moduleReference.expression;
  }
  if (ts.isCallExpression(node) && isLoaderCall(node)) {
    const arg = node.arguments[0];
    if (arg && ts.isStringLiteralLike(arg)) return arg;
  }
  return null;
}

/** `import(...)` or `require(...)`. */
function isLoaderCall(node: ts.CallExpression): boolean {
  const c = unparen(node.expression);
  return c.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(c) && c.text === 'require') || isViLoaderCall(node);
}

/** `vi.importActual(...)`, `vi['mock'](...)` and the other VI_LOADERS. */
function isViLoaderCall(node: ts.CallExpression): boolean {
  const c = unparen(node.expression);
  const name = ts.isPropertyAccessExpression(c)
    ? c.name.text
    : ts.isElementAccessExpression(c) && ts.isStringLiteralLike(c.argumentExpression)
      ? c.argumentExpression.text
      : null;
  if (name === null || !VI_LOADERS.has(name)) return false;
  const on = unparen((c as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
  return isVitestVi(on);
}

/**
 * `vi` that may be vitest's vi: unbound (the vitest import or the globals-mode global) or bound by any import (a shim
 * module can re-export it). Only a local variable, parameter, function or class called `vi` is exempt.
 */
function isVitestVi(e: ts.Node): boolean {
  if (!ts.isIdentifier(e) || e.text !== 'vi') return false;
  const scope = bindingScopeOf(e);
  return scope === undefined || importsName(scope, e.text);
}

/** True when an import statement directly in `scope` (a file or module block) binds `name`. */
function importsName(scope: ts.Node, name: string): boolean {
  if (!ts.isSourceFile(scope) && !ts.isModuleBlock(scope)) return false;
  return scope.statements.some((st) => {
    if (ts.isImportEqualsDeclaration(st)) return st.name.text === name;
    if (!ts.isImportDeclaration(st) || !st.importClause) return false;
    const c = st.importClause;
    if (c.name?.text === name) return true;
    const nb = c.namedBindings;
    if (!nb) return false;
    return ts.isNamespaceImport(nb) ? nb.name.text === name : nb.elements.some((el) => el.name.text === name);
  });
}

/** A name in a type (`x: Symbol`, `typeof vi.fn` in a type), which reads no value. */
function inTypePosition(id: ts.Identifier): boolean {
  let n: ts.Node = id;
  while (ts.isQualifiedName(n.parent)) n = n.parent;
  return ts.isTypeReferenceNode(n.parent) || ts.isTypeQueryNode(n.parent) || ts.isExpressionWithTypeArguments(n.parent) && ts.isHeritageClause(n.parent.parent) && n.parent.parent.token === ts.SyntaxKind.ImplementsKeyword;
}

/** `e` as the callee of a call, through parentheses. */
function isCalleeOf(e: ts.Node): boolean {
  let top = e;
  while (ts.isParenthesizedExpression(top.parent)) top = top.parent;
  return ts.isCallExpression(top.parent) && top.parent.expression === top;
}

/** The member name of `o.n` / `o['n']`, or null. */
const memberName = (n: ts.Node): string | null =>
  ts.isPropertyAccessExpression(n)
    ? n.name.text
    : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)
      ? n.argumentExpression.text
      : null;

/**
 * vi loader parity with require: the VI_LOADERS checks only see direct `vi.x(...)` calls, so `vi` itself may only be
 * the object of a member access (no `const v = vi`, `use(vi)`, `{ importActual } = vi`, `{ vi as v }`,
 * `import * as V from 'vitest'`), and its loader members may only be called directly (no `.call`, no alias).
 */
function viEscapes(node: ts.Node): boolean {
  // `import('vitest')` / `require('vitest')` hand out `vi` under any name: only static named imports are checked.
  const spec = moduleSpecifierOf(node);
  if (spec !== null && spec.text.toLowerCase() === 'vitest' && !ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) return true;
  // `vi[k]` with a computed key can name any loader member.
  if (
    ts.isElementAccessExpression(node) &&
    isVitestVi(unparen(node.expression)) &&
    !ts.isStringLiteralLike(node.argumentExpression)
  ) {
    return true;
  }
  if (ts.isImportSpecifier(node) && !node.isTypeOnly && node.propertyName && node.propertyName.text === 'vi' && node.name.text !== 'vi') return true;
  if (
    ts.isNamespaceImport(node) &&
    ts.isImportClause(node.parent) &&
    !node.parent.isTypeOnly &&
    ts.isStringLiteralLike(node.parent.parent.moduleSpecifier) &&
    node.parent.parent.moduleSpecifier.text === 'vitest'
  ) {
    return true;
  }
  if (isVitestVi(node) && isReference(node as ts.Identifier) && !inTypePosition(node as ts.Identifier)) {
    const p = node.parent;
    const memberObject = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === node;
    return !memberObject && !ts.isTypeOfExpression(p);
  }
  const name = memberName(node);
  if (name !== null && VI_LOADERS.has(name)) {
    const on = unparen((node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
    const onVi = isVitestVi(on);
    // `.vi.importActual` on anything (a namespace or an alias), or `vi.importActual` not called directly
    if (!onVi) return memberName(on) === 'vi';
    return !isCalleeOf(node);
  }
  return false;
}

/** `Symbol.for(...)` with a computed key or a key naming lemmata, or `Symbol.for` taken as a value. */
function symbolForTask(node: ts.Node): boolean {
  // `Symbol` itself may only be called (`Symbol('x')`), probed with typeof, or read with a literal member
  // (`Symbol.iterator`): an alias or `Reflect.get(Symbol, 'for')` reaches Symbol.for unchecked.
  if (ts.isIdentifier(node) && node.text === 'Symbol' && isReference(node) && !inTypePosition(node) && !isLocallyBound(node)) {
    const p = node.parent;
    if (ts.isElementAccessExpression(p) && p.expression === node) return !ts.isStringLiteralLike(p.argumentExpression);
    return !ts.isPropertyAccessExpression(p) && !isCalleeOf(node) && !ts.isTypeOfExpression(p);
  }
  if (memberName(node) !== 'for') return false;
  const on = unparen((node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
  if (!ts.isIdentifier(on) || on.text !== 'Symbol') return false;
  if (!isCalleeOf(node)) return true;
  let top: ts.Node = node;
  while (ts.isParenthesizedExpression(top.parent)) top = top.parent;
  const arg = (top.parent as ts.CallExpression).arguments[0];
  return !arg || !ts.isStringLiteralLike(arg) || /lemmata/i.test(arg.text);
}

/** Global constructors whose prototype a test must not patch, and the globals whose own members it must not patch. */
const BUILTIN_CTORS = new Set(['Object', 'Array', 'Function', 'WeakMap', 'Map', 'Set', 'Promise', 'Symbol', 'String', 'Number', 'Reflect', 'JSON']);
const BUILTIN_OWNERS = new Set(['Object', 'Reflect', 'Array', 'Function', 'WeakMap', 'Map', 'Symbol', 'JSON']);
/** Calls that write a property (or the prototype) of their first argument. */
const WRITING_CALLS = new Map<string, ReadonlySet<string>>([
  ['Object', new Set(['defineProperty', 'defineProperties', 'assign', 'setPrototypeOf'])],
  ['Reflect', new Set(['set', 'defineProperty', 'deleteProperty', 'setPrototypeOf'])],
]);

/** Parentheses, `as`, `satisfies`, `<T>x` and `x!` around an expression. */
function stripCasts(e: ts.Expression): ts.Expression {
  let x = e;
  for (;;) {
    if (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isTypeAssertionExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
    else return x;
  }
}

/** `Array.prototype` (a global constructor's prototype) or a global built-in such as `Object` itself. */
function isBuiltinTarget(e: ts.Expression): boolean {
  const x = stripCasts(e);
  if (ts.isIdentifier(x)) return BUILTIN_OWNERS.has(x.text) && !isLocallyBound(x);
  if (memberName(x) !== 'prototype') return false;
  const o = stripCasts((x as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
  return ts.isIdentifier(o) && BUILTIN_CTORS.has(o.text) && !isLocallyBound(o);
}

/** `Array.prototype.map`, `Object['freeze']`: a member of a built-in target. */
function isBuiltinMember(e: ts.Expression): boolean {
  const x = stripCasts(e);
  return (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && isBuiltinTarget(x.expression);
}

/**
 * A write to a built-in the meta lock relies on (`Array.prototype.map = f`, `Object.freeze = f`, `delete …`,
 * `Object.defineProperty(Array.prototype, 'map', …)`, `Reflect.set(WeakMap.prototype, 'get', f)`, destructuring
 * into one): a test could forge records by replacing what lemmata's afterEach copies them with.
 */
function patchesBuiltin(node: ts.Node): boolean {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
    const left = stripCasts(node.left);
    if (isBuiltinMember(left)) return true;
    if (!ts.isArrayLiteralExpression(left) && !ts.isObjectLiteralExpression(left)) return false;
    const inPattern = (n: ts.Node): boolean =>
      (ts.isExpression(n) && isBuiltinMember(n)) || (ts.forEachChild(n, (c) => (inPattern(c) ? true : undefined)) ?? false);
    return inPattern(left);
  }
  if (ts.isDeleteExpression(node)) return isBuiltinMember(node.expression);
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
    return isBuiltinMember(node.operand);
  }
  if (ts.isCallExpression(node)) {
    const c = stripCasts(node.expression);
    const name = memberName(c);
    if (name === null) return false;
    const on = stripCasts((c as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
    if (!ts.isIdentifier(on) || isLocallyBound(on) || !WRITING_CALLS.get(on.text)?.has(name)) return false;
    const target = node.arguments[0];
    return target !== undefined && isBuiltinTarget(target);
  }
  return false;
}

/** An import/re-export of lemmata/witness that takes more than the `witness` and `checkProperty` values. */
function takesMoreThanWitness(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) return false;
    if (clause.name) return true;
    const nb = clause.namedBindings;
    if (!nb) return false;
    if (ts.isNamespaceImport(nb)) return true;
    return nb.elements.some((el) => !el.isTypeOnly && !WITNESS_EXPORTS.has((el.propertyName ?? el.name).text));
  }
  if (node.isTypeOnly) return false;
  const ec = node.exportClause;
  if (!ec || ts.isNamespaceExport(ec)) return true;
  return ec.elements.some((el) => !el.isTypeOnly && !WITNESS_EXPORTS.has((el.propertyName ?? el.name).text));
}

/** `require` used other than as a direct call or `require.resolve(...)`/`typeof require`: an alias or `.call` can load anything. */
function requireEscapes(node: ts.Node): boolean {
  if (!ts.isIdentifier(node) || node.text !== 'require' || !isReference(node)) return false;
  const p = node.parent;
  const directCall = ts.isCallExpression(p) && unparen(p.expression) === node;
  return !directCall && !isRequireProbe(node);
}

/**
 * A literal `'task'` argument to a keyed Reflect read (`Reflect.get(c, 'task')`) or to any call rooted at
 * `Object` (`Object.hasOwn`, `Object.getOwnPropertyDescriptor`, `Object.prototype.hasOwnProperty.call`).
 */
function reflectsTask(node: ts.CallExpression): boolean {
  const c = unparen(node.expression);
  const name = ts.isPropertyAccessExpression(c)
    ? c.name.text
    : ts.isElementAccessExpression(c) && ts.isStringLiteralLike(c.argumentExpression)
      ? c.argumentExpression.text
      : null;
  if (name === null || !node.arguments.some((a) => ts.isStringLiteralLike(a) && a.text === 'task')) return false;
  // Root of the callee's member chain: `Reflect` in `Reflect.get`, `Object` in `Object.prototype.hasOwnProperty.call`.
  let on: ts.Expression = c;
  while (ts.isPropertyAccessExpression(on) || ts.isElementAccessExpression(on)) on = unparen(on.expression);
  if (!ts.isIdentifier(on)) return false;
  return (on.text === 'Reflect' && REFLECT_KEYED.has(name)) || on.text === 'Object';
}

/**
 * A loader query (`?raw`, `?url`) or percent-encoding (`%3F`), an absolute specifier (`/`, `\`, drive letter,
 * any URL scheme but `node:`), a relative one that leaves the repo from `file` (repo-relative POSIX), or a bare one with a `.`,
 * `..` or empty segment (`pkg/../../.env`), or a relative one into a test-runtime package under `node_modules`
 * (`../../node_modules/@vitest/runner/…` would pass the bare-specifier checks). Plain bare package specifiers are fine.
 */
function unsafeSpecifier(file: string, spec: string): boolean {
  if (spec.includes('?') || spec.includes('%')) return true;
  const s = spec.split(String.fromCharCode(92)).join('/');
  // A drive letter, or any URL scheme but `node:` and `cloudflare:` (the Workers pool's `cloudflare:test`) (`file:`, `data:` inline code, `http(s):`, `blob:`, `virtual:`…).
  if (/^\//.test(s) || (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^(?:node|cloudflare):/i.test(s))) return true;
  if (s !== '.' && s !== '..' && !s.startsWith('./') && !s.startsWith('../')) {
    return s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..') || reachesRuntimePackage(s);
  }
  // `..` past a node_modules segment walks out of the package the check below reads (`node_modules/x/../vitest`).
  const segs = s.toLowerCase().split('/');
  const nm = segs.indexOf('node_modules');
  if (nm >= 0 && segs.slice(nm + 1).includes('..')) return true;
  const r = posix.normalize(posix.join(posix.dirname(file), s));
  return r === '..' || r.startsWith('../') || reachesRuntimePackage(r);
}

/** The relative path past its last `node_modules` segment names vitest, @vitest/*, lemmata, or a hidden dir (.pnpm, .vite). */
function reachesRuntimePackage(s: string): boolean {
  const segs = s.toLowerCase().split('/');
  const i = segs.lastIndexOf('node_modules');
  if (i < 0) return false;
  const pkg = segs[i + 1] ?? '';
  return pkg === '' || pkg.startsWith('.') || pkg === 'vitest' || pkg === '@vitest' || pkg === 'lemmata';
}

/** `import.meta.glob(...)` / `import.meta['glob']`: loads files by pattern, so nothing names (or scans) them. */
function isImportMetaGlob(node: ts.Node): boolean {
  const onImportMeta = (e: ts.Expression): boolean =>
    ts.isMetaProperty(e) && e.keywordToken === ts.SyntaxKind.ImportKeyword && e.name.text === 'meta';
  return (
    (ts.isPropertyAccessExpression(node) && onImportMeta(node.expression) && node.name.text.startsWith('glob')) ||
    (ts.isElementAccessExpression(node) &&
      onImportMeta(node.expression) &&
      !(ts.isStringLiteralLike(node.argumentExpression) && !node.argumentExpression.text.startsWith('glob')))
  );
}

export function scanEvidenceFile(path: string, source: string): Cheat[] {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kindOf(path));
  const fcb = fastCheckBindings(sf);
  const trustedCp = trustedCheckPropertyNames(sf);
  const cheats: Cheat[] = [];
  const idStack: string[][] = [];

  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const inherited = () => {
    for (let i = idStack.length - 1; i >= 0; i--) if (idStack[i]!.length) return idStack[i]!;
    return [];
  };
  const add = (n: ts.Node, code: CheatCode, ruleIds: string[]) =>
    cheats.push({ file: path, line: lineOf(n), code, ruleIds });

  const visit = (node: ts.Node): void => {
    if (strictGlobalCheat(node)) add(node, 'obscured-test', inherited());
    if (losesAssertion(node, fcb.fns)) add(node, 'lost-assertion', inherited());

    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      if (node.type.kind === ts.SyntaxKind.AnyKeyword) add(node, 'any-cast', inherited());
      if (ts.isAsExpression(node)) {
        const inner = unparen(node.expression);
        if (
          ts.isAsExpression(inner) &&
          (inner.type.kind === ts.SyntaxKind.UnknownKeyword ||
            inner.type.kind === ts.SyntaxKind.AnyKeyword)
        ) {
          add(node, 'double-cast', inherited());
        }
      }
    }

    if (ts.isImportSpecifier(node) && node.propertyName) {
      const orig = node.propertyName.text;
      if ((TEST_ROOTS.has(orig) || SUITE_ROOTS.has(orig)) && node.name.text !== orig) {
        add(node, 'obscured-test', []);
      }
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      const c = resolveCallee(node.initializer);
      if (
        c &&
        !c.mods.includes('extend') &&
        // A dynamic call initializer is already reported by the CallExpression branch.
        !(c.mods.includes(DYNAMIC) && ts.isCallExpression(unparen(node.initializer)))
      ) {
        add(node, 'obscured-test', inherited());
      }
    }

    // Re-exporting fast-check's assert/check (or the module itself) hands it to importers under a name
    // fastCheckBindings cannot follow: `export * from 'fast-check'`, `export { assert } from 'fast-check'`,
    // `export * as F from 'fast-check'`, `export { default as F } from 'fast-check'`, `export { fc as F }`.
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && reExportsFastCheck(node, fcb.ns)) {
      add(node, 'raw-fc-assert', inherited());
    }
    if (
      (ts.isPropertyAccessExpression(node) && FILE_SNAPSHOT.has(node.name.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        FILE_SNAPSHOT.has(node.argumentExpression.text))
    ) {
      add(node, 'file-snapshot', inherited());
    }
    // Witness records travel in the test's task.meta under a random run key and through a global sink:
    // evidence must not reach the task (`ctx.task`, `c['task']`, `({ task })`, `Reflect.get(c, 'task')`,
    // vitest's runner getters) or name the channel in any string.
    const spec = moduleSpecifierOf(node);
    const isSpecifier = ts.isStringLiteralLike(node) && moduleSpecifierOf(node.parent) === node;
    const witnessModule = spec !== null && isWitnessModule(spec.text);
    if (
      (spec !== null && isTaskRuntime(spec.text)) ||
      // only the named `witness`/`checkProperty` imports: never SINK, default, namespace, export * or a dynamic load
      (witnessModule && !((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && !takesMoreThanWitness(node))) ||
      (ts.isIdentifier(node) && TASK_GETTERS.has(node.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        TASK_GETTERS.has(node.argumentExpression.text)) ||
      (ts.isCallExpression(node) && reflectsTask(node)) ||
      symbolForTask(node) ||
      patchesBuiltin(node) ||
      (ts.isPropertyAccessExpression(node) && node.name.text === 'task') ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === 'task') ||
      (ts.isBindingElement(node) &&
        ts.isObjectBindingPattern(node.parent) &&
        bindingKey(node) === 'task') ||
      ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
        !isSpecifier &&
        WITNESS_CHANNEL.test(node.text))
    ) {
      add(node, 'test-task-access', inherited());
    }
    // In the Workers pool the vite loader runs in host Node: loader queries (`?raw`), absolute or
    // out-of-repo specifiers and import.meta.glob would read host files nothing locks or scans. A loader call
    // whose specifier is computed cannot be checked, so it is refused too.
    // `vi.mock(import('./x'))` is fine: the inner import() is checked on its own. Loader escapes (aliased
    // or `.call`ed require, createRequire, module.require, process.mainModule…) are refused as in helpers.
    const opaqueLoad =
      ts.isCallExpression(node) &&
      isLoaderCall(node) &&
      spec === null &&
      !(isViLoaderCall(node) && node.arguments[0] !== undefined && ts.isCallExpression(node.arguments[0]) && unparen(node.arguments[0].expression).kind === ts.SyntaxKind.ImportKeyword);
    const loaderEscape =
      requireEscapes(node) ||
      viEscapes(node) ||
      (ts.isIdentifier(node) && LOADER_NAMES.has(node.text) && !isDeclaredMemberName(node)) ||
      ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'module' &&
        memberName(node) === 'require') ||
      readsLoaderMember(node);
    if (opaqueLoad || loaderEscape || (spec !== null && unsafeSpecifier(path, spec.text)) || isImportMetaGlob(node)) {
      add(node, 'unsafe-import', inherited());
    }
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
      JUNK_FILE_NAME.test(node.text)
    ) {
      add(node, 'junk-file-reference', inherited());
    }

    // The fast-check module object may only be read from (`fc.integer()`) or handed to checkProperty.
    // Any other use (`export default fc`, `export const F = fc`, `return fc`, `{ fc }`) passes it on
    // under a name the scan cannot follow. Aliases (`const F = fc`) are already tracked and allowed.
    if (ts.isIdentifier(node) && fcb.ns.has(node.text) && isReference(node) && leaksNamespace(node, trustedCp)) {
      add(node, 'raw-fc-assert', inherited());
    }

    // fast-check's asyncProperty in any form (member, string key, named import, destructuring): checkProperty runs
    // properties synchronously, so an async property's body never runs and the test checks nothing. Matched by
    // name on any object: fails closed.
    const ASYNC = 'asyncProperty';
    if (
      (ts.isPropertyAccessExpression(node) && node.name.text === ASYNC) ||
      (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === ASYNC) ||
      (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === ASYNC) ||
      (ts.isBindingElement(node) &&
        (() => {
          const key = node.propertyName ?? node.name;
          return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === ASYNC;
        })())
    ) {
      add(node, 'async-property', inherited());
    }

    // Any use of fast-check's assert/check (called, aliased or passed on): properties must go through checkProperty.
    if (
      (ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        fcb.ns.has(node.expression.text) &&
        FC_RAW.has(node.name.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        fcb.ns.has(node.expression.text) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        FC_RAW.has(node.argumentExpression.text)) ||
      (ts.isIdentifier(node) && fcb.fns.has(node.text) && isReference(node))
    ) {
      add(node, 'raw-fc-assert', inherited());
    }

    if (ts.isCallExpression(node)) {
      const callee = resolveCallee(node.expression);
      // Only the outermost call of a chain (the one carrying name + body) is a test/suite call.
      if (callee && callee.mods.includes(DYNAMIC) && !isFactoryOfOuter(node)) {
        const own = extractRuleIds(nameOf(node.arguments[0]));
        add(node, 'obscured-test', own.length ? own : inherited());
        idStack.push(own);
        ts.forEachChild(node, visit);
        idStack.pop();
        return;
      } else if (callee && callee.mods.includes('extend') && TEST_ROOTS.has(callee.root)) {
        add(node, 'obscured-test', inherited());
      } else if (callee && !isFactoryOfOuter(node)) {
        const isTest = TEST_ROOTS.has(callee.root);
        const own = extractRuleIds(nameOf(node.arguments[0]));
        const effective = own.length ? own : inherited();
        const skipped = X_ROOTS.has(callee.root) || callee.mods.some((m) => m === 'skip' || m === 'skipIf' || m === 'runIf');
        const todo = callee.mods.includes('todo');
        if (skipped) add(node, 'skip', effective);
        if (callee.mods.includes('only')) add(node, 'only', effective);
        if (todo) add(node, 'todo', effective);
        if (isTest && !skipped && !todo) {
          const fn = node.arguments.find(
            (a): a is ts.ArrowFunction | ts.FunctionExpression =>
              ts.isArrowFunction(a) || ts.isFunctionExpression(a),
          );
          if (!fn) add(node, 'obscured-test', effective);
          else if (!containsAssertion(fn.body, fcb.fns)) add(node, 'no-assertion', effective);
        }
        idStack.push(own);
        ts.forEachChild(node, visit);
        idStack.pop();
        return;
      }
    }
    ts.forEachChild(node, visit);
  };

  /** `it.each(table)` is the callee of the real test call, not a test call itself. */
  function isFactoryOfOuter(node: ts.CallExpression): boolean {
    const p = node.parent;
    return !!p && ts.isCallExpression(p) && p.expression === node;
  }

  visit(sf);
  return cheats;
}

const HELPER_FORBIDDEN_CALLS = new Set(['witness', 'checkProperty']);

/** vitest, @vitest/* and lemmata/witness: only tagged evidence tests may load them. */
const isTestRuntime = (spec: string): boolean => {
  const s = spec.toLowerCase();
  return s === 'vitest' || s.startsWith('vitest/') || s.startsWith('@vitest/') || s === 'lemmata/witness' || s.startsWith('lemmata/witness/');
};

const kindOf = (p: string): ts.ScriptKind =>
  /\.tsx$/.test(p) ? ts.ScriptKind.TSX : /\.jsx$/.test(p) ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(p) ? ts.ScriptKind.JS : ts.ScriptKind.TS;

/** Names a binding pattern declares. */
function patternNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) out.add(name.text);
  else for (const el of name.elements) if (!ts.isOmittedExpression(el)) patternNames(el.name, out);
}

/**
 * True for `declare` declarations and anything inside an ambient context (a `declare` ancestor such as
 * `declare namespace`/`declare module`/`declare global`, or a .d.ts file): they bind nothing at runtime.
 */
const isAmbient = (st: ts.Node): boolean => {
  for (let n: ts.Node | undefined = st; n; n = n.parent) {
    if (ts.isSourceFile(n)) return n.isDeclarationFile;
    if (ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return true;
  }
  return false;
};

/** A namespace that holds only types emits no runtime binding. */
const isInstantiated = (m: ts.ModuleDeclaration): boolean => {
  const body = m.body;
  if (!body) return false;
  if (ts.isModuleDeclaration(body)) return isInstantiated(body);
  if (!ts.isModuleBlock(body)) return true;
  return body.statements.some(
    (s) => !(ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && !(ts.isModuleDeclaration(s) && !isInstantiated(s)),
  );
};

/** Names declared directly by one statement (hoisting of var is handled by the caller). */
function statementNames(st: ts.Node, out: Set<string>): void {
  if (isAmbient(st)) return;
  if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) patternNames(d.name, out);
  else if (ts.isFunctionDeclaration(st)) {
    // An overload signature without a body declares no runtime value.
    if (st.name && st.body) out.add(st.name.text);
  } else if ((ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) out.add(st.name.text);
  else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
    if (isInstantiated(st)) out.add(st.name.text);
  } else if (ts.isImportEqualsDeclaration(st)) {
    // Only `import x = require('mod')` of a non-runtime module; `import x = globalThis.it` aliases a global.
    if (
      !st.isTypeOnly &&
      ts.isExternalModuleReference(st.moduleReference) &&
      ts.isStringLiteralLike(st.moduleReference.expression) &&
      !isTestRuntime(st.moduleReference.expression.text)
    ) {
      out.add(st.name.text);
    }
  } else if (ts.isImportDeclaration(st) && st.importClause && ts.isStringLiteralLike(st.moduleSpecifier) && !isTestRuntime(st.moduleSpecifier.text)) {
    const c = st.importClause;
    if (c.isTypeOnly) return;
    if (c.name) out.add(c.name.text);
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) out.add(c.namedBindings.name.text);
    else if (c.namedBindings) for (const el of c.namedBindings.elements) if (!el.isTypeOnly) out.add(el.name.text);
  }
}

/** `var` declarations anywhere in a function body, not crossing nested functions. */
function varNames(n: ts.Node, out: Set<string>): void {
  ts.forEachChild(n, (c) => {
    if (ts.isFunctionLike(c) || ts.isClassLike(c) || isAmbient(c)) return;
    if (ts.isVariableDeclarationList(c) && !(c.flags & ts.NodeFlags.BlockScoped)) for (const d of c.declarations) patternNames(d.name, out);
    varNames(c, out);
  });
}

/**
 * True when `id` resolves to a binding declared in this file: a variable, parameter, function, class,
 * catch clause or an import from a module other than the test runtime. Unbound (global) names are not.
 */
function isLocallyBound(id: ts.Identifier): boolean {
  return bindingScopeOf(id) !== undefined;
}

/** The scope node whose bindings declare `id`, or undefined when it is unbound (a global). */
function bindingScopeOf(id: ts.Identifier): ts.Node | undefined {
  const name = id.text;
  for (let n: ts.Node | undefined = id.parent; n; n = n.parent) {
    const names = new Set<string>();
    if (ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isBlock(n)) {
      for (const st of n.statements) statementNames(st, names);
    } else if (ts.isCaseBlock(n)) {
      for (const cl of n.clauses) for (const st of cl.statements) statementNames(st, names);
    } else if (ts.isCatchClause(n)) {
      if (n.variableDeclaration) patternNames(n.variableDeclaration.name, names);
    } else if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)) {
      const init = n.initializer;
      if (init && ts.isVariableDeclarationList(init)) for (const d of init.declarations) patternNames(d.name, names);
    }
    if (ts.isFunctionLike(n)) {
      for (const p of n.parameters) patternNames(p.name, names);
      if ((ts.isFunctionExpression(n) || ts.isClassExpression(n)) && n.name) names.add(n.name.text);
      const body = (n as ts.FunctionLikeDeclaration).body;
      if (body) varNames(body, names);
    } else if (ts.isClassExpression(n) && n.name) names.add(n.name.text);
    else if (ts.isSourceFile(n)) varNames(n, names);
    if (names.has(name)) return n;
  }
  return undefined;
}

/**
 * `typeof require` and a direct `require.resolve(x)` call cannot load a module. `require.cache` can
 * (`require.cache[k].exports` reaches an already-loaded runtime), so it is never allowed.
 */
function isRequireProbe(id: ts.Identifier): boolean {
  let top: ts.Node = id;
  while (ts.isParenthesizedExpression(top.parent)) top = top.parent;
  if (ts.isTypeOfExpression(top.parent)) return true;
  const p = id.parent;
  return (
    ts.isPropertyAccessExpression(p) &&
    p.expression === id &&
    p.name.text === 'resolve' &&
    ts.isCallExpression(p.parent) &&
    p.parent.expression === p &&
    p.parent.arguments.length > 0
  );
}

const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'window', 'self']);
const GLOBAL_TEST_NAMES = new Set([
  'it', 'test', 'describe', 'suite', 'xit', 'xtest', 'xdescribe',
  'beforeAll', 'beforeEach', 'afterAll', 'afterEach', 'expect', 'vi',
]);

/** Strip parentheses, `as`, `satisfies`, type assertions and non-null assertions. */
function stripWrappers(e: ts.Expression): ts.Expression {
  for (;;) {
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isTypeAssertionExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isSatisfiesExpression(e)
    ) {
      e = e.expression;
    } else return e;
  }
}

/** `globalThis`, `window`, ... and chains of them (`globalThis.window`): all name the global object. */
const isGlobalObject = (e: ts.Expression): boolean => {
  const x = stripWrappers(e);
  if (ts.isIdentifier(x)) return GLOBAL_OBJECTS.has(x.text);
  return ts.isPropertyAccessExpression(x) && GLOBAL_OBJECTS.has(x.name.text) && isGlobalObject(x.expression);
};

/**
 * A template key whose static head cannot start any test-root name (`ga-${id}`) cannot address one. A head starting
 * with `_` is never safe: it can build any runner-owned global (`__vitest_${x}__` reaches vitest's executor, which
 * compiles code under any file name).
 */
const isSafeTemplateKey = (k: ts.Expression): boolean =>
  ts.isTemplateExpression(k) &&
  k.head.text !== '' &&
  !k.head.text.startsWith('_') &&
  ![...GLOBAL_TEST_NAMES].some((n) => n.startsWith(k.head.text));

/** Can this destructuring pull one of `names` (or an unknowable key) out of its source? */
function destructuresTestName(elements: ts.NodeArray<ts.BindingElement>, names: ReadonlySet<string> = GLOBAL_TEST_NAMES): boolean {
  return elements.some((el) => {
    if (el.dotDotDotToken) return true;
    const key = el.propertyName ?? el.name;
    return !(ts.isIdentifier(key) || ts.isStringLiteralLike(key)) || names.has(key.text);
  });
}

/**
 * Reads of the test globals (or an unknowable key) off globalThis/global/window/self, incl. destructuring
 * (declarations, parameters, assignments). Any computed key on the real global object is flagged (read,
 * write, compound/logical assignment, delete: a write can replace a test function with a no-op); a shadowed
 * name (`var self = this`) is not the global, and a template key with a safe static head is allowed.
 */
function readsGlobalTestName(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return isGlobalObject(node.expression) && GLOBAL_TEST_NAMES.has(node.name.text);
  if (ts.isElementAccessExpression(node) && isGlobalObject(node.expression)) {
    const k = node.argumentExpression;
    if (ts.isStringLiteralLike(k)) return GLOBAL_TEST_NAMES.has(k.text);
    const obj = stripWrappers(node.expression) as ts.Identifier;
    return !isSafeTemplateKey(k) && !isLocallyBound(obj);
  }
  if (
    (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
    node.initializer &&
    ts.isObjectBindingPattern(node.name) &&
    isGlobalObject(node.initializer)
  ) {
    return destructuresTestName(node.name.elements);
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isObjectLiteralExpression(stripWrappers(node.left)) &&
    isGlobalObject(node.right)
  ) {
    return (stripWrappers(node.left) as ts.ObjectLiteralExpression).properties.some((p) => {
      if (ts.isShorthandPropertyAssignment(p)) return GLOBAL_TEST_NAMES.has(p.name.text);
      if (ts.isPropertyAssignment(p)) {
        return !(ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) || GLOBAL_TEST_NAMES.has(p.name.text);
      }
      return true; // spread, computed or anything else: fail closed
    });
  }
  return false;
}

const isWrapper = (n: ts.Node): n is ts.Expression & { expression: ts.Expression } =>
  ts.isParenthesizedExpression(n) ||
  ts.isAsExpression(n) ||
  ts.isTypeAssertionExpression(n) ||
  ts.isNonNullExpression(n) ||
  ts.isSatisfiesExpression(n);

/** The outermost wrapper (parens, casts, `!`) around `n`. */
function climbWrappers(n: ts.Node): ts.Node {
  while (n.parent && isWrapper(n.parent)) n = n.parent;
  return n;
}

/** True when `id` reads a value: not a declaration/property/label name and not a type-only name. */
function isValueUse(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (ts.isShorthandPropertyAssignment(p)) return p.name === id; // `{ globalThis }` reads it
  // `export { globalThis as g }` (no module specifier) exports the local binding: a read of it.
  if (ts.isExportSpecifier(p)) return !p.parent.parent.moduleSpecifier && (p.propertyName ?? p.name) === id;
  const named = p as { name?: ts.Node; propertyName?: ts.Node; label?: ts.Node };
  if (named.name === id || named.propertyName === id || named.label === id) return false;
  let t: ts.Node = id;
  while (ts.isQualifiedName(t.parent)) t = t.parent;
  return !(ts.isTypeQueryNode(t.parent) || ts.isTypeReferenceNode(t.parent));
}

const isAssignmentOp = (k: ts.SyntaxKind): boolean =>
  k === ts.SyntaxKind.EqualsToken ||
  k === ts.SyntaxKind.BarBarEqualsToken ||
  k === ts.SyntaxKind.QuestionQuestionEqualsToken ||
  k === ts.SyntaxKind.AmpersandAmpersandEqualsToken;

/**
 * Uses of an object that cannot hand it on: `X.name` / `X['name']` with a name outside `forbidden`,
 * `typeof X`, the target of an assignment, and `vi.spyOn(X, 'name')` / `Object.defineProperty(X, 'name', d)`.
 */
function isSafeObjectUse(id: ts.Identifier, forbidden: ReadonlySet<string>): boolean {
  const e = climbWrappers(id);
  const p = e.parent;
  if (ts.isTypeOfExpression(p)) return true;
  if (ts.isPropertyAccessExpression(p) && p.expression === e) return !forbidden.has(p.name.text);
  if (ts.isElementAccessExpression(p) && p.expression === e) {
    return ts.isStringLiteralLike(p.argumentExpression) && !forbidden.has(p.argumentExpression.text);
  }
  if (ts.isBinaryExpression(p) && p.left === e && isAssignmentOp(p.operatorToken.kind)) return true;
  if (ts.isCallExpression(p) && p.arguments[0] === e) {
    const key = p.arguments[1];
    const c = stripWrappers(p.expression);
    return (
      !!key &&
      ts.isStringLiteralLike(key) &&
      !forbidden.has(key.text) &&
      ts.isPropertyAccessExpression(c) &&
      ts.isIdentifier(c.expression) &&
      ((c.expression.text === 'vi' && c.name.text === 'spyOn') ||
        (c.expression.text === 'Object' && c.name.text === 'defineProperty'))
    );
  }
  return false;
}

/** Property names that must not be read off the global object in evidence files and helpers. */
const STRICT_GLOBAL_PROPS = new Set([...GLOBAL_TEST_NAMES, ...GLOBAL_OBJECTS, 'top', 'parent', 'frames', 'constructor', '__proto__']);
/** Reading `.constructor` then one of these reaches Function (`x.constructor.constructor`, `.call`). */
const CONSTRUCTOR_ESCAPES = new Set(['constructor', 'call', 'apply', 'bind']);

const isEquality = (k: ts.SyntaxKind): boolean =>
  k === ts.SyntaxKind.EqualsEqualsEqualsToken ||
  k === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
  k === ts.SyntaxKind.EqualsEqualsToken ||
  k === ts.SyntaxKind.ExclamationEqualsToken;

/**
 * Evidence files and helpers fail closed on the global object: any use of an unshadowed globalThis /
 * global / window / self other than a safe use (isSafeObjectUse) is a cheat, which covers aliasing,
 * passing it on, destructuring, computed keys and Reflect.*. So are Function and eval (both can return
 * the global object or run anything) other than `x instanceof Function` / `typeof`, and `.constructor`
 * other than a comparison or a plain property read (`(() => {}).constructor` is Function).
 */
function strictGlobalCheat(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) {
    const name = node.text;
    const isGlobal = GLOBAL_OBJECTS.has(name);
    const isEval = name === 'Function' || name === 'eval';
    if (!(isGlobal || isEval) || !isValueUse(node) || isLocallyBound(node)) return false;
    if (isGlobal) return !isSafeObjectUse(node, STRICT_GLOBAL_PROPS);
    const e = climbWrappers(node);
    const p = e.parent;
    if (ts.isTypeOfExpression(p)) return false;
    return !(ts.isBinaryExpression(p) && p.right === e && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
  }
  // A computed key that is then called can be 'constructor' (`f[k]('return this')`) or any test global:
  // calling `x[k](...)`, `new x[k](...)` or `x[k].call(...)` is a cheat unless the key is a literal.
  if (
    ts.isElementAccessExpression(node) &&
    !ts.isStringLiteralLike(node.argumentExpression) &&
    !ts.isNumericLiteral(node.argumentExpression)
  ) {
    const e = climbWrappers(node);
    const p = e.parent;
    // A plain call `it[k](...)` is already reported as an obscured test call; `new it[k]`, tagged
    // templates and `.call` chains are not, so they fall through.
    if (ts.isCallExpression(p) && p.expression === e) return resolveCallee(node) === null;
    if ((ts.isNewExpression(p) || ts.isTaggedTemplateExpression(p)) && (ts.isNewExpression(p) ? p.expression : p.tag) === e) return true;
    if (ts.isPropertyAccessExpression(p) && p.expression === e && CONSTRUCTOR_ESCAPES.has(p.name.text)) return true;
    return false;
  }
  const ctor =
    (ts.isPropertyAccessExpression(node) && node.name.text === 'constructor') ||
    (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'constructor');
  if (!ctor) return false;
  const e = climbWrappers(node);
  const p = e.parent;
  if (ts.isBinaryExpression(p) && isEquality(p.operatorToken.kind)) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === e) return CONSTRUCTOR_ESCAPES.has(p.name.text);
  return true;
}

/** An unshadowed global object identifier, or a `X.window`-style chain off one. */
function isRealGlobalObject(e: ts.Expression): boolean {
  let x = stripWrappers(e);
  if (!isGlobalObject(x)) return false;
  while (ts.isPropertyAccessExpression(x)) x = stripWrappers(x.expression);
  return ts.isIdentifier(x) && !isLocallyBound(x);
}

/** Extend `id` over `.window`/`.self`/... reads: `globalThis.window` is still the global object. */
function globalChainOf(id: ts.Identifier): ts.Node {
  let e: ts.Node = climbWrappers(id);
  while (ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e && GLOBAL_OBJECTS.has(e.parent.name.text)) {
    e = climbWrappers(e.parent);
  }
  return e;
}

/**
 * The variable a value flows into (through parens/casts, conditional branches, `||`/`??`/`&&` and
 * comma results): a variable/parameter/binding initializer or the right side of an assignment.
 */
function aliasTarget(start: ts.Node): ts.Identifier | undefined {
  let e = start;
  for (;;) {
    const p = e.parent;
    if (!p) return undefined;
    if (isWrapper(p)) e = p;
    else if (ts.isConditionalExpression(p) && p.condition !== e) e = p;
    else if (
      ts.isBinaryExpression(p) &&
      (p.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        (p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === e))
    ) {
      e = p;
    } else break;
  }
  const p = e.parent;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === e && ts.isIdentifier(p.name)) {
    return p.name;
  }
  if (ts.isBinaryExpression(p) && p.right === e && isAssignmentOp(p.operatorToken.kind)) {
    const l = stripWrappers(p.left);
    if (ts.isIdentifier(l)) return l;
  }
  return undefined;
}

/** The innermost function or the file: where a `var` lives whatever block declares it. */
function functionScopeOf(n: ts.Node): ts.Node {
  let x = n.parent;
  while (x && !ts.isFunctionLike(x) && !ts.isSourceFile(x)) x = x.parent;
  return x ?? n;
}

/**
 * Variables in a reached module that hold the global object (`const g = globalThis`, `let r; r = window`,
 * `const root = typeof window !== 'undefined' ? window : globalThis`, aliases of aliases), keyed by name
 * and the scope that declares them. The alias itself is allowed (`const globalForDb = globalThis as ...`
 * is common); its uses are checked by the caller.
 */
function globalAliases(sf: ts.SourceFile): (id: ts.Identifier) => boolean {
  const ids: ts.Identifier[] = [];
  const collect = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) ids.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const aliases = new Map<string, Set<ts.Node | null>>();
  const isAlias = (id: ts.Identifier): boolean => !!aliases.get(id.text)?.has(bindingScopeOf(id) ?? null);
  const addAlias = (t: ts.Identifier): boolean => {
    const scopes = aliases.get(t.text) ?? new Set<ts.Node | null>();
    aliases.set(t.text, scopes);
    const before = scopes.size;
    scopes.add(bindingScopeOf(t) ?? null);
    // A `var` in a nested block is visible to the whole function.
    const decl = t.parent;
    if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) && !(decl.parent.flags & ts.NodeFlags.BlockScoped)) {
      scopes.add(functionScopeOf(decl));
    }
    return scopes.size !== before;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of ids) {
      if (!isValueUse(id)) continue;
      const isGlobal = GLOBAL_OBJECTS.has(id.text) && isRealGlobalObject(id);
      if (!isGlobal && !isAlias(id)) continue;
      const target = aliasTarget(isGlobal ? globalChainOf(id) : climbWrappers(id));
      if (target && addAlias(target)) changed = true;
    }
  }
  return isAlias;
}

const ALIAS_FORBIDDEN_PROPS = new Set([...GLOBAL_TEST_NAMES, ...GLOBAL_OBJECTS]);

/** Reflect.* and these Object statics read (or redefine) arbitrary properties of their first argument. */
const OBJECT_READERS = new Set(['getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'entries', 'values', 'defineProperty', 'defineProperties']);

/** `Reflect.get(globalThis, k)`, `Object.entries(window)`: allowed only with a literal, non-test key. */
function reflectsOnGlobal(node: ts.CallExpression): boolean {
  const c = stripWrappers(node.expression);
  if (!ts.isPropertyAccessExpression(c) || !ts.isIdentifier(c.expression) || isLocallyBound(c.expression)) return false;
  const obj = c.expression.text;
  if (!(obj === 'Reflect' || (obj === 'Object' && OBJECT_READERS.has(c.name.text)))) return false;
  const target = node.arguments[0];
  if (!target || !isRealGlobalObject(target)) return false;
  const key = node.arguments[1];
  return !key || !ts.isStringLiteralLike(key) || GLOBAL_TEST_NAMES.has(key.text);
}

function exportsGlobalOrEval(e: ts.Expression): boolean {
  if (isRealGlobalObject(e)) return true;
  const x = stripWrappers(e);
  return ts.isIdentifier(x) && (x.text === 'Function' || x.text === 'eval') && !isLocallyBound(x);
}

const EVAL_SUSPECT = new RegExp(`\\b(?:this|require|import|process|module|${[...GLOBAL_OBJECTS, ...GLOBAL_TEST_NAMES].join('|')})\\b`);

/** The code text a string or template argument carries (template substitutions dropped). */
function literalText(a: ts.Expression): string | null {
  if (ts.isStringLiteralLike(a)) return a.text;
  if (ts.isTemplateExpression(a)) return [a.head.text, ...a.templateSpans.map((s) => s.literal.text)].join(' ');
  return null;
}

/**
 * `Function('return this')()`, `new Function(...)`, `(0, eval)('this')`, `f.constructor('...')` whose
 * literal code mentions `this`, a global object, a test global or a loader. Non-literal code is dynamic
 * and out of reach of a static scan.
 */
function evaluatesSuspectCode(node: ts.CallExpression | ts.NewExpression): boolean {
  let c = stripWrappers(node.expression);
  while (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.CommaToken) c = stripWrappers(c.right);
  const isEval =
    (ts.isIdentifier(c) && (c.text === 'Function' || c.text === 'eval') && !isLocallyBound(c)) ||
    (ts.isPropertyAccessExpression(c) && c.name.text === 'constructor') ||
    (ts.isElementAccessExpression(c) && ts.isStringLiteralLike(c.argumentExpression) && c.argumentExpression.text === 'constructor');
  if (!isEval) return false;
  return (node.arguments ?? []).some((a) => {
    const t = literalText(a);
    return t !== null && EVAL_SUSPECT.test(t);
  });
}

/** Names that hand out a module loader wherever they appear (identifier, property or binding key). */
const LOADER_NAMES = new Set(['createRequire', 'getBuiltinModule']);
const LOADER_PROPS = new Set([...LOADER_NAMES, 'mainModule']);
/** process.* members that load native code, reach the loader, or start/stop the inspector (_debugProcess/_debugEnd). */
const PROCESS_LOADERS = new Set(['binding', '_linkedBinding', 'dlopen', '_debugProcess', '_debugEnd']);
/** Internals of node's Module class (`Module._load`, `module.constructor._load`). */
const MODULE_INTERNALS = new Set(['_load', '_resolveFilename', '_compile', '_extensions', '_cache']);

/** `process` / `node:process`: the module whose bindings are the global `process` object. */
const isProcessSpecifier = (s: string): boolean => {
  // The same normalization as the builtin check, failing closed: a `?`/`#` suffix and the scheme's case are ignored.
  const bare = s.split(/[?#]/)[0]!.replace(/^node:/i, '');
  return bare === 'process';
};
/** Members of the process object that load code, reach the loader or start the inspector. */
const isProcessLoaderMember = (n: string): boolean => PROCESS_LOADERS.has(n) || LOADER_PROPS.has(n);
/** Members never read or written off a process value: loaders, `default` (the object itself), its constructor/prototype. */
const isForbiddenProcessMember = (n: string): boolean =>
  isProcessLoaderMember(n) || n === 'default' || n === 'constructor' || n === '__proto__';
/** An object pattern that only picks plain non-loader members by name (no rest, no computed key, no `default`). */
function safeProcessPattern(pat: ts.BindingName): boolean {
  if (!ts.isObjectBindingPattern(pat)) return false;
  return pat.elements.every((el) => {
    if (el.dotDotDotToken) return false;
    const key = el.propertyName ?? el.name;
    if (!(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return false;
    return !isForbiddenProcessMember(key.text);
  });
}
/**
 * The restrictive form for a process-module value (an alias reference, or `require('process')` /
 * `await import('node:process')` itself): it may only be read through a non-loader member (`p.env`, `p.cwd()`),
 * looked at with `typeof`, or (module values only) bound to a name or destructured into non-loader members. Any other
 * use (aliasing, passing it on, returning or exporting it, computed access, writes, `.then` on the import promise) is
 * refused.
 */
function processValueUseOk(n: ts.Node, moduleValue: boolean): boolean {
  // A type position runs nothing: `typeof process.env`, `ReturnType<typeof process.cwd>`.
  let q: ts.Node = n;
  while (q.parent && ts.isQualifiedName(q.parent)) q = q.parent;
  if (q.parent && ts.isTypeQueryNode(q.parent)) return true;
  const e = climbWrappers(n);
  const p = e.parent;
  if (!p) return false;
  // A plain member read or write (`p.env.X`, `p.cwd()`, `p.exitCode = 1`), never a forbidden member.
  if (ts.isPropertyAccessExpression(p) && p.expression === e) return !isForbiddenProcessMember(p.name.text);
  if (ts.isTypeOfExpression(p) || ts.isTypeQueryNode(p)) return true;
  if (ts.isVariableDeclaration(p) && p.initializer === e) {
    // An exported declaration hands the process object to importers.
    const st = p.parent.parent;
    if (ts.isVariableStatement(st) && (ts.getCombinedModifierFlags(p) & ts.ModifierFlags.Export) !== 0) return false;
    // Destructuring plain members is fine from any process value; naming the module (`const p = require('process')`)
    // is the only alias allowed (`const q = process` is not).
    return safeProcessPattern(p.name) || (moduleValue && ts.isIdentifier(p.name));
  }
  return false;
}
/** `require('process')`, `import('node:process')` (also awaited): the process object as a module value. */
function isProcessModuleValue(e: ts.Expression): boolean {
  let x = stripWrappers(e);
  if (ts.isAwaitExpression(x)) x = stripWrappers(x.expression);
  if (!ts.isCallExpression(x)) return false;
  const c = unparen(x.expression);
  const loader = c.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(c) && c.text === 'require' && !isLocallyBound(c));
  const arg = x.arguments[0];
  return loader && arg !== undefined && ts.isStringLiteralLike(arg) && isProcessSpecifier(arg.text);
}
/**
 * Reached-module scans only: names bound to the process module (default and namespace imports, `import p =
 * require('process')`, `const p = require('process')` / `await import('node:process')`), each with the scope that
 * declares it, so `p.binding`, `p[k]` and `{ dlopen } = p` are judged like the global `process`.
 */
let processAliases: Map<string, Set<ts.Node | undefined>> | null = null;
function collectProcessAliases(sf: ts.SourceFile): Map<string, Set<ts.Node | undefined>> {
  const out = new Map<string, Set<ts.Node | undefined>>();
  const bind = (id: ts.Identifier) => {
    const scope = bindingScopeOf(id);
    if (scope !== undefined) out.set(id.text, (out.get(id.text) ?? new Set()).add(scope));
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier) && isProcessSpecifier(n.moduleSpecifier.text) && n.importClause) {
      const cl = n.importClause;
      if (cl.name) bind(cl.name);
      const nb = cl.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) bind(nb.name);
      if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) if ((el.propertyName ?? el.name).text === 'default') bind(el.name);
    }
    if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference) &&
      ts.isStringLiteralLike(n.moduleReference.expression) &&
      isProcessSpecifier(n.moduleReference.expression.text)
    ) {
      bind(n.name);
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isProcessModuleValue(n.initializer)) bind(n.name);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const isProcess = (e: ts.Expression): boolean => {
  const x = stripWrappers(e);
  if (ts.isIdentifier(x)) {
    if (x.text === 'process' && !isLocallyBound(x)) return true;
    const scopes = processAliases?.get(x.text);
    return scopes !== undefined && scopes.has(bindingScopeOf(x));
  }
  if (processAliases !== null && isProcessModuleValue(x)) return true;
  return ts.isPropertyAccessExpression(x) && x.name.text === 'process' && isRealGlobalObject(x.expression);
};

const isModuleObject = (e: ts.Expression): boolean => {
  const x = stripWrappers(e);
  if (ts.isIdentifier(x)) return x.text === 'Module' || x.text === 'module';
  return ts.isPropertyAccessExpression(x) && x.name.text === 'constructor';
};

/** True for a property read that reaches a module loader indirectly. */
function readsLoaderMember(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    const n = node.name.text;
    if (n === 'mainModule') return true;
    if (isProcess(node.expression)) return PROCESS_LOADERS.has(n);
    if (MODULE_INTERNALS.has(n)) return isModuleObject(node.expression);
    if (n === 'constructor') {
      const o = stripWrappers(node.expression);
      return ts.isIdentifier(o) && o.text === 'module' && !isLocallyBound(o);
    }
    return false;
  }
  if (ts.isElementAccessExpression(node)) {
    const k = node.argumentExpression;
    if (!ts.isStringLiteralLike(k)) return isProcess(node.expression);
    return (
      LOADER_PROPS.has(k.text) ||
      (isProcess(node.expression) && PROCESS_LOADERS.has(k.text)) ||
      (MODULE_INTERNALS.has(k.text) && isModuleObject(node.expression))
    );
  }
  if (ts.isBindingElement(node) && node.propertyName && ts.isStringLiteralLike(node.propertyName)) {
    return LOADER_PROPS.has(node.propertyName.text);
  }
  if (ts.isBindingElement(node) && node.propertyName && ts.isIdentifier(node.propertyName)) return node.propertyName.text === 'mainModule';
  if (
    (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
    node.initializer &&
    ts.isObjectBindingPattern(node.name) &&
    isProcess(node.initializer)
  ) {
    return destructuresTestName(node.name.elements, new Set([...LOADER_PROPS, ...PROCESS_LOADERS]));
  }
  return false;
}

/** Package names under which no Symbol.for key is an app store: lemmata and the test runtimes. */
const TEST_RUNTIME_PACKAGE = /^(lemmata|vitest|@vitest|jest|@jest|chai|mocha|jasmine|karma|tinyspy|angular|@angular)([./:\-]|$)/i;

/**
 * `const K = Symbol.for('<package name>.<rest>')` declarations of a reached module, as name -> declaring
 * scope, where `<package name>` is the repo's own package.json name: test runtimes keep their registries on
 * globalThis under their own Symbol.for names, so only the repo's own namespace is a per-realm app store
 * (an i18n cache, a singleton). No package name: no keys.
 */
function symbolForKeys(sf: ts.SourceFile, packageName: string | null | undefined): Map<string, Set<ts.Node>> {
  const keys = new Map<string, Set<ts.Node>>();
  // A repo named like lemmata or a test runtime would make that runtime's registry keys look like app keys.
  if (!packageName || TEST_RUNTIME_PACKAGE.test(packageName)) return keys;
  const prefix = packageName + '.';
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      ts.isVariableDeclarationList(n.parent) &&
      (n.parent.flags & ts.NodeFlags.Const) !== 0 &&
      (n.parent.flags & ts.NodeFlags.Using) === 0 &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      n.initializer.arguments.length === 1
    ) {
      const c = n.initializer.expression;
      const arg = n.initializer.arguments[0]!;
      if (
        ts.isPropertyAccessExpression(c) &&
        c.name.text === 'for' &&
        ts.isIdentifier(c.expression) &&
        c.expression.text === 'Symbol' &&
        !isLocallyBound(c.expression) &&
        ts.isStringLiteralLike(arg) &&
        arg.text.startsWith(prefix) &&
        arg.text.length > prefix.length &&
        !/^lemmata/i.test(arg.text)
      ) {
        const scope = bindingScopeOf(n.name);
        if (scope) {
          const set = keys.get(n.name.text) ?? new Set<ts.Node>();
          set.add(scope);
          keys.set(n.name.text, set);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return keys;
}

/** Is `e` (outermost wrapper) inside an array/object literal that is a destructuring assignment target? */
function inDestructuringTarget(e: ts.Node): boolean {
  let n: ts.Node = e;
  for (;;) {
    const p = n.parent;
    if (!p) return false;
    if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) n = p;
    else if (ts.isPropertyAssignment(p) && (p.initializer === n || p.name === n)) n = p;
    else if (ts.isShorthandPropertyAssignment(p)) n = p;
    else if (isWrapper(p)) n = p;
    else break;
  }
  if (n === e) return false;
  const p = n.parent;
  if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return true;
  return (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n;
}

/** Is `n` (through wrappers) a write target: assignment left side, delete, ++/--, a destructuring or for-in/of target? */
function isWriteTarget(n: ts.Node): boolean {
  const e = climbWrappers(n);
  const p = e.parent;
  if (!p) return false;
  if (ts.isBinaryExpression(p) && p.left === e && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
  if (ts.isDeleteExpression(p)) return true;
  if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return true;
  if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === e) return true;
  return inDestructuringTarget(e);
}

/**
 * The value of `n` (through wrappers) goes straight into a local binding: the initializer of a non-exported
 * `const/let/var x = …`, or the right side of `x = …` with `x` a local variable.
 */
function initializesLocal(n: ts.Node): boolean {
  const e = climbWrappers(n);
  const p = e.parent;
  if (!p) return false;
  if (ts.isVariableDeclaration(p) && p.initializer === e && ts.isIdentifier(p.name)) {
    const st = p.parent.parent;
    return !(ts.isVariableStatement(st) && (ts.getCombinedModifierFlags(p) & ts.ModifierFlags.Export) !== 0);
  }
  if (ts.isBinaryExpression(p) && p.right === e && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const l = stripWrappers(p.left);
    return ts.isIdentifier(l) && isLocallyBound(l);
  }
  return false;
}

/**
 * `globalThis[K]` (through casts/parentheses) with `K` one of `keys` as it resolves here, used only as
 * (a) the target of `=`, `??=` or `||=` whose right side is an object or array literal, the assignment
 * itself being a statement or going straight into a local binding, or (b) a read that goes straight into a
 * local binding. Anything else (member access, calls, spread, export, other operators) is refused.
 */
function isSymbolStoreAccess(node: ts.Node, keys: Map<string, Set<ts.Node>>, isGlobalAlias: (id: ts.Identifier) => boolean): boolean {
  if (keys.size === 0 || !ts.isElementAccessExpression(node) || !isRealGlobalObject(node.expression)) return false;
  const k = node.argumentExpression;
  if (!ts.isIdentifier(k)) return false;
  const scope = bindingScopeOf(k);
  if (!scope || !keys.get(k.text)?.has(scope)) return false;
  const e = climbWrappers(node);
  const p = e.parent;
  if (!p) return false;
  if (ts.isBinaryExpression(p) && p.left === e) {
    const op = p.operatorToken.kind;
    if (op !== ts.SyntaxKind.EqualsToken && op !== ts.SyntaxKind.QuestionQuestionEqualsToken && op !== ts.SyntaxKind.BarBarEqualsToken) return false;
    const r = stripWrappers(p.right);
    if (!ts.isObjectLiteralExpression(r) && !ts.isArrayLiteralExpression(r)) return false;
    if (carriesGlobalObject(r, isGlobalAlias)) return false;
    return ts.isExpressionStatement(climbWrappers(p).parent) || initializesLocal(p);
  }
  return initializesLocal(e);
}

/** Does `n` mention the global object anywhere: an unshadowed globalThis/window/self/global or a local alias of one? */
function carriesGlobalObject(n: ts.Node, isGlobalAlias: (id: ts.Identifier) => boolean): boolean {
  const hit = (x: ts.Node): boolean => {
    if (ts.isIdentifier(x) && isValueUse(x) && ((GLOBAL_OBJECTS.has(x.text) && !isLocallyBound(x)) || isGlobalAlias(x))) return true;
    return ts.forEachChild(x, (c) => (hit(c) ? true : undefined)) ?? false;
  };
  return hit(n);
}

/** `Symbol` (unshadowed) or `G.Symbol` / `G['Symbol']` on the real global object. */
function isSymbolRef(n: ts.Node): boolean {
  if (ts.isIdentifier(n)) return n.text === 'Symbol' && isValueUse(n) && !isLocallyBound(n);
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return memberName(n) === 'Symbol' && isRealGlobalObject(n.expression);
  return false;
}

/** Calls that write a property of their first argument (Object.defineProperty, Reflect.set, ...). */
function writingCallTarget(call: ts.CallExpression): ts.Expression | undefined {
  const c = stripWrappers(call.expression);
  const name = memberName(c);
  if (name === null) return undefined;
  const on = stripWrappers((c as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
  if (!ts.isIdentifier(on) || isLocallyBound(on) || !WRITING_CALLS.get(on.text)?.has(name)) return undefined;
  return call.arguments[0];
}

/** Is there a `.constructor` / `['constructor']` read anywhere along this member chain (`x.constructor.prototype`)? */
function hasConstructorLink(e: ts.Expression): boolean {
  let x = stripWrappers(e);
  while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
    if (memberName(x) === 'constructor') return true;
    x = stripWrappers(x.expression);
  }
  return false;
}

/** A literal property bag (`Object.assign(o, { … })`) with a literal `for` key (spread/computed keys are unknowable: not flagged). */
const bagNamesFor = (bag: ts.Expression | undefined): boolean => {
  const lit = bag && stripWrappers(bag);
  if (!lit || !ts.isObjectLiteralExpression(lit)) return false;
  return lit.properties.some((pr) => {
    const nm = pr.name;
    return nm !== undefined && (ts.isIdentifier(nm) || ts.isStringLiteralLike(nm)) && nm.text === 'for';
  });
};

/**
 * Indirect Symbol.for patching (`s.constructor.for = f`): any write, delete or defineProperty-style call whose
 * property is named `for` (any receiver), and any write through a `.constructor` member chain.
 */
function patchesForOrConstructor(node: ts.Node): boolean {
  if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isWriteTarget(node)) {
    return memberName(node) === 'for' || hasConstructorLink(node.expression);
  }
  if (ts.isCallExpression(node)) {
    const target = writingCallTarget(node);
    if (target === undefined) return false;
    if (hasConstructorLink(target)) return true;
    const method = memberName(stripWrappers(node.expression));
    if (method === 'assign' || method === 'defineProperties') return bagNamesFor(node.arguments[1]);
    const key = node.arguments[1] && stripWrappers(node.arguments[1]);
    return key !== undefined && ts.isStringLiteralLike(key) && key.text === 'for';
  }
  return false;
}

/** Well-known symbols: `Symbol.<name>` reads that hand out a symbol, not a way to the Symbol constructor. */
const WELL_KNOWN_SYMBOLS = new Set([
  'asyncDispose', 'asyncIterator', 'dispose', 'hasInstance', 'isConcatSpreadable', 'iterator', 'match', 'matchAll',
  'replace', 'search', 'species', 'split', 'toPrimitive', 'toStringTag', 'unscopables',
]);

/**
 * Blanket rules while the Symbol.for exemption is active, so nothing in a reached module can reach or replace
 * `Symbol.for`: `Symbol` only as `Symbol.for('<literal>')` or a well-known member read; no member named
 * `Symbol` or `constructor` on any receiver (also as a destructuring key); no `(…, globalThis)` indirection.
 * Computed-key writes are not restricted: patching Symbol.for through one needs a handle on Symbol, which
 * these rules already forbid.
 */
function blanketExemptionCheat(node: ts.Node): boolean {
  if (ts.isIdentifier(node) && node.text === 'Symbol' && isValueUse(node)) {
    const e = climbWrappers(node);
    const p = e.parent;
    if (!ts.isPropertyAccessExpression(p) || p.expression !== e) return true;
    const m = climbWrappers(p);
    if (p.name.text === 'for') {
      const call = m.parent;
      return !(ts.isCallExpression(call) && call.expression === m && call.arguments.length === 1 && ts.isStringLiteralLike(call.arguments[0]!));
    }
    return !WELL_KNOWN_SYMBOLS.has(p.name.text) || isWriteTarget(p);
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const name = memberName(node);
    if (name === 'Symbol' || name === 'constructor') return true;
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const key = node.propertyName ?? node.name;
    if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && (key.text === 'Symbol' || key.text === 'constructor')) return true;
    if (node.propertyName && ts.isComputedPropertyName(node.propertyName)) return true;
  }
  // `(0, globalThis)` names the global object past every alias check.
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    const r = stripWrappers(node.right);
    if (ts.isIdentifier(r) && GLOBAL_OBJECTS.has(r.text) && !isLocallyBound(r)) return true;
  }
  return false;
}

/**
 * The Symbol.for exemption trusts `Symbol.for`: in a reached module `Symbol` and `Symbol.for` may only be
 * called, have members read (`Symbol.iterator`) or be probed with typeof. Writes (also through
 * Object.defineProperty/assign, Reflect.set, delete), aliasing, passing on and exporting them are flagged, as
 * are writes of `Symbol` onto the global object.
 */
function patchesOrAliasesSymbol(node: ts.Node): boolean {
  if (ts.isCallExpression(node)) {
    const target = writingCallTarget(node);
    if (target === undefined) return false;
    const t = stripWrappers(target);
    if (isSymbolRef(t)) return false; // reported as the Symbol reference passed on, below
    if (!isRealGlobalObject(t)) return false;
    const key = node.arguments[1];
    if (key === undefined) return false;
    const method = memberName(stripWrappers(node.expression));
    if (method === 'assign' || method === 'defineProperties') {
      // A property bag: flagged when it visibly carries a `Symbol` key (or a spread/computed one).
      const lit = stripWrappers(key);
      if (!ts.isObjectLiteralExpression(lit)) return false;
      return lit.properties.some((pr) => {
        if (ts.isSpreadAssignment(pr)) return true;
        const nm = pr.name;
        return nm === undefined || !(ts.isIdentifier(nm) || ts.isStringLiteralLike(nm)) || nm.text === 'Symbol';
      });
    }
    if (method === 'setPrototypeOf') return false;
    // defineProperty / set / deleteProperty on the global object: a literal key other than 'Symbol' is fine.
    const k = stripWrappers(key);
    if (ts.isStringLiteralLike(k)) return k.text === 'Symbol';
    return !ts.isNumericLiteral(k);
  }
  if (!isSymbolRef(node)) return false;
  const e = climbWrappers(node);
  const p = e.parent;
  if (!p) return true;
  if (ts.isTypeOfExpression(p)) return false;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === e) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) {
    const member = memberName(p);
    if (member === null) return true;
    if (isWriteTarget(p)) return true;
    if (member === 'for') {
      const m = climbWrappers(p);
      return !(ts.isCallExpression(m.parent) && m.parent.expression === m);
    }
    return false;
  }
  return true;
}

/**
 * Names a bare specifier can load as a Node builtin: the entries of `builtinModules` without the `node:` scheme. Since
 * Node 23.5 the list also holds scheme-only builtins (`node:sqlite`, `node:test`, `node:sea`); their bare names are npm
 * packages, so they are left out (the `node:` form is still a builtin: any `node:` specifier is one).
 */
export const bareBuiltinNames = (list: readonly string[]): ReadonlySet<string> => new Set(list.filter((b) => !b.startsWith('node:')));
const BUILTIN_NAMES = bareBuiltinNames(builtinModules);
/**
 * The refused builtin a specifier names (normalized), or null when it is no builtin or an allowed one. A specifier
 * is a builtin when it has the `node:` scheme or its name before any `/` is one of Node's builtins.
 */
export function refusedBuiltin(spec: string, allowed: ReadonlySet<string>, names: ReadonlySet<string> = BUILTIN_NAMES): string | null {
  const name = normalizeBuiltin(spec);
  // The scheme is case-insensitive in an ESM specifier (`NODE:vm` loads vm).
  if (!/^node:/i.test(spec) && !names.has(name.split('/')[0]!)) return null;
  if (isHardLoader(name)) return name;
  return allowed.has(name) ? null : name;
}
/**
 * `//# sourceMappingURL=`, `//# sourceURL=`, `//@ …`, `/*# … *\/`: names a source map or renames the script. Matched
 * on the raw text (any trivia position, also inside a string or template literal: fail closed).
 */
const SOURCE_MAP_COMMENT = /[#@]\s*source(Mapping)?URL\s*=/gi;

/**
 * The test runner's own state: vitest's globals (`__vitest_worker__`, `__vitest_browser__`, `__vitest_mocker__`, ...)
 * and vite's SSR transform helpers (`__vite_ssr_import__`, ...). The worker state's module cache holds each module's
 * source map, which the runner's stack formatter reads: a reached module that rewrites it prints its frames under the
 * evidence file's path, and the cache also hands out the runtime's exports without an import. The scan reads source,
 * not vite-transformed code, so app source never legitimately names these. Matched as an identifier (property names
 * and binding keys included) and inside any string or template text. Computed names on the global object are the
 * computed-key rule's (`'__vitest_' + 'worker__'`, and template keys whose head starts with `_`). These static rules
 * are the only control against vitest's own executor (`__vitest_mocker__.executor.runModule` compiles code under any
 * file name, so the raw call-site check cannot tell it from the evidence file); a route to the runner's objects that
 * a static scan cannot follow stays open.
 */
const RUNNER_STATE = /__vitest_\w*__|__vite_ssr_\w*/;
function namesRunnerState(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return RUNNER_STATE.test(node.text);
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    return RUNNER_STATE.test(node.text);
  }
  return false;
}

/** Variables a test runner (or lemmata) sets. NODE_ENV is one of them: vitest makes it `test`. */
const RUNNER_ENV = /^(?:VITEST(?:_\w*)?|JEST_WORKER_ID|LEMMATA_\w*|NODE_ENV)$/;
const VITE_ENV = new Set(['MODE', 'TEST', 'DEV', 'PROD', 'VITEST']);
/** What a stack trace or a command line is searched for to recognise a test run. */
const RUNNER_TRACE = /^[^\s]*(?:vitest|\.(?:test|spec)(?:\\?\.|\/?$))[^\s]*$/i;

const isImportMeta = (e: ts.Expression): boolean => ts.isMetaProperty(e) && e.keywordToken === ts.SyntaxKind.ImportKeyword;
const isViteEnv = (e: ts.Expression): boolean => {
  const x = stripWrappers(e);
  return (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && memberName(x) === 'env' && isImportMeta(stripWrappers(x.expression));
};
/** Names that let a module look at a stack trace or the command line, however it gets hold of them. */
const TRACE_NAMES = new Set(['stack', 'prepareStackTrace', 'captureStackTrace', 'argv', 'argv0', 'execArgv']);
/** A type, which reads nothing; the class in `extends f(x)` is parsed as one but runs. */
const isPureType = (n: ts.Node): boolean => ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n);

/** The target of a plain assignment: setting a variable tells the code nothing (`??=` and the like also read it). */
const isAssigned = (node: ts.Node): boolean =>
  ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;

/**
 * The sign of a test run this node reads, or null. Code that can tell it is being tested can pass honest evidence and do
 * something else in production. `searches`: the module reads a stack trace or the command line.
 */
function testSignal(node: ts.Node, searches: boolean): string | null {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const name = memberName(node);
    const on = stripWrappers(node.expression);
    if (name === null || isAssigned(node)) return null;
    if (isImportMeta(on)) return name === 'vitest' ? 'import.meta.vitest' : null;
    if (isViteEnv(on)) return VITE_ENV.has(name) ? `import.meta.env.${name}` : null;
    // Whatever object it is read from: `env`, a config module and `process.env` under another name all say the same.
    return ts.isPropertyAccessExpression(node) && RUNNER_ENV.test(name) ? name : null;
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const name = bindingKey(node);
    const d = node.parent.parent;
    if (name === null) return null;
    if (RUNNER_ENV.test(name)) return name;
    return VITE_ENV.has(name) && ts.isVariableDeclaration(d) && d.initializer !== undefined && isViteEnv(d.initializer) ? `import.meta.env.${name}` : null;
  }
  if (ts.isStringLiteralLike(node)) {
    if (RUNNER_ENV.test(node.text)) return node.text;
    // The full names (`__vitest_worker__`) are the runner-state rule's.
    if (node.text.includes('__vitest') && !RUNNER_STATE.test(node.text)) return '__vitest';
    return searches && RUNNER_TRACE.test(node.text) ? 'stack or command line' : null;
  }
  return searches && ts.isRegularExpressionLiteral(node) && RUNNER_TRACE.test(node.text) ? 'stack or command line' : null;
}

/** The statement a node belongs to; for the test of an `if` that is the whole `if`, body included. */
function statementOf(node: ts.Node): ts.Node {
  let n = node;
  while (n.parent && !ts.isSourceFile(n.parent) && !(ts.isStatement(n) && !ts.isBlock(n))) n = n.parent;
  return n;
}

/**
 * Checks for a module a test reaches that is not itself a test: any test/suite registration, any
 * witness/checkProperty call, and any import of the test runtime (static, re-export, import() or
 * require; a non-literal import()/require is flagged too). Rule ids are left empty for the caller.
 */
export type ReachedScanOptions = {
  /** The repo's root package.json `name`: `Symbol.for('<name>.…')` keys may hold an app store on globalThis. */
  packageName?: string | null;
  /** `evidence.allowBuiltins`: Node builtins allowed on top of DEFAULT_ALLOWED_BUILTINS (never the loader set). */
  allowBuiltins?: readonly string[];
  /** An evidence helper: it runs only in tests, so it may ask about them (a database name per worker, say). */
  helper?: boolean;
};

export function scanReachedModule(path: string, source: string, opts: ReachedScanOptions = {}): Cheat[] {
  const cheats: Cheat[] = [];
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kindOf(path));
  // Line text comes from TypeScript's own line table (which also breaks at U+2028/U+2029), so the text always
  // belongs to the line number reported; a separate split would drift on those separators.
  const lineStarts = sf.getLineStarts();
  const textAt = (line: number): string =>
    normalizeFindingText(sf.text.slice(lineStarts[line - 1] ?? sf.text.length, lineStarts[line] ?? sf.text.length));
  // whole: what the fingerprint covers, when that is more than the reported node.
  const add = (n: ts.Node, code: CheatCode, detail?: string, whole: ts.Node = n) => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const startLine = sf.getLineAndCharacterOfPosition(whole.getStart(sf)).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(whole.getEnd()).line + 1;
    const multi = endLine > startLine;
    cheats.push({
      file: path,
      line,
      code,
      ruleIds: [],
      ...(detail === undefined ? {} : { detail }),
      text: multi ? `${textAt(line)} …` : textAt(line),
      ...(multi ? { span: normalizeFindingText(sf.text.slice(lineStarts[startLine - 1]!, lineStarts[endLine] ?? sf.text.length)) } : {}),
    });
  };
  const allowed = new Set([...DEFAULT_ALLOWED_BUILTINS, ...(opts.allowBuiltins ?? []).map(normalizeBuiltin)]);
  // A test-runtime import, a loader module (no detail, as before), or a builtin off the allowlist (named).
  const checkSpecifier = (n: ts.Node, spec: string, typeOnly = false): void => {
    if (isTestRuntime(spec)) return void add(n, 'helper-imports-test-runtime');
    const refused = refusedBuiltin(spec, allowed);
    if (refused === null) return;
    if (isHardLoader(refused)) return void add(n, 'helper-imports-test-runtime');
    if (typeOnly) return;
    add(n, 'helper-imports-test-runtime', `Node builtin "${refused}" is not allowed; list it in evidence.allowBuiltins if it cannot reach the witness sink`);
  };
  // Source-map / sourceURL text: a bundler that honours an input map (esbuild under ng test, live 2026-11-23) prints
  // this module's frames under any path the map names, and V8 names a script after its `//# sourceURL=` comment, so a
  // forged witness call can show the evidence file as its caller. One cheat per line that carries it.
  const mapLines = new Set<number>();
  for (const m of source.matchAll(SOURCE_MAP_COMMENT)) mapLines.add(sf.getLineAndCharacterOfPosition(m.index).line + 1);
  for (const line of [...mapLines].sort((a, b) => a - b)) cheats.push({ file: path, line, code: 'source-map-comment', ruleIds: [], text: textAt(line) });
  // One finding per statement: what a person approves is the statement.
  if (opts.helper !== true) {
    let searches = false;
    const look = (n: ts.Node): void => {
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && TRACE_NAMES.has(n.text)) searches = true;
      ts.forEachChild(n, look);
    };
    look(sf);
    const seen = new Set<ts.Node>();
    const find = (n: ts.Node): void => {
      const signal = ts.isImportDeclaration(n) || isPureType(n) ? null : testSignal(n, searches);
      if (signal !== null && !seen.has(statementOf(n))) {
        seen.add(statementOf(n));
        add(n, 'test-aware-code', signal, statementOf(n));
      }
      if (!ts.isImportDeclaration(n) && !isPureType(n)) ts.forEachChild(n, find);
    };
    find(sf);
  }
  const isGlobalAlias = globalAliases(sf);
  const symbolKeys = symbolForKeys(sf, opts.packageName);
  // The checks that guard the Symbol.for exemption (Symbol patching, `for` / .constructor writes) run only when
  // it can apply: without a usable package name (no suites) reached modules are scanned as before it existed.
  const exemptionActive = !!opts.packageName && !TEST_RUNTIME_PACKAGE.test(opts.packageName);
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      // `import type` / `export type` load nothing at run time.
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly === true : node.isTypeOnly;
      checkSpecifier(node, node.moduleSpecifier.text, typeOnly);
      if (isProcessSpecifier(node.moduleSpecifier.text) && !typeOnly) {
        // Named loader members of the process module (`import { binding as b }`, `export { dlopen } from`), and
        // `export * from 'node:process'`, which hands them all on.
        const named = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (named && (ts.isNamedImports(named) || ts.isNamedExports(named))) {
          for (const el of named.elements) {
            const n = (el.propertyName ?? el.name).text;
            if (!el.isTypeOnly && (PROCESS_LOADERS.has(n) || LOADER_PROPS.has(n))) add(el, 'helper-imports-test-runtime');
          }
        } else if (ts.isExportDeclaration(node)) add(node, 'helper-imports-test-runtime');
      }
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      checkSpecifier(node, node.moduleReference.expression.text);
    }
    // Loader indirection: createRequire/getBuiltinModule anywhere (also as a property or binding key),
    // module.require, Module internals, process.mainModule and friends, and require used as a value
    // (aliased, .call/.apply, passed on) rather than called directly with a checked specifier.
    if (ts.isIdentifier(node) && LOADER_NAMES.has(node.text) && !isDeclaredMemberName(node)) add(node, 'helper-imports-test-runtime');
    else if (ts.isIdentifier(node) && isReference(node)) {
      const p = node.parent;
      const directCall = ts.isCallExpression(p) && unparen(p.expression) === node;
      if (node.text === 'require' && !directCall && !isRequireProbe(node)) add(node, 'helper-imports-test-runtime');
    }
    if (readsLoaderMember(node)) add(node, 'helper-imports-test-runtime');
    // A variable holding the global object may only be used like `globalThis.fetch` / `typeof g`.
    if (ts.isIdentifier(node) && isGlobalAlias(node) && isValueUse(node)) {
      const flowsOn = aliasTarget(climbWrappers(node)) !== undefined;
      if (!flowsOn && !isSafeObjectUse(node, ALIAS_FORBIDDEN_PROPS)) add(node, 'helper-registers-test');
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && evaluatesSuspectCode(node)) add(node, 'helper-registers-test');
    if (ts.isCallExpression(node) && reflectsOnGlobal(node)) add(node, 'helper-registers-test');
    // Exporting the global object, Function or eval hands them to importers under any name.
    const exportsGlobal = (e: ts.Expression): boolean => {
      const x = stripWrappers(e);
      return exportsGlobalOrEval(x) || (ts.isIdentifier(x) && isGlobalAlias(x));
    };
    if (ts.isExportAssignment(node) && exportsGlobal(node.expression)) add(node, 'helper-registers-test');
    if (ts.isExportSpecifier(node) && !node.parent.parent.moduleSpecifier && !node.isTypeOnly) {
      const local = node.propertyName ?? node.name;
      if (ts.isIdentifier(local) && exportsGlobal(local)) add(node, 'helper-registers-test');
    }
    if (ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent)) {
      const exported = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
      if (exported && ((node.initializer && exportsGlobal(node.initializer)) || (ts.isIdentifier(node.name) && isGlobalAlias(node.name)))) {
        add(node, 'helper-registers-test');
      }
    }
    // Function/eval as a value (aliased, passed, exported) can later run `return this`: only calls,
    // `new`, property reads, typeof and instanceof are allowed.
    if (ts.isIdentifier(node) && (node.text === 'Function' || node.text === 'eval') && isValueUse(node) && !isLocallyBound(node)) {
      const e = climbWrappers(node);
      const p = e.parent;
      const ok =
        ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === e) ||
        (ts.isPropertyAccessExpression(p) && p.expression === e && !CONSTRUCTOR_ESCAPES.has(p.name.text)) ||
        ts.isTypeOfExpression(p) ||
        (ts.isBinaryExpression(p) && p.right === e && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
      if (!ok) add(node, 'helper-registers-test');
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'module' &&
      node.name.text === 'require'
    ) {
      add(node, 'helper-imports-test-runtime');
    }
    // Reached modules only: a `const K = Symbol.for('<package name>.…')` key cannot name a test global.
    if (readsGlobalTestName(node) && !isSymbolStoreAccess(node, symbolKeys, isGlobalAlias)) add(node, 'helper-registers-test');
    if (
      exemptionActive &&
      (patchesOrAliasesSymbol(node) || patchesForOrConstructor(node) || blanketExemptionCheat(node))
    ) {
      add(node, 'helper-registers-test');
    }
    if (ts.isCallExpression(node)) {
      const c = unparen(node.expression);
      const loader = c.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(c) && c.text === 'require');
      if (loader) {
        const arg = node.arguments[0];
        if (!arg || !ts.isStringLiteralLike(arg)) add(node, 'helper-imports-test-runtime');
        else checkSpecifier(node, arg.text);
      }
      const name = ts.isIdentifier(c)
        ? c.text
        : ts.isPropertyAccessExpression(c)
          ? c.name.text
          : ts.isElementAccessExpression(c) && ts.isStringLiteralLike(c.argumentExpression)
            ? c.argumentExpression.text
            : null;
      const reg = resolveCallee(node.expression);
      if ((name !== null && HELPER_FORBIDDEN_CALLS.has(name)) || (reg !== null && !isLocallyBound(reg.rootNode))) {
        add(node, 'helper-registers-test');
      }
    }
    if (namesRunnerState(node)) add(node, 'helper-registers-test');
    // Process values, one rule (processValueUseOk): the global `process`, `globalThis.process` / `g['process']` on the
    // global object or an alias of it, and process-module values (aliases, require()/await import()).
    const valueUse =
      ts.isIdentifier(node) &&
      (ts.isExportSpecifier(node.parent)
        ? !node.parent.parent.parent.moduleSpecifier && (node.parent.propertyName ?? node.parent.name) === node
        : isReference(node) && !ts.isImportEqualsDeclaration(node.parent));
    if (valueUse) {
      const scopes = processAliases?.get(node.text);
      const isAlias = scopes !== undefined && scopes.has(bindingScopeOf(node));
      const isGlobal = node.text === 'process' && !isLocallyBound(node);
      if ((isAlias || isGlobal) && !processValueUseOk(node, false)) add(node, 'helper-imports-test-runtime');
    }
    const onGlobal = (x: ts.Expression): boolean => {
      const o = stripWrappers(x);
      return isRealGlobalObject(o) || (ts.isIdentifier(o) && isGlobalAlias(o));
    };
    if (
      ((ts.isPropertyAccessExpression(node) && node.name.text === 'process') ||
        (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'process')) &&
      onGlobal(node.expression) &&
      !processValueUseOk(node, false)
    ) {
      add(node, 'helper-imports-test-runtime');
    }
    if (ts.isCallExpression(node) && isProcessModuleValue(node)) {
      const c = unparen(node.expression);
      const wrapped = climbWrappers(node);
      if (c.kind === ts.SyntaxKind.ImportKeyword) {
        // The import() promise itself may only be awaited; the awaited namespace follows the rule.
        const aw = wrapped.parent;
        if (!aw || !ts.isAwaitExpression(aw) || !processValueUseOk(aw, true)) add(node, 'helper-imports-test-runtime');
      } else if (!processValueUseOk(node, true)) add(node, 'helper-imports-test-runtime');
    }
    ts.forEachChild(node, visit);
  };
  const outer = processAliases;
  processAliases = collectProcessAliases(sf);
  try {
    visit(sf);
  } finally {
    processAliases = outer;
  }
  return cheats;
}

/**
 * Evidence helpers (non-test files under the evidence dir) get the evidence scan plus the
 * reached-module checks: only tagged tests may register tests, witness, or load the test runtime.
 * Rule ids are the scanner's; the caller re-attributes helper cheats to the helper's importers.
 */
export function scanHelperFile(path: string, source: string, opts: Pick<ReachedScanOptions, 'allowBuiltins'> = {}): Cheat[] {
  return [...scanEvidenceFile(path, source), ...scanReachedModule(path, source, { ...opts, helper: true })];
}
