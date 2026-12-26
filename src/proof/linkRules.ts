import type { Problem } from './modules.js';
import type { At, Code, CodeExpr, CodeStmt, Pattern } from './tree.js';

type Call = Extract<CodeExpr, { k: 'call' }>;

/** Every expression directly inside a node, in the order it is written. */
function parts(n: CodeExpr): CodeExpr[] {
  switch (n.k) {
    case 'lit': case 'var': case 'top': return [];
    case 'object': return [...(n.base ? [n.base] : []), ...n.fields.map((f) => f.value)];
    case 'spread': return [n.of];
    case 'array': return n.items;
    case 'get': return [n.of];
    case 'index': return [n.of, n.at];
    case 'chain': return [n.body];
    case 'compare': case 'arith': case 'logic': case 'divide': return [n.a, n.b];
    case 'missing': case 'not': case 'negate': case 'isInteger': case 'instanceof': return [n.a];
    case 'choose': return [n.test, n.a, n.b];
    case 'method': return [n.of, n.arg];
    case 'template': return n.parts.filter((p): p is CodeExpr => typeof p !== 'string');
    case 'math': case 'utc': case 'call': case 'new': return n.args;
  }
}
const defaults = (p: Pattern): CodeExpr[] => (p.k === 'name' ? [] : p.fields.flatMap((f) => [...(f.default ? [f.default] : []), ...defaults(f.to)]));
const names = (p: Pattern): string[] => (p.k === 'name' ? [p.name] : p.fields.flatMap((f) => names(f.to)));
/** The expressions of a statement itself, and the statements inside it. */
function inside(s: CodeStmt): { exprs: CodeExpr[]; lists: CodeStmt[][] } {
  switch (s.k) {
    case 'declare': return { exprs: [s.value, ...defaults(s.to)], lists: [] };
    case 'assign': case 'return': case 'do': case 'throw': return { exprs: [s.value], lists: [] };
    case 'if': return { exprs: [s.test], lists: [s.then, s.else] };
    case 'each': return { exprs: [s.of, ...defaults(s.to)], lists: [s.body] };
    case 'block': return { exprs: [], lists: [s.body] };
    case 'try': return { exprs: [], lists: [s.body, s.handler] };
    case 'switch': return { exprs: [s.on, ...s.cases.flatMap((c) => (c.test ? [c.test] : []))], lists: s.cases.map((c) => c.body) };
    case 'break': case 'continue': return { exprs: [], lists: [] };
  }
}
const callsIn = (n: CodeExpr): Call[] => [...(n.k === 'call' ? [n] : []), ...parts(n).flatMap(callsIn)];
const callsOf = (s: CodeStmt): Call[] => {
  const { exprs, lists } = inside(s);
  return [...exprs.flatMap(callsIn), ...lists.flat().flatMap(callsOf)];
};

/** The function a link calls. */
export function callOf(code: Code): { file: string; name: string } | null {
  const call = code.functions.get(code.entry)!.body.flatMap(callsOf)[0];
  if (!call) return null;
  const at = call.fn.lastIndexOf('#');
  return { file: call.fn.slice(0, at), name: call.fn.slice(at + 1) };
}

/**
 * What keeps a link from deciding by itself: one call of the repo's code, on every path; before it only the input handed
 * over as it is; after it nothing but what the call gave back. Empty when the link is fine.
 */
export function linkProblems(code: Code): Problem[] {
  const fn = code.functions.get(code.entry)!;
  const own = code.entry.slice(0, code.entry.lastIndexOf('#') + 1);
  const out: Problem[] = [];
  const add = (at: At, why: string): void => {
    if (!out.some((p) => p.line === at.line && p.why === why)) out.push({ file: at.file, line: at.line, why });
  };
  const calls = fn.body.flatMap(callsOf);
  if (calls.length !== 1 || fn.params.some((p) => p.default !== null || defaults(p.to).length > 0)) {
    add(calls[1] ?? fn, `has ${calls.length} calls; a link makes exactly one call, of the function the rule is about`);
    return out;
  }
  const call = calls[0]!;
  if (call.fn.startsWith(own)) add(call, "calls a function of its own; the one it calls must be imported from the repo's own source");

  // Locals that hold any of the input, wherever they are given it.
  const input = new Set(fn.params.flatMap((p) => names(p.to)));
  const usesInput = (n: CodeExpr): boolean => n !== call && ((n.k === 'var' && input.has(n.name)) || parts(n).some(usesInput));
  const spread = (s: CodeStmt): void => {
    if (s.k === 'declare' && inside(s).exprs.some(usesInput)) names(s.to).forEach((n) => input.add(n));
    if (s.k === 'assign' && usesInput(s.value)) input.add(s.name);
    if (s.k === 'each' && usesInput(s.of)) names(s.to).forEach((n) => input.add(n));
    inside(s).lists.flat().forEach(spread);
  };
  for (let before = -1; before < input.size; ) {
    before = input.size;
    fn.body.forEach(spread);
  }

  const isNothing = (n: CodeExpr): boolean => n.k === 'lit' && (n.value === null || n.value === undefined);
  const asksPresence = (n: CodeExpr): boolean =>
    (n.k === 'missing' && handed(n.a)) || (n.k === 'not' && asksPresence(n.a))
    || (n.k === 'compare' && (n.op === '===' || n.op === '!==') && isNothing(n.a) !== isNothing(n.b) && handed(n.a) && handed(n.b));
  /** The input or a part of it as it is, a constant, or objects and lists of these. */
  const handed = (n: CodeExpr): boolean => {
    switch (n.k) {
      case 'lit': case 'var': case 'top': return true;
      case 'get': case 'chain': case 'object': case 'array': return parts(n).every(handed);
      case 'index': return handed(n.of) && n.at.k === 'lit';
      case 'choose': return asksPresence(n.test) && handed(n.a) && handed(n.b);
      case 'logic': return n.op === '??' && handed(n.a) && handed(n.b);
      default: return false;
    }
  };
  const early = (at: At): void => add(at, 'does more before the call than hand the input over; only fields, constants and checks for null or undefined may stand there');
  const late = (n: CodeExpr): void => {
    if (usesInput(n)) add(n, 'uses, after the call, the input; only what the call gave back may decide the outcome');
  };
  const checkLate = (s: CodeStmt): void => {
    const { exprs, lists } = inside(s);
    exprs.forEach(late);
    lists.flat().forEach(checkLate);
  };

  /** Whether the call in the expression runs whenever the expression does. */
  const always = (n: CodeExpr): boolean => {
    if (n === call) return true;
    if (n.k === 'choose') return always(n.test);
    if (n.k === 'logic') return always(n.a);
    if (n.k === 'chain') {
      // `?.` can cut the rest of the chain short; only what it starts from always runs.
      let start = n.body;
      while (start.k === 'get' || start.k === 'index') start = start.of;
      return always(start);
    }
    return parts(n).some(always);
  };
  const callIn = (n: CodeExpr): boolean => callsIn(n).length > 0;

  /** Goes through the statements in order; true once the call has been made. */
  const walk = (list: CodeStmt[], called: boolean): boolean => {
    for (const s of list) {
      if (called) checkLate(s);
      else if (callsOf(s).length === 0) {
        if (s.k !== 'declare' || !inside(s).exprs.every(handed)) early(s);
      } else if (s.k === 'block') called = walk(s.body, false);
      else if (s.k === 'try') {
        called = walk(s.body, false);
        s.handler.forEach(checkLate);
        handler(s);
        if (!called) add(s, 'calls only when something failed');
        called = true;
      } else if (s.k === 'if' || s.k === 'each' || s.k === 'switch') {
        // The call may be what is asked about; what it stands in must not depend on anything else.
        const first = s.k === 'if' ? s.test : s.k === 'switch' ? s.on : s.of;
        if (!callIn(first) || !always(first)) add(call, 'makes the call only under a condition or in a loop');
        checkLate(s);
        called = true;
      } else {
        for (const e of inside(s).exprs) {
          if (!callIn(e)) continue;
          if (!always(e)) add(call, 'makes the call only under a condition or in a loop');
          late(e);
        }
        called = true;
      }
    }
    return called;
  };

  const handler = (s: Extract<CodeStmt, { k: 'try' }>): void => {
    const isError = (n: CodeExpr): boolean => n.k === 'var' && n.name === s.name;
    /** Whether the test holds only for an error that some instanceof names. */
    const named = (n: CodeExpr): boolean => {
      if (n.k === 'instanceof') return isError(n.a) && n.cls !== 'Error';
      if (n.k !== 'logic') return false;
      if (n.op === '||') return named(n.a) && named(n.b);
      const all = every(n);
      return all.some(named) || (all.some(plainError) && all.some(pinned));
    };
    const every = (n: CodeExpr): CodeExpr[] => (n.k === 'logic' && n.op === '&&' ? [...every(n.a), ...every(n.b)] : [n]);
    /** `instanceof Error` also takes what JavaScript raises when code crashes; a fixed message or code tells them apart. */
    const plainError = (n: CodeExpr): boolean => n.k === 'instanceof' && isError(n.a) && n.cls === 'Error';
    const pinned = (n: CodeExpr): boolean => {
      if (n.k !== 'compare' || n.op !== '===') return false;
      const [a, b] = n.a.k === 'get' ? [n.a, n.b] : [n.b, n.a];
      const fixed = b.k === 'top' ? code.constants.get(b.id) : b;
      return fixed?.k === 'lit' && fixed.value !== undefined && fixed.value !== null && a.k === 'get' && isError(a.of) && a.name !== 'name';
    };
    const answers = (list: CodeStmt[], at: At): void => {
      for (const x of list) {
        if (x.k === 'throw' && isError(x.value)) return;
        if (x.k === 'block') return answers(x.body, x);
        if (x.k !== 'if' || !named(x.test)) {
          const bare = x.k === 'if' && every(x.test).some(plainError);
          return add(x, bare ? "takes every error with instanceof Error, a crash of the code too; name the error class, or add e.message === '...'" : 'answers for an error it has not named with instanceof');
        }
        if (x.else.length > 0) return answers(x.else, x);
      }
      add(at, 'must end its catch with `throw e`, for the errors it does not name');
    };
    answers(s.handler, s);
  };

  walk(fn.body, false);
  for (const p of call.args) if (!handed(p)) early(p);
  const crash = (n: CodeExpr): void => {
    if (n.k === 'instanceof' && n.cls === 'TypeError') add(n, 'asks for a TypeError, which is what JavaScript raises when code crashes; that is never an outcome');
    parts(n).forEach(crash);
  };
  const crashes = (s: CodeStmt): void => {
    const { exprs, lists } = inside(s);
    exprs.forEach(crash);
    lists.flat().forEach(crashes);
  };
  fn.body.forEach(crashes);
  return out.sort((a, b) => a.line - b.line);
}
