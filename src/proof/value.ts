/** A value that stands for every value the range allows: a term of the solver, and what kind of value it is. */
export class Sym {
  constructor(readonly sort: 'int' | 'bool' | 'text', readonly term: unknown) {}
}

/**
 * A field or list item nobody has read yet. What it is, and the branches that takes, are asked for only when it is read, so
 * what is never read costs nothing. unread: a value of its range, for an input written out in full.
 */
export class Later {
  constructor(readonly make: () => Promise<unknown>, readonly unread: () => unknown) {}
}

/** A text lemmata does not follow, such as one with a symbolic number written into it. Deciding on it stops the proof. */
export const OPAQUE: unique symbol = Symbol('a text that is not followed');

/** int: exact whole numbers. rem, floor, ceil and trunc mean what JavaScript's `%` and Math functions do. */
export type SolverOp =
  | 'add' | 'sub' | 'mul' | 'rem' | 'floor' | 'ceil' | 'trunc' | 'lt' | 'le' | 'eq' | 'not' | 'and' | 'or' | 'ite'
  | 'length' | 'concat' | 'includes' | 'startsWith' | 'endsWith';

export interface Solver {
  fresh(sort: Sym['sort'], name: string): Sym;
  lit(v: number | boolean | string): Sym;
  op(name: SolverOp, ...args: Sym[]): Sym;
  /** Whether a text is made of one kind of characters; `unicode` is any sequence of UTF-16 units. */
  made(text: Sym, chars: 'alnum' | 'ascii' | 'email' | 'unicode'): Sym;
  /** Whether some input on this path satisfies it (without one: whether the path has any input). Throws when unknown. */
  possible(cond?: Sym): Promise<boolean>;
}

/** What following one path needs. decide: picks a branch some input takes and keeps to it. */
export type Path = { solver: Solver; decide(cond: Sym): Promise<boolean>; assume(cond: Sym): void; steps: { left: number } };

/** The solver could not answer within its limit. */
export class GaveUp extends Error {}
