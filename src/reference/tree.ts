/**
 * A reference function as a small tree. Everything the language allows is here and nothing else, so running it, planting
 * a mistake in it and (later) translating it to a solver each walk these few node kinds.
 */
export type CompareOp = '===' | '!==' | '<' | '<=' | '>' | '>=';
export type ArithmeticOp = '+' | '-' | '*' | '%';

/** line: 1-based source line. src: the node's source text on one line, clipped, for messages. */
type At = { line: number; src: string };

export type Field = At & { k: 'field'; name: string; value: Expr };
export type Expr =
  | (At & { k: 'lit'; value: string | number | boolean | null | undefined })
  | (At & { k: 'var'; name: string })
  /** base: `{ ...base, a: 1 }`. */
  | (At & { k: 'object'; base?: Expr; fields: Field[] })
  | (At & { k: 'array'; items: Expr[] })
  /** `...of`, only ever an item of an array. */
  | (At & { k: 'spread'; of: Expr })
  | (At & { k: 'get'; of: Expr; name: string })
  | (At & { k: 'index'; of: Expr; at: Expr })
  | (At & { k: 'compare'; op: CompareOp; a: Expr; b: Expr })
  | (At & { k: 'arith'; op: ArithmeticOp; a: Expr; b: Expr })
  | (At & { k: 'logic'; op: '&&' | '||' | '??'; a: Expr; b: Expr })
  | (At & { k: 'not'; a: Expr })
  | (At & { k: 'negate'; a: Expr })
  | (At & { k: 'choose'; test: Expr; a: Expr; b: Expr })
  /** Math.floor(a / b) and friends: the only division there is. */
  | (At & { k: 'divide'; round: 'floor' | 'ceil' | 'trunc'; a: Expr; b: Expr })
  | (At & { k: 'math'; fn: 'min' | 'max' | 'abs'; args: Expr[] })
  | (At & { k: 'method'; name: 'includes' | 'startsWith' | 'endsWith'; of: Expr; arg: Expr })
  | (At & { k: 'call'; fn: string; args: Expr[] });

export type Stmt =
  | (At & { k: 'declare'; name: string; value: Expr })
  | (At & { k: 'assign'; name: string; value: Expr })
  | (At & { k: 'if'; test: Expr; then: Stmt[]; else: Stmt[] })
  | (At & { k: 'each'; name: string; of: Expr; body: Stmt[] })
  | (At & { k: 'return'; value: Expr })
  | (At & { k: 'block'; body: Stmt[] });

export type Fn = At & { k: 'function'; name: string; params: string[]; body: Stmt[] };
/** constants: top-level `const`s in source order. */
export type Program = { k: 'program'; constants: Stmt[]; functions: Fn[] };

export const ENTRY = 'reference';
