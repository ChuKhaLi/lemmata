import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { globSync } from 'tinyglobby';
import ts from 'typescript';
import { DECL, loadOptions, resolveImport, sameStemSiblings, TEST_FILE } from '../evidence/imports.js';

export type Problem = { file: string; line: number; why: string };

const posix = (p: string): string => p.split(path.sep).join('/');
const real = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** What a file's top level says a name is. */
export type Top =
  | { k: 'function'; node: ts.FunctionDeclaration }
  | { k: 'const'; node: ts.VariableDeclaration }
  | { k: 'class'; node: ts.ClassDeclaration }
  | { k: 'import'; spec: string; name: string }
  | { k: 'other'; what: string };
export type Found = { file: string; name: string; top: Exclude<Top, { k: 'import' }> };

type File = {
  rel: string;
  sf: ts.SourceFile;
  names: Map<string, Top>;
  /** Exported name -> local name, or a name of another module. */
  exports: Map<string, { local: string } | { spec: string; name: string }>;
  stars: string[];
};

const has = (n: ts.Node, kind: ts.SyntaxKind): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === kind);

const boundNames = (n: ts.BindingName): string[] => (ts.isIdentifier(n) ? [n.text] : n.elements.flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : [])));

function hoisted(n: ts.Node): string[] {
  if (ts.isFunctionLike(n) || ts.isClassLike(n) || ts.isModuleDeclaration(n)) return [];
  const own = ts.isVariableDeclarationList(n) && (n.flags & ts.NodeFlags.BlockScoped) === 0 ? n.declarations.flatMap((d) => boundNames(d.name)) : [];
  ts.forEachChild(n, (c) => void own.push(...hoisted(c)));
  return own;
}

function index(rel: string, sf: ts.SourceFile): File {
  const f: File = { rel, sf, names: new Map(), exports: new Map(), stars: [] };
  const put = (name: string, top: Top, s: ts.Statement): void => {
    // An overload has no body; the implementation follows it.
    const old = f.names.get(name);
    if (!(old && top.k === 'function' && !top.node.body)) f.names.set(name, top);
    if (has(s, ts.SyntaxKind.ExportKeyword)) f.exports.set(has(s, ts.SyntaxKind.DefaultKeyword) ? 'default' : name, { local: name });
  };
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s)) put(s.name?.text ?? 'default', { k: 'function', node: s }, s);
    else if (ts.isClassDeclaration(s)) put(s.name?.text ?? 'default', { k: 'class', node: s }, s);
    else if (ts.isEnumDeclaration(s)) put(s.name.text, { k: 'other', what: 'an enum' }, s);
    else if (ts.isVariableStatement(s)) {
      const constant = (s.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
      for (const d of s.declarationList.declarations) {
        for (const n of boundNames(d.name)) {
          const plain = constant && ts.isIdentifier(d.name) && d.initializer !== undefined;
          put(n, plain ? { k: 'const', node: d } : { k: 'other', what: constant ? 'a constant taken out of another value' : 'a top-level let or var, which can change' }, s);
        }
      }
    } else if (ts.isImportDeclaration(s) && s.importClause && !s.importClause.isTypeOnly && ts.isStringLiteral(s.moduleSpecifier)) {
      const spec = s.moduleSpecifier.text;
      const { name, namedBindings: b } = s.importClause;
      if (name) f.names.set(name.text, { k: 'import', spec, name: 'default' });
      if (b && ts.isNamespaceImport(b)) f.names.set(b.name.text, { k: 'import', spec, name: '*' });
      if (b && ts.isNamedImports(b)) for (const e of b.elements) if (!e.isTypeOnly) f.names.set(e.name.text, { k: 'import', spec, name: (e.propertyName ?? e.name).text });
    } else if (ts.isExportDeclaration(s) && !s.isTypeOnly) {
      const spec = s.moduleSpecifier && ts.isStringLiteral(s.moduleSpecifier) ? s.moduleSpecifier.text : null;
      if (!s.exportClause) {
        if (spec !== null) f.stars.push(spec);
      } else if (ts.isNamedExports(s.exportClause)) {
        for (const e of s.exportClause.elements) {
          const from = (e.propertyName ?? e.name).text;
          f.exports.set(e.name.text, spec === null ? { local: from } : { spec, name: from });
        }
      } else if (spec !== null) f.exports.set(s.exportClause.name.text, { spec, name: '*' });
    } else if (ts.isExportAssignment(s) && ts.isIdentifier(s.expression)) f.exports.set('default', { local: s.expression.text });
    else if (ts.isModuleDeclaration(s) && ts.isIdentifier(s.name)) put(s.name.text, { k: 'other', what: 'a namespace' }, s);
    else if (ts.isImportEqualsDeclaration(s)) put(s.name.text, { k: 'other', what: 'an `import =`' }, s);
    // A `var` in a nested statement belongs to the whole file, and hides a global of that name.
    if (!ts.isVariableStatement(s)) for (const n of hoisted(s)) f.names.set(n, { k: 'other', what: 'a top-level let or var, which can change' });
  }
  return f;
}

/** The repo's modules as a proof reads them. One per reading: files are parsed once and never watched. */
export class Modules {
  readonly read = new Set<string>();
  /** Imports on the way to something found, by importer and specifier. */
  readonly followed = new Map<string, { from: string; spec: string; to: string }>();
  private readonly root: string;
  private readonly options: ts.CompilerOptions;
  private readonly files = new Map<string, File>();
  private readonly generated: Set<string>;
  private readonly lookups: ts.ModuleResolutionCache;
  private readonly resolved = new Map<string, { file: string } | { why: string }>();

  /** given: texts that stand in for files, by repo-relative path (the link itself, which may only be a draft). */
  constructor(root: string, tsconfig: string | null, buildOutputs: string[], private readonly given: ReadonlyMap<string, string>) {
    this.root = real(root);
    this.options = loadOptions(this.root, tsconfig);
    this.lookups = ts.createModuleResolutionCache(this.root, (f) => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()), this.options);
    this.generated = new Set(buildOutputs.length > 0 ? globSync(buildOutputs, { cwd: this.root, dot: true, onlyFiles: true }).map((f) => fold(posix(f))) : []);
  }

  file(rel: string): File {
    let f = this.files.get(rel);
    if (!f) {
      const whole = this.given.get(rel) ?? readFileSync(path.join(this.root, rel), 'utf8');
      const text = COMPONENT.test(rel) ? scriptsOf(whole) : whole;
      const kind = /\.[cm]?js$/.test(rel) ? ts.ScriptKind.JS : rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      f = index(rel, ts.createSourceFile(rel, text.replace(/^\uFEFF/, ''), ts.ScriptTarget.ES2022, true, kind));
      this.files.set(rel, f);
    }
    return f;
  }

  /** The repo file an import means. */
  resolve(from: string, spec: string): { file: string } | { why: string } {
    const key = `${from}\n${spec}`;
    let to = this.resolved.get(key);
    if (!to) this.resolved.set(key, (to = this.lookUp(from, spec)));
    return to;
  }

  private lookUp(from: string, spec: string): { file: string } | { why: string } {
    const found = resolveImport(spec, path.join(this.root, from), this.options, this.root, this.lookups);
    if (found === null) return { why: spec.startsWith('.') ? `imports ${spec}, which is not found` : `uses ${spec}, a package; a proof reads only the repo's own source` };
    const rel = posix(path.relative(this.root, real(found)));
    if (rel.startsWith('../') || path.isAbsolute(rel)) return { why: `imports ${spec}, which is outside the repo` };
    if (rel.split('/').includes('node_modules')) return { why: `uses ${spec}, a package; a proof reads only the repo's own source` };
    if (this.generated.has(fold(rel))) return { why: `imports ${rel}, a generated file (verify.buildOutputs)` };
    if (DECL.test(rel) || !/\.[cm]?tsx?$/.test(rel)) return { why: `imports ${rel}, which is not TypeScript source` };
    const beside = sameStemSiblings(path.join(this.root, rel))[0];
    if (beside !== undefined) return { why: `imports ${rel}, but ${posix(path.relative(this.root, beside))} stands beside it and may be what runs` };
    return { file: rel };
  }

  /** Where a top-level name of a file is really declared, through imports and re-exports. */
  find(file: string, name: string): Found | { why: string } | null {
    const top = this.file(file).names.get(name);
    if (!top) return null;
    this.read.add(file);
    if (top.k !== 'import') return { file, name, top };
    if (top.name === '*') return { why: `uses \`import * as ${name}\`; import what it needs by name` };
    return this.follow(file, top.spec, (to) => this.exported(to, top.name, new Set()));
  }

  private follow(from: string, spec: string, then: (file: string) => Found | { why: string }): Found | { why: string } {
    const to = this.resolve(from, spec);
    if ('why' in to) return to;
    const found = then(to.file);
    if (!('why' in found)) this.followed.set(`${from}\n${spec}`, { from, spec, to: to.file });
    return found;
  }

  private exported(file: string, name: string, seen: Set<string>): Found | { why: string } {
    const none = { why: `imports ${name} from ${file}, which has no export ${name}` };
    if (seen.has(`${file}#${name}`)) return none;
    seen.add(`${file}#${name}`);
    const f = this.file(file);
    const e = f.exports.get(name);
    if (e && 'local' in e) return this.find(file, e.local) ?? none;
    const next = (spec: string, as: string): Found | { why: string } => {
      const found = this.follow(file, spec, (to) => this.exported(to, as, seen));
      if (!('why' in found)) this.read.add(file);
      return found;
    };
    if (e?.name === '*') return { why: `imports ${name} from ${file}, which stands for a whole module; import what it needs by name` };
    if (e) return next(e.spec, e.name);
    if (name === 'default') return none;
    for (const s of f.stars) {
      const found = next(s, name);
      if (!('why' in found)) return found;
    }
    return none;
  }

  /** The first place that changes the constant or class through its name, or null. */
  changed(file: string, name: string): Problem | null {
    return this.unseen(() => this.search(file, name));
  }

  /** Where its own file gives a function another value; no other file can, and fields set on it do not matter. */
  reassigned(file: string, name: string): Problem | null {
    const { sf } = this.file(file);
    const hit = firstChange(sf, (n) => ts.isIdentifier(n) && n.text === name && !hidden(n), true);
    return hit && this.change(file, sf, hit, file, name);
  }

  private change(rel: string, sf: ts.SourceFile, at: ts.Node, file: string, name: string): Problem {
    return { file: rel, line: sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1, why: `changes ${name} of ${file}, so its value is not fixed` };
  }

  /** The module a local name stands for as a whole (`import * as x`, or an `export * as x` taken from a barrel). */
  private space(file: string, name: string, seen = new Set<string>()): string | null {
    const top = this.file(file).names.get(name);
    if (top?.k !== 'import') return null;
    const to = this.resolve(file, top.spec);
    if ('why' in to) return null;
    return top.name === '*' ? to.file : this.spaceIn(to.file, top.name, seen);
  }

  private spaceIn(file: string, name: string, seen = new Set<string>()): string | null {
    if (seen.has(`${file}#${name}`)) return null;
    seen.add(`${file}#${name}`);
    const f = this.file(file);
    const e = f.exports.get(name);
    if (e && 'local' in e) return this.space(file, e.local, seen);
    for (const { spec, as } of e ? [{ spec: e.spec, as: e.name }] : f.stars.map((s) => ({ spec: s, as: name }))) {
      const to = this.resolve(file, spec);
      if ('why' in to) continue;
      const found = as === '*' ? to.file : this.spaceIn(to.file, as, seen);
      if (found !== null) return found;
    }
    return null;
  }

  private search(file: string, name: string): Problem | null {
    const id = `${file}#${name}`;
    // A module can export the constant again under a new name, which its importers then use.
    const spellings = new Set([name]);
    const all = this.sources();
    // Importers of a default export need not say the constant's name anywhere.
    let anyName = false;
    const says = (text: string): boolean => anyName || [...spellings].some((s) => text.includes(s));
    const holdsIt = (module: string): boolean => [...this.file(module).exports.keys(), ...spellings].some((k) => this.means(this.exported(module, k, new Set()), id));
    // Nor does code that takes a whole module and picks from it by a computed key, or writes the name with an escape. Of a
    // file that only takes whole modules, those that lead nowhere near the constant are not even parsed.
    const near = new Map<string, boolean>();
    const leadsHere = (module: string): boolean => {
      let yes = near.get(module);
      if (yes === undefined) {
        near.set(module, false);
        yes = holdsIt(module) || [...this.file(module).exports.keys()].some((k) => {
          const whole = this.spaceIn(module, k);
          return whole !== null && holdsIt(whole);
        });
        near.set(module, yes);
      }
      return yes;
    };
    const mayReach = (rel: string, text: string): boolean =>
      says(text) || text.includes('\\u') || wholeImports(COMPONENT.test(rel) ? scriptsOf(text) : text).some((spec) => {
        const to = this.resolve(rel, spec);
        return 'file' in to && leadsHere(to.file);
      });
    for (let before = 0; before < spellings.size; ) {
      before = spellings.size;
      for (const { rel, text } of all) {
        if (!mayReach(rel, text)) continue;
        for (const as of this.file(rel).exports.keys()) {
          if (spellings.has(as)) continue;
          const whole = this.spaceIn(rel, as);
          if (whole === null ? !this.means(this.exported(rel, as, new Set()), id) : !holdsIt(whole)) continue;
          spellings.add(as);
          // What led nowhere near may do so under the new name.
          near.clear();
          if (as === 'default') anyName = true;
        }
      }
    }
    for (const { rel, text } of all) {
      if (!mayReach(rel, text)) continue;
      const f = this.file(rel);
      const locals = new Set<string>();
      const spaces = new Map<string, string>();
      for (const [local, top] of f.names) {
        const whole = this.space(rel, local);
        if (whole !== null) spaces.set(local, whole);
        else if ((rel === file && local === name) || (top.k === 'import' && this.means(this.quiet(rel, local), id))) locals.add(local);
      }
      // Most run-time loading only starts another part of the app: it counts where the constant is named as well.
      const late = (says(text) ? loadedLate(f.sf) : []).find(({ spec }) => {
        const to = this.resolve(rel, spec);
        if ('why' in to) return false;
        return holdsIt(to.file) || [...this.file(to.file).exports.keys()].some((k) => {
          const whole = this.spaceIn(to.file, k);
          return whole !== null && holdsIt(whole);
        });
      });
      if (late) return { ...this.change(rel, f.sf, late.at, file, name), why: `changes ${name} of ${file} for all that can be told: it loads that file at run time` };
      if (locals.size === 0 && spaces.size === 0) continue;
      /** The module an expression stands for: `x`, or `x.y` where that is a whole module again. */
      const spaceOf = (n: ts.Expression): string | null => {
        while (typeOnly(n)) n = n.expression;
        if (ts.isIdentifier(n)) return hidden(n) ? null : (spaces.get(n.text) ?? null);
        const part = access(n);
        const from = part && part.name !== null ? spaceOf(part.on) : null;
        return from === null ? null : this.spaceIn(from, part!.name!);
      };
      const wanted = (n: ts.Node): boolean => {
        if (ts.isIdentifier(n)) return locals.has(n.text) && !hidden(n);
        const part = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) ? access(n) : null;
        const from = part && spaceOf(part.on);
        if (!part || from === null) return false;
        // A key picked at run time may be this constant's, if the module has it.
        const keys = part.name === null ? [...this.file(from).exports.keys(), ...spellings] : [part.name];
        return keys.some((k) => this.means(this.exported(from, k, new Set()), id));
      };
      const hit = firstChange(f.sf, wanted);
      if (hit) return this.change(rel, f.sf, hit, file, name);
      const line = COMPONENT.test(rel) ? changedInMarkup(text, wanted) : null;
      if (line !== null) return { ...this.change(rel, f.sf, f.sf, file, name), line };
    }
    return null;
  }

  private means(found: Found | { why: string } | null, id: string): boolean {
    return found !== null && !('why' in found) && `${found.file}#${found.name}` === id;
  }

  /** Looks something up without counting files as read or imports as followed. */
  private unseen<T>(look: () => T): T {
    const [read, followed] = [new Set(this.read), new Set(this.followed.keys())];
    const out = look();
    for (const f of [...this.read]) if (!read.has(f)) this.read.delete(f);
    for (const f of [...this.followed.keys()]) if (!followed.has(f)) this.followed.delete(f);
    return out;
  }

  /** `find` for the search below, which reads far more files than the proof does. */
  private quiet(file: string, name: string): Found | { why: string } | null {
    return this.unseen(() => this.find(file, name));
  }

  private cached: { rel: string; text: string }[] | null = null;
  /** Every source file but tests, which change constants only while they run, and every file the proof itself read. */
  private sources(): { rel: string; text: string }[] {
    const shipped = (this.cached ??= globSync(['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,vue,svelte,astro}'], { cwd: this.root, ignore: ['**/node_modules/**', '**/*.d.ts', '**/.*/**'], onlyFiles: true })
      .map(posix)
      .filter((f) => !TEST_FILE.test(f))
      .sort()
      .map((rel) => ({ rel, text: readFileSync(path.join(this.root, rel), 'utf8') })));
    const listed = new Set(shipped.map((f) => f.rel));
    return [...shipped, ...[...this.read].filter((f) => !listed.has(f)).map((rel) => ({ rel, text: this.file(rel).sf.text }))];
  }
}

/** Files whose code stands in script blocks; the rest of them is markup, which can hold short statements too. */
const COMPONENT = /\.(vue|svelte|astro)$/;
const blank = (s: string): string => s.replace(/[^\r\n]/g, ' ');
/** Where a script block starts and ends, and the code in it; ended: false for one whose closing tag is missing. */
type Script = { start: number; from: number; to: number; end: number; ended: boolean };
function scripts(text: string): Script[] {
  const out: Script[] = [];
  const front = /^\uFEFF?---\r?\n/.exec(text);
  if (front) {
    const close = text.indexOf('\n---', front[0].length - 1);
    if (close >= 0) out.push({ start: 0, from: front[0].length, to: Math.max(front[0].length, close), end: close + 4, ended: true });
  }
  // The tag itself, not `<ScriptLoader>` or `<script-note>`; one inside a comment is none.
  const opens = /<!--|<script(?=[\s/>])/gi;
  const closes = /<\/script(?=[\s/>])/gi;
  opens.lastIndex = out[0]?.end ?? 0;
  for (let m = opens.exec(text); m; m = opens.exec(text)) {
    if (m[0] === '<!--') {
      const end = text.indexOf('-->', m.index);
      if (end >= 0) opens.lastIndex = end + 3;
      continue;
    }
    const gt = text.indexOf('>', m.index);
    const from = gt < 0 ? text.length : gt + 1;
    closes.lastIndex = from;
    const close = closes.exec(text);
    const after = close ? text.indexOf('>', close.index) : -1;
    const end = after < 0 ? text.length : after + 1;
    out.push({ start: m.index, from, to: close ? close.index : text.length, end, ended: close !== null });
    opens.lastIndex = end;
  }
  return out;
}
/** The script blocks alone, every line where it was. */
function scriptsOf(text: string): string {
  let out = '';
  let last = 0;
  for (const s of scripts(text)) {
    out += blank(text.slice(last, s.from)) + text.slice(s.from, s.to);
    last = s.to;
  }
  return out + blank(text.slice(last));
}
/** Everything but the script blocks, every line where it was. */
function markupOf(text: string): string {
  let out = '';
  let last = 0;
  for (const s of scripts(text)) {
    // Without its closing tag nobody knows where the markup goes on: it is then read as both.
    out += text.slice(last, s.start) + (s.ended ? blank(text.slice(s.start, s.end)) : text.slice(s.start, s.end));
    last = s.end;
  }
  return out + text.slice(last);
}

type Piece = { attribute: string; code: string; at: number };
/**
 * The pieces of a component's markup that are code: what stands in braces, and the values of Vue's directives (`:x`,
 * `@x`, `v-x`); any other quoted value is text. attribute: the name before `=`; at: where the piece starts. Comments and
 * styles are left out.
 */
function codeInMarkup(text: string): Piece[] {
  let markup = markupOf(text).replace(/<!--[^]*?-->|<style\b[^>]*>[^]*?<\/style>/g, blank);
  const out: Piece[] = [];
  const add = (from: number, to: number): void => {
    const attribute = /([\w:@.#$-]{1,80})=["']?$/.exec(markup.slice(Math.max(0, from - 83), from - 1))?.[1] ?? '';
    out.push({ attribute, code: markup.slice(from, to), at: from });
  };
  markup = markup.replace(/([\s"'](?:v-|[:@#])[\w:@.#$[\]-]*\s*=\s*)("[^"]*"|'[^']*')/g, (whole, name: string, value: string, at: number) => {
    out.push({ attribute: name.trim().replace(/\s*=$/, ''), code: value.slice(1, -1), at: at + name.length + 1 });
    return name + blank(value);
  });
  // A brace inside a text pairs with the wrong one, and an apostrophe in prose opens no text: neither reading is right
  // everywhere, so both are taken.
  for (const texts of [false, true]) braces(markup, texts, add);
  return out;
}

/** Calls add for each outermost pair of braces, and for what is left where they do not pair up. */
function braces(markup: string, texts: boolean, add: (from: number, to: number) => void): void {
  const open: number[] = [];
  let last = 0;
  for (let i = 0; i < markup.length; i++) {
    const c = markup[i];
    if (c === '{') open.push(i);
    else if (c === '}') {
      const from = open.pop();
      // One too many: what stands before it may belong to a pair that a brace in a text closed too early.
      if (from === undefined) add(last, i);
      else if (open.length === 0) add(from + 1, i);
      if (open.length === 0) last = i + 1;
    } else if (texts && open.length > 0 && (c === '"' || c === "'" || c === '`')) {
      const rest = /^(["'`])(?:\\[^]|(?!\1)[^\\\r\n])*\1/.exec(markup.slice(i, i + 400));
      if (rest) i += rest[0].length - 1;
    }
  }
  if (open.length === 0) return;
  // Never closed: each pair inside, and the rest as a whole.
  add(open[0]! + 1, markup.length);
  if (!texts) for (const m of markup.slice(open[0]!).matchAll(/\{([^{}]*)\}/g)) add(open[0]! + m.index + 1, open[0]! + m.index + m[0].length - 1);
}
/** `v-model="x"`, `:value.sync="x"` and `bind:value={x}` write what a person enters into x. */
const TWO_WAY = /^(v-model\b|bind:)|\.sync$/;
/** The line where markup writes to the wanted value. */
function changedInMarkup(text: string, is: (n: ts.Node) => boolean): number | null {
  for (const { attribute, code, at } of codeInMarkup(text)) {
    const sf = ts.createSourceFile('markup.ts', TWO_WAY.test(attribute) ? `${code} = 0` : code, ts.ScriptTarget.ES2022, true);
    const hit = firstChange(sf, is);
    if (hit) return text.slice(0, at).split('\n').length + sf.getLineAndCharacterOfPosition(hit.getStart(sf)).line;
  }
  return null;
}

/** `import('./x')` and `require('./x')`: what is done with the module cannot be followed. */
function loadedLate(sf: ts.SourceFile): { spec: string; at: ts.Node }[] {
  const out: { spec: string; at: ts.Node }[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require')) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) out.push({ spec: n.arguments[0].text, at: n });
    ts.forEachChild(n, walk);
  };
  if (/\b(import|require)\s*\(/.test(sf.text)) walk(sf);
  return out;
}

/**
 * Modules a text may take as a whole (`import * as x`, `import d, * as x`, `export *`): all it imports, if it has a star.
 * TypeScript's quick scan does not know `export * as x from`, which the pattern does; neither alone finds
 * every form.
 */
const wholeImports = (text: string): string[] =>
  text.includes('*') ? [...new Set([...ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName), ...[...text.matchAll(/\bfrom\b(?:\s|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/|\/\/[^\r\n]*)*(['"])([^'"\r\n]+)\1/g)].map((m) => m[2]!)])] : [];

const CHANGERS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
/** What Object and Reflect only read with; anything else they are given a constant for may change it. */
const OBJECT_READERS = new Set(['keys', 'values', 'entries', 'fromEntries', 'freeze', 'seal', 'preventExtensions', 'is', 'hasOwn', 'has', 'get', 'ownKeys', 'isFrozen', 'isSealed', 'isExtensible', 'getOwnPropertyNames', 'getOwnPropertySymbols', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'getPrototypeOf', 'groupBy']);
const typeOnly = (n: ts.Expression): n is ts.ParenthesizedExpression | ts.NonNullExpression | ts.AsExpression | ts.SatisfiesExpression | ts.TypeAssertion =>
  ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n);

/** `on.name` or `on['name']`, through parentheses and type syntax; name null when it is computed. */
function access(n: ts.Expression): { on: ts.Expression; name: string | null } | null {
  while (typeOnly(n)) n = n.expression;
  if (ts.isPropertyAccessExpression(n)) return { on: n.expression, name: n.name.text };
  if (ts.isElementAccessExpression(n)) return { on: n.expression, name: ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : null };
  return null;
}

/** Methods that give a new list, which is free to change; its items are still the old ones. */
const COPIES = new Set(['map', 'filter', 'slice', 'concat', 'flat', 'flatMap', 'toSorted', 'toReversed', 'toSpliced', 'with', 'split', 'splice']);
/** Methods that give back the very list they were called on. */
const SAME = new Set(['sort', 'reverse', 'fill', 'copyWithin']);

/**
 * Whether the value of an expression is the wanted one or a part of it: `A[0].b!.c`, `A.find(...)`, `(x ? A : B)`. itself:
 * the value is what gets changed, so a copy of the list does not count, while an item of the copy does.
 */
function holds(n: ts.Expression, is: (n: ts.Node) => boolean, itself = true): boolean {
  if (is(n)) return true;
  if (typeOnly(n)) return holds(n.expression, is, itself);
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return holds(n.expression, is, false);
  if (ts.isCallExpression(n)) {
    const callee = access(n.expression);
    if (callee === null) return false;
    const name = callee.name ?? '';
    // `Object.values(A)`, `Array.from(A)`: a new list of the old items.
    if (ts.isIdentifier(callee.on) && (callee.on.text === 'Object' || callee.on.text === 'Array') && !is(callee.on)) return !itself && n.arguments.some((a) => holds(a, is, false));
    if (SAME.has(name)) return holds(callee.on, is, itself);
    return !(itself && COPIES.has(name)) && holds(callee.on, is, false);
  }
  if (ts.isArrayLiteralExpression(n)) return !itself && n.elements.some((e) => holds(ts.isSpreadElement(e) ? e.expression : e, is, !ts.isSpreadElement(e)));
  if (ts.isConditionalExpression(n)) return holds(n.whenTrue, is, itself) || holds(n.whenFalse, is, itself);
  if (ts.isAwaitExpression(n)) return holds(n.expression, is, itself);
  if (!ts.isBinaryExpression(n)) return false;
  const op = n.operatorToken.kind;
  const either = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.QuestionQuestionToken;
  return (either && holds(n.left, is, itself)) || ((either || op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) && holds(n.right, is, itself));
}

/** The first place that writes to the wanted value or a part of it. only: just giving its name a new value counts. */
function firstChange(sf: ts.SourceFile, is: (n: ts.Node) => boolean, only = false): ts.Node | null {
  const K = ts.SyntaxKind;
  /** Whether writing to `n` changes it: the name itself, or a field of what `on` holds. */
  const written = (n: ts.Expression): boolean => {
    while (typeOnly(n)) n = n.expression;
    if (is(n)) return true;
    const part = access(n);
    if (part) return !only && holds(part.on, is);
    if (ts.isArrayLiteralExpression(n)) return n.elements.some((e) => written(ts.isSpreadElement(e) ? e.expression : e));
    if (ts.isObjectLiteralExpression(n)) return n.properties.some((p) => (ts.isPropertyAssignment(p) ? written(p.initializer) : ts.isShorthandPropertyAssignment(p) ? is(p.name) : ts.isSpreadAssignment(p) && written(p.expression)));
    // A default inside a pattern: `[A[0] = 3] = ...`.
    return ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && written(n.left);
  };
  const changes = (n: ts.Node): boolean => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) return written(n.left);
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken)) return written(n.operand);
    if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) return written(n.initializer);
    if (only) return false;
    if (ts.isDeleteExpression(n)) return written(n.expression);
    if (!ts.isCallExpression(n)) return false;
    const callee = access(n.expression);
    if (!callee) return false;
    const first = n.arguments[0] !== undefined && holds(n.arguments[0], is);
    if (ts.isIdentifier(callee.on) && (callee.on.text === 'Object' || callee.on.text === 'Reflect')) {
      // Object.assign reads everything but its first argument.
      if (callee.name === 'assign') return first;
      return !OBJECT_READERS.has(callee.name ?? '') && n.arguments.some((a) => holds(ts.isSpreadElement(a) ? a.expression : a, is));
    }
    // `LIMITS[k](4)`: which method runs is not known.
    if (callee.name === null || CHANGERS.has(callee.name)) return holds(callee.on, is);
    return (callee.name === 'call' || callee.name === 'apply') && first && CHANGERS.has(access(callee.on)?.name ?? '');
  };
  const walk = (n: ts.Node): ts.Node | null => (changes(n) ? n : (ts.forEachChild(n, (c) => walk(c) ?? undefined) ?? null));
  return walk(sf);
}

/** Whether a parameter or local of an enclosing function or block has the identifier's name. */
function hidden(id: ts.Identifier): boolean {
  const names = (n: ts.BindingName): boolean => (ts.isIdentifier(n) ? n.text === id.text : n.elements.some((e) => ts.isBindingElement(e) && names(e.name)));
  const list = (l: ts.Node | undefined): boolean => l !== undefined && ts.isVariableDeclarationList(l) && l.declarations.some((d) => names(d.name));
  for (let n: ts.Node = id.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isFunctionLike(n) && n.parameters.some((p) => names(p.name))) return true;
    if (ts.isBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      if (n.statements.some((s) => (ts.isVariableStatement(s) ? list(s.declarationList) : (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name?.text === id.text))) return true;
    }
    if ((ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) && list(n.initializer)) return true;
    if (ts.isCatchClause(n) && n.variableDeclaration && names(n.variableDeclaration.name)) return true;
  }
  return false;
}
