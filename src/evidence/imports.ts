import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const posix = (p: string): string => p.split(path.sep).join('/');

export function loadOptions(root: string, tsconfig: string | null = null): ts.CompilerOptions {
  const cfg = path.join(root, tsconfig ?? 'tsconfig.json');
  if (!existsSync(cfg)) return {};
  const read = ts.readConfigFile(cfg, ts.sys.readFile);
  if (read.error) return {};
  // Relative include/paths/baseUrl resolve against the config's own directory.
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(cfg), undefined, cfg).options;
}

/** Transitive relative imports of the test files, repo-relative posix, minus evidence/tests/decls. */
export async function relatedSources(
  root: string,
  testFiles: string[],
  evidenceDir: string,
  tsconfig: string | null = null,
): Promise<string[]> {
  const options = loadOptions(root, tsconfig);
  const evidenceAbs = path.resolve(root, evidenceDir);
  const seen = new Set<string>();
  const out = new Set<string>();
  const queue = testFiles.map((f) => path.resolve(root, f));
  while (queue.length > 0) {
    const file = queue.pop()!;
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key)) continue;
    seen.add(key);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const imp of ts.preProcessFile(text, true, true).importedFiles) {
      const resolved = ts.resolveModuleName(imp.fileName, file, options, ts.sys).resolvedModule;
      if (!resolved) continue;
      const target = path.resolve(resolved.resolvedFileName);
      const rel = posix(path.relative(root, target));
      if (rel.startsWith('../') || path.isAbsolute(rel)) continue;
      if (rel.split('/').includes('node_modules') || /\.d\.[cm]?ts$/.test(rel)) continue;
      // Traverse every in-repo file (helpers, tests) so sources behind them are found; only omit them from the output.
      queue.push(target);
      if (/\.test\.[cm]?[jt]sx?$/.test(rel)) continue;
      const underEvidence = path.relative(evidenceAbs, target);
      if (!underEvidence.startsWith('..') && !path.isAbsolute(underEvidence)) continue;
      out.add(rel);
    }
  }
  return [...out].sort();
}

const LOOSE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

/** The repo-local real path of an installed package file, or null when it really lives outside the repo or in node_modules. */
function linkedIntoRepo(file: string, root: string): string | null {
  let real: string;
  try {
    real = realpathSync.native(file);
  } catch {
    return null;
  }
  const rel = path.relative(root, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (rel.split(path.sep).includes('node_modules')) return null;
  return real;
}

/** TypeScript resolution, then (for relative specifiers it cannot resolve, e.g. .js without allowJs) a file lookup. */
export function resolveImport(spec: string, from: string, options: ts.CompilerOptions, root: string, cache?: ts.ModuleResolutionCache): string | null {
  const resolved = ts.resolveModuleName(spec, from, options, ts.sys, cache).resolvedModule;
  // A package is out of scope, unless it is a link (workspace package, `link:`) back into the repo:
  // that is repo code and is scanned like any other. lemmata itself is linked from outside the repo.
  if (resolved?.isExternalLibraryImport) return linkedIntoRepo(resolved.resolvedFileName, root);
  if (resolved) return path.resolve(resolved.resolvedFileName);
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null;
  const base = path.resolve(path.dirname(from), spec);
  const ext = path.extname(base);
  const stems = ext ? [base, base.slice(0, -ext.length)] : [base];
  const candidates = [
    base,
    ...stems.flatMap((b) => LOOSE_EXTS.map((e) => b + e)),
    ...LOOSE_EXTS.map((e) => path.join(base, 'index' + e)),
  ];
  for (const c of candidates) {
    try {
      if (statSync(c).isFile()) return c;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Inert asset/data files: importing one cannot run code. Everything else that is not TypeScript
 * (.js, .vue, .wasm, unknown extensions) stays opaque, so unknown kinds fail closed.
 */
const ASSET_EXT = new Set([
  '.json', '.css', '.scss', '.sass', '.less', '.styl',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp4', '.webm', '.mp3', '.wav', '.ogg',
  '.txt', '.md', '.html',
]);
const isAsset = (file: string): boolean => ASSET_EXT.has(path.extname(file).toLowerCase());

const TS_SOURCE = /\.(?:tsx?|mts|cts)$/;
export const DECL = /\.d\.[cm]?ts$/;

/**
 * The JS file a runtime loads instead of a resolved .d.ts, if one sits next to it. For a TS source the
 * runtime may also pick a same-name .js/.mjs/.cjs over it (e.g. Vite tries .js before .ts).
 */
function jsSibling(file: string): string | null {
  const isDecl = DECL.test(file);
  const stem = file.replace(isDecl ? DECL : TS_SOURCE, '');
  for (const ext of isDecl ? ['.js', '.mjs', '.cjs', '.jsx'] : ['.js', '.mjs', '.cjs']) {
    try {
      if (statSync(stem + ext).isFile()) return stem + ext;
    } catch {
      // not there
    }
  }
  return null;
}

const MODULE_EXTS = ['.mjs', '.js', '.cjs', '.jsx', '.mts', '.ts', '.cts', '.tsx'];

/** Other existing files that share a TS source's stem and could be loaded in its place. */
export function sameStemSiblings(file: string): string[] {
  const stem = file.replace(TS_SOURCE, '');
  const out: string[] = [];
  for (const ext of MODULE_EXTS) {
    const cand = stem + ext;
    if (cand === file) continue;
    try {
      if (statSync(cand).isFile()) out.push(cand);
    } catch {
      // not there
    }
  }
  return out;
}

/** True when the file only imports, re-exports or declares types (so it holds no code of its own). */
export function isReExportOnly(text: string): boolean {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, false);
  return sf.statements.every(
    (s) =>
      ts.isImportDeclaration(s) ||
      ts.isExportDeclaration(s) ||
      ts.isInterfaceDeclaration(s) ||
      ts.isTypeAliasDeclaration(s) ||
      ts.isImportEqualsDeclaration(s),
  );
}

const TEST_DIRS = new Set(['test', 'tests', '__tests__', '__mocks__', 'fixtures', 'test-support']);
export const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** Repo-relative posix path of test code (a test/spec file, or anything under a test, mock or fixture dir). */
export function isTestCode(rel: string): boolean {
  const parts = rel.split('/');
  return TEST_FILE.test(rel) || parts.slice(0, -1).some((p) => TEST_DIRS.has(p.toLowerCase()));
}

/** Every value a module may provide: the names used cannot be read, so nothing behind a barrel is skipped. */
const EVERY = 'every' as const;
type Names = ReadonlySet<string> | typeof EVERY;
type Edge = { spec: string; names: Names };

const parseTs = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
const allTypeOnly = (els: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): boolean =>
  els.length > 0 && els.every((e) => e.isTypeOnly);
const valueNames = (els: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): Set<string> =>
  new Set(els.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text));

/**
 * The modules a walked file (test, helper, test code) loads and the names it takes from each (an empty set: loaded,
 * no value taken, so only its side effects count). Type-only imports and re-exports load nothing and are left out;
 * inline-type-only ones (`import { type T }`) too, unless `keepInline` (verbatimModuleSyntax / preserveValueImports
 * keep them as `import {} from`). Anything whose names cannot be read (namespace or side-effect import, `export *`,
 * dynamic import, require, `import x = require`) asks for every name.
 */
function walkedEdges(sf: ts.SourceFile, keepInline: boolean): Edge[] {
  const out: Edge[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (!clause) {
        out.push({ spec, names: EVERY });
        continue;
      }
      if (clause.isTypeOnly) continue;
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        out.push({ spec, names: EVERY });
        continue;
      }
      if (!clause.name && nb && allTypeOnly(nb.elements) && !keepInline) continue;
      const names = nb ? valueNames(nb.elements) : new Set<string>();
      if (clause.name) names.add('default');
      out.push({ spec, names });
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      if (st.isTypeOnly) continue;
      const ec = st.exportClause;
      if (!ec || ts.isNamespaceExport(ec)) out.push({ spec, names: EVERY });
      else if (!allTypeOnly(ec.elements) || keepInline) out.push({ spec, names: valueNames(ec.elements) });
    }
  }
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteralLike(n.arguments[0]!)) {
      const callee = n.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        out.push({ spec: (n.arguments[0] as ts.StringLiteralLike).text, names: EVERY });
      }
    }
    if (
      ts.isImportEqualsDeclaration(n) &&
      !n.isTypeOnly &&
      ts.isExternalModuleReference(n.moduleReference) &&
      ts.isStringLiteralLike(n.moduleReference.expression)
    ) {
      out.push({ spec: n.moduleReference.expression.text, names: EVERY });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * For a re-export-only barrel asked for `names`: every module it loads (ESM evaluates them all, whatever is imported),
 * each with the names forwarded to it — an empty set when none is, so that module counts only for its side effects.
 */
function barrelEdges(sf: ts.SourceFile, names: Names, keepInline: boolean): Edge[] {
  const wanted = (n: string): boolean => names === EVERY || names.has(n);
  const asked = new Map<string, Set<string> | typeof EVERY>();
  const ask = (spec: string, more: Names): void => {
    const cur = asked.get(spec);
    if (cur === EVERY) return;
    if (more === EVERY) asked.set(spec, EVERY);
    else asked.set(spec, new Set([...(cur ?? []), ...more]));
  };
  const loads = (spec: string, els?: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): void => {
    if (!els || !allTypeOnly(els) || keepInline) ask(spec, new Set());
  };
  // Local name -> where it was imported from, for `import { x } from './x'; export { x };`.
  const imported = new Map<string, Edge>();
  for (const st of sf.statements) {
    if (ts.isImportEqualsDeclaration(st)) {
      if (st.isTypeOnly || !ts.isExternalModuleReference(st.moduleReference)) continue;
      if (!ts.isStringLiteralLike(st.moduleReference.expression)) continue;
      const spec = st.moduleReference.expression.text;
      const exported = (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      imported.set(st.name.text, { spec, names: EVERY });
      ask(spec, exported && wanted(st.name.text) ? EVERY : new Set());
      continue;
    }
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const clause = st.importClause;
    // A side-effect import runs the module whatever is asked of the barrel.
    if (!clause) ask(spec, EVERY);
    if (!clause || clause.isTypeOnly) continue;
    const nb = clause.namedBindings;
    loads(spec, clause.name || (nb && ts.isNamespaceImport(nb)) ? undefined : nb?.elements);
    if (clause.name) imported.set(clause.name.text, { spec, names: new Set(['default']) });
    if (nb && ts.isNamespaceImport(nb)) imported.set(nb.name.text, { spec, names: EVERY });
    else if (nb) {
      for (const e of nb.elements) {
        if (!e.isTypeOnly) imported.set(e.name.text, { spec, names: new Set([(e.propertyName ?? e.name).text]) });
      }
    }
  }
  for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || st.isTypeOnly) continue;
    const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
    const ec = st.exportClause;
    if (!ec) {
      if (spec) ask(spec, names);
    } else if (ts.isNamespaceExport(ec)) {
      if (spec) ask(spec, wanted(ec.name.text) ? EVERY : new Set());
    } else {
      if (spec) loads(spec, ec.elements);
      for (const e of ec.elements) {
        if (e.isTypeOnly || !wanted(e.name.text)) continue;
        const local = (e.propertyName ?? e.name).text;
        const from = spec ? { spec, names: new Set([local]) } : imported.get(local);
        if (from) ask(from.spec, from.names);
      }
    }
  }
  return [...asked].map(([spec, n]) => ({ spec, names: n }));
}

/** An expression whose evaluation runs no code: literals, functions, and object/array literals of those. */
function inertExpr(e: ts.Expression): boolean {
  if (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isNonNullExpression(e)
  ) {
    return inertExpr(e.expression);
  }
  switch (e.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.BigIntLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.RegularExpressionLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
    case ts.SyntaxKind.Identifier:
    case ts.SyntaxKind.ArrowFunction:
    case ts.SyntaxKind.FunctionExpression:
      return true;
  }
  if (ts.isPrefixUnaryExpression(e)) return inertExpr(e.operand);
  if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => !ts.isSpreadElement(x) && inertExpr(x));
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((p) => {
      if (p.name && ts.isComputedPropertyName(p.name)) return false;
      if (ts.isPropertyAssignment(p)) return inertExpr(p.initializer);
      return ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isAccessor(p);
    });
  }
  if (ts.isClassExpression(e)) return inertClass(e);
  return false;
}

/** A class whose definition runs no code: no decorators, static blocks, computed names or non-inert static values. */
function inertClass(c: ts.ClassLikeDeclaration): boolean {
  if (ts.canHaveDecorators(c) && (ts.getDecorators(c) ?? []).length > 0) return false;
  for (const h of c.heritageClauses ?? []) if (!h.types.every((t) => ts.isIdentifier(t.expression))) return false;
  return c.members.every((m) => {
    if (ts.isClassStaticBlockDeclaration(m)) return false;
    if (m.name && ts.isComputedPropertyName(m.name)) return false;
    if (ts.canHaveDecorators(m) && (ts.getDecorators(m) ?? []).length > 0) return false;
    if (ts.isPropertyDeclaration(m) && m.initializer) {
      const isStatic = (ts.getModifiers(m) ?? []).some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
      return !isStatic || inertExpr(m.initializer);
    }
    return true;
  });
}

/**
 * True when loading the module runs none of its own code: its top level only declares (imports, exports, types,
 * functions, classes without load-time code, enums and consts of literals). Decided by the user (2026-11-29) over a
 * looser "hands none of its functions out" rule: this one does not rely on Stryker's ignoreStatic.
 */
function runsNoCode(sf: ts.SourceFile): boolean {
  return sf.statements.every((st) => {
    const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
    if (mods.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return true;
    if (
      ts.isImportDeclaration(st) ||
      ts.isImportEqualsDeclaration(st) ||
      ts.isExportDeclaration(st) ||
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isFunctionDeclaration(st) ||
      ts.isEmptyStatement(st)
    ) {
      return true;
    }
    if (ts.isClassDeclaration(st)) return inertClass(st);
    if (ts.isEnumDeclaration(st)) return st.members.every((m) => !m.initializer || inertExpr(m.initializer));
    if (ts.isExportAssignment(st)) return inertExpr(st.expression);
    if (ts.isVariableStatement(st)) {
      return st.declarationList.declarations.every((d) => ts.isIdentifier(d.name) && (!d.initializer || inertExpr(d.initializer)));
    }
    return false;
  });
}

/** The value names a module exports itself, or null when they cannot all be read (then it counts as exporting any). */
function ownValueExports(sf: ts.SourceFile): Set<string> | null {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) return null;
      if (!st.isTypeOnly) for (const e of st.exportClause.elements) if (!e.isTypeOnly) out.add(e.name.text);
      continue;
    }
    if (ts.isExportAssignment(st)) {
      if (st.isExportEquals) return null;
      out.add('default');
      continue;
    }
    const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
    if (!mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) continue;
    if (mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) out.add('default');
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) return null;
        out.add(d.name.text);
      }
    } else {
      const name = (st as ts.DeclarationStatement).name;
      if (!name || !ts.isIdentifier(name)) return null;
      out.add(name.text);
    }
  }
  return out;
}

/**
 * For each test file, the repo sources it calls directly: imports are followed through files inside the evidence dir
 * and through re-export-only barrels; any other repo source is a target. Test code outside the evidence dir
 * (`isTestCode`: emulators, fixtures, mocks, shared spec files, test-support) is never a target, since mutating it would
 * credit rules for breaking their own harness, but it is walked through like a helper: the repo sources it imports stay
 * targets, so logic reached through a file in a test or fixtures dir is still mutated.
 *
 * Type-only imports load no code and add nothing. Through a barrel only the names actually imported are followed, so
 * importing one function from a package index does not make every module behind its `export *` a target; when the
 * names cannot be read (namespace, side-effect or dynamic import, require) every module behind it is, as before.
 * Keys and values are repo-relative posix.
 */
export function directTargets(
  root: string,
  testFiles: string[],
  evidenceDir: string,
  tsconfig: string | null = null,
): Map<string, Set<string>> {
  const options = loadOptions(root, tsconfig);
  const fold = (f: string): string => (process.platform === 'win32' ? f.toLowerCase() : f);
  const evidenceAbs = path.resolve(root, evidenceDir);
  // These keep `import { type T } from` as `import {} from`: the module is still loaded.
  const keepInline = options.verbatimModuleSyntax === true || options.preserveValueImports === true;
  const parsed = new Map<string, ts.SourceFile | null>();
  const parse = (file: string): ts.SourceFile | null => {
    if (!parsed.has(fold(file))) {
      let sf: ts.SourceFile | null = null;
      try {
        sf = parseTs(file, readFileSync(file, 'utf8'));
      } catch {
        // unreadable: skipped, as before
      }
      parsed.set(fold(file), sf);
    }
    return parsed.get(fold(file))!;
  };
  const out = new Map<string, Set<string>>();
  for (const test of testFiles) {
    const targets = new Set<string>();
    const walked = new Set<string>();
    // Barrel -> the names already followed through it (EVERY once nothing more can be asked).
    const asked = new Map<string, Set<string> | typeof EVERY>();
    type Item = { file: string; barrel: false } | { file: string; barrel: true; names: Names };
    const queue: Item[] = [{ file: path.resolve(root, test), barrel: false }];
    while (queue.length > 0) {
      const item = queue.pop()!;
      const key = fold(item.file);
      let edges: Edge[];
      if (!item.barrel) {
        if (walked.has(key)) continue;
        walked.add(key);
        const sf = parse(item.file);
        if (!sf) continue;
        edges = walkedEdges(sf, keepInline);
      } else {
        const before = asked.get(key);
        if (before === EVERY) continue;
        let names: Names;
        if (item.names === EVERY) {
          names = EVERY;
          asked.set(key, EVERY);
        } else {
          // The first visit always counts, even for no names: loading the barrel runs what it loads.
          const fresh = new Set([...item.names].filter((n) => !before?.has(n)));
          if (before !== undefined && fresh.size === 0) continue;
          asked.set(key, new Set([...(before ?? []), ...fresh]));
          names = fresh;
        }
        edges = barrelEdges(parse(item.file)!, names, keepInline);
      }
      for (const { spec, names } of edges) {
        const target = resolveImport(spec, item.file, options, root);
        if (!target) continue;
        const rel = posix(path.relative(root, target));
        if (rel.startsWith('../') || path.isAbsolute(rel)) continue;
        if (rel.split('/').includes('node_modules') || DECL.test(rel) || !TS_SOURCE.test(rel)) continue;
        const underEvidence = path.relative(evidenceAbs, target);
        const inEvidence = !underEvidence.startsWith('..') && !path.isAbsolute(underEvidence);
        // Test code outside the evidence dir is walked through like a helper, never a target itself.
        if (inEvidence || isTestCode(rel)) {
          queue.push({ file: target, barrel: false });
          continue;
        }
        const sf = parse(target);
        if (!sf) continue;
        if (isReExportOnly(sf.text)) {
          queue.push({ file: target, barrel: true, names });
          continue;
        }
        // Loaded by a barrel for names it does not export, and loading it runs none of its code: nothing of it is used.
        if (item.barrel && names !== EVERY) {
          const own = ownValueExports(sf);
          if (own && ![...names].some((n) => own.has(n)) && runsNoCode(sf)) continue;
        }
        targets.add(rel);
      }
    }
    out.set(posix(test), targets);
  }
  return out;
}

export type Reachable = {
  /** test -> repo-local TS sources it reaches (scannable), transitively. */
  reached: Map<string, Set<string>>;
  /**
   * test -> modules it reaches that cannot be scanned: outside the repo root (not in node_modules),
   * the JS sibling of a resolved .d.ts or TS source, or a non-TS source (JSON data excepted).
   */
  unscannable: Map<string, Set<string>>;
  /** test -> repo-local JSON files it reaches (data, not scanned), transitively. */
  data: Map<string, Set<string>>;
};

/**
 * For each test file, every repo-local file it reaches through imports, transitively (in or out of the
 * evidence dir; never node_modules). Keys and values are repo-relative posix.
 * witnessPinned (default true): the suite's runner pins `lemmata/witness` to the judge's own module at run time
 * (vitest suites), so that specifier is not followed. An angular suite has no such pin: there it is walked like any import.
 */
export function reachableImports(
  root: string,
  testFiles: string[],
  tsconfig: string | null = null,
  opts: { witnessPinned?: boolean } = {},
): Reachable {
  const witnessPinned = opts.witnessPinned ?? true;
  const options = loadOptions(root, tsconfig);
  const fold = (f: string): string => (process.platform === 'win32' ? f.toLowerCase() : f);
  type Edges = { scan: string[]; opaque: string[]; data: string[] };
  const direct = new Map<string, Edges>();
  const importsOf = (file: string): Edges => {
    const cached = direct.get(fold(file));
    if (cached) return cached;
    const edges: Edges = { scan: [], opaque: [], data: [] };
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      // unreadable: no imports
    }
    for (const imp of ts.preProcessFile(text, true, true).importedFiles) {
      // Only the exact specifier is pinned to the judge's module at run time; subpaths and case variants still resolve in the repo.
      if (witnessPinned && imp.fileName === 'lemmata/witness') continue;
      let target = resolveImport(imp.fileName, file, options, root);
      if (!target) continue;
      if (posix(target).split('/').includes('node_modules')) continue;
      if (DECL.test(target)) {
        // Types only, unless a runtime loads the JS next to it.
        const js = jsSibling(target);
        if (!js) continue;
        target = js;
      } else if (TS_SOURCE.test(target)) {
        // What runs may be any same-stem module, not the TS source that would be scanned (Vite tries
        // .mjs, .js, .mts, .ts, .jsx, .tsx in that order). Scan the TS ones and flag the JS ones.
        for (const s of sameStemSiblings(target)) {
          if (TS_SOURCE.test(s) && !DECL.test(s)) edges.scan.push(s);
          else edges.opaque.push(s);
        }
      }
      const rel = posix(path.relative(root, target));
      const outside = rel.startsWith('../') || path.isAbsolute(rel);
      if (target.endsWith('.json') && !outside) {
        edges.data.push(target);
        continue;
      }
      if (!target.endsWith('.json') && isAsset(target)) continue;
      if (outside || !TS_SOURCE.test(target)) edges.opaque.push(target);
      else edges.scan.push(target);
    }
    direct.set(fold(file), edges);
    return edges;
  };
  const relOf = (t: string): string => posix(path.relative(root, t));
  const reachedAll = new Map<string, Set<string>>();
  const opaqueAll = new Map<string, Set<string>>();
  const dataAll = new Map<string, Set<string>>();
  for (const test of testFiles) {
    const data = new Set<string>();
    const reached = new Set<string>();
    const opaque = new Set<string>();
    const seen = new Set<string>();
    const queue = [path.resolve(root, test)];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(fold(file))) continue;
      seen.add(fold(file));
      const { scan, opaque: o, data: d } = importsOf(file);
      for (const t of d) data.add(relOf(t));
      for (const t of o) opaque.add(relOf(t));
      for (const t of scan) {
        reached.add(relOf(t));
        queue.push(t);
      }
    }
    reachedAll.set(posix(test), reached);
    opaqueAll.set(posix(test), opaque);
    dataAll.set(posix(test), data);
  }
  return { reached: reachedAll, unscannable: opaqueAll, data: dataAll };
}
