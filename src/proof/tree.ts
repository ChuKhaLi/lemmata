import type { ArithmeticOp, CompareOp } from '../reference/tree.js';

/**
 * Code a proof can follow, as a small tree: what a reference function may use, and the few things real functions add.
 * Names are resolved while reading: `var` is a parameter or local, `top` a constant, `call` and `new` name what they
 * run by id, `<repo-relative posix file>#<name>`.
 */
export type At = { file: string; line: number; src: string };

export type CodeExpr = At & (
  | { k: 'lit'; value: string | number | boolean | null | undefined }
  | { k: 'var'; name: string }
  | { k: 'top'; id: string }
  /** base and `spread` come from references only; code that uses them is refused. */
  | { k: 'object'; base?: CodeExpr; fields: { name: string; value: CodeExpr }[] }
  | { k: 'array'; items: CodeExpr[] }
  | { k: 'spread'; of: CodeExpr }
  /** optional: `?.`; the whole `chain` around it is undefined when `of` is null or undefined. */
  | { k: 'get'; of: CodeExpr; name: string; optional: boolean }
  | { k: 'index'; of: CodeExpr; at: CodeExpr; optional: boolean }
  | { k: 'chain'; body: CodeExpr }
  | { k: 'compare'; op: CompareOp; a: CodeExpr; b: CodeExpr }
  /** `a == null`: null or undefined. */
  | { k: 'missing'; a: CodeExpr }
  | { k: 'arith'; op: ArithmeticOp; a: CodeExpr; b: CodeExpr }
  | { k: 'logic'; op: '&&' | '||' | '??'; a: CodeExpr; b: CodeExpr }
  | { k: 'not'; a: CodeExpr }
  | { k: 'negate'; a: CodeExpr }
  | { k: 'choose'; test: CodeExpr; a: CodeExpr; b: CodeExpr }
  | { k: 'divide'; round: 'floor' | 'ceil' | 'trunc'; a: CodeExpr; b: CodeExpr }
  | { k: 'math'; fn: 'min' | 'max' | 'abs'; args: CodeExpr[] }
  | { k: 'method'; name: 'includes' | 'startsWith' | 'endsWith'; of: CodeExpr; arg: CodeExpr }
  | { k: 'isInteger'; a: CodeExpr }
  | { k: 'utc'; args: CodeExpr[] }
  | { k: 'template'; parts: (string | CodeExpr)[] }
  | { k: 'instanceof'; a: CodeExpr; cls: string }
  | { k: 'call'; fn: string; args: CodeExpr[] }
  | { k: 'new'; cls: string; args: CodeExpr[] }
);

export type Pattern =
  | { k: 'name'; name: string }
  | { k: 'fields'; fields: { from: string; to: Pattern; default: CodeExpr | null }[] };
export type Param = { to: Pattern; default: CodeExpr | null };

export type CodeStmt = At & (
  | { k: 'declare'; to: Pattern; value: CodeExpr }
  | { k: 'assign'; name: string; value: CodeExpr }
  | { k: 'if'; test: CodeExpr; then: CodeStmt[]; else: CodeStmt[] }
  | { k: 'each'; to: Pattern; of: CodeExpr; body: CodeStmt[] }
  | { k: 'return'; value: CodeExpr }
  | { k: 'block'; body: CodeStmt[] }
  | { k: 'do'; value: CodeExpr }
  | { k: 'throw'; value: CodeExpr }
  /** name: what the catch calls the error; null when it does not. */
  | { k: 'try'; body: CodeStmt[]; name: string | null; handler: CodeStmt[] }
  /** test null: `default`. */
  | { k: 'switch'; on: CodeExpr; cases: { test: CodeExpr | null; body: CodeStmt[] }[] }
  | { k: 'break' }
  | { k: 'continue' }
);

export type CodeFn = At & { id: string; params: Param[]; body: CodeStmt[] };
export const BUILTIN_ERRORS = ['Error', 'RangeError', 'TypeError'] as const;
/**
 * An error class. parent: a class id or a builtin error's name. make: its constructor, null when it has none (arguments
 * then go to the parent as they are). own: field initialisers, set after the parent's; set: `this.x = ...` in the
 * constructor and parameter properties, in order.
 */
export type CodeClass = At & {
  id: string;
  parent: string;
  make: { params: Param[]; toParent: CodeExpr[]; set: { name: string; value: CodeExpr }[] } | null;
  own: { name: string; value: CodeExpr }[];
};
export type Code = {
  /** Id of the function a run starts with. */
  entry: string;
  functions: Map<string, CodeFn>;
  constants: Map<string, CodeExpr>;
  classes: Map<string, CodeClass>;
  /** Every source file read, repo-relative posix, sorted. */
  files: string[];
  /** What each import that was followed means. */
  imports: { from: string; spec: string; to: string }[];
  /** The link's cap on list lengths. */
  maxItems: number | null;
};
