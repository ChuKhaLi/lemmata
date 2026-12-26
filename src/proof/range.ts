import { firstValue } from '../conformance/probes.js';
import type { CaseFile, Gen } from '../conformance/schema.js';
import { Stopped } from './execute.js';
import { Later, Sym, type Path } from './value.js';

/** The range of a proof is what the rule's probe generators can make, edge values included. */
type Gens = Record<string, Gen>;

/** Lengths as src/conformance/probes.ts draws them. */
const textLength = (g: Extract<Gen, { type: 'string' }>): [number, number] => {
  const min = g.minLength ?? 0;
  const max = Math.max(min, g.maxLength ?? 16);
  return g.chars === 'email' ? [Math.max(3, min), Math.max(3, max)] : [min, max];
};
const listLength = (g: Extract<Gen, { type: 'array' }>, cap: number | null): [number, number] => {
  const min = g.minItems ?? 0;
  const max = Math.max(min, g.maxItems ?? 4);
  return [min, cap === null ? max : Math.min(max, cap)];
};
const PATTERNS = { alnum: /^[A-Za-z0-9]*$/, ascii: /^[ -~]*$/, email: /^[A-Za-z0-9]+@[A-Za-z0-9]+$/, unicode: /^[^]*$/ };

const fraction = (v: unknown): boolean => (typeof v === 'number' ? !Number.isSafeInteger(v) : typeof v === 'object' && v !== null && Object.values(v).some(fraction));

/** Why nothing can be proved over these cases, or null. It looks at every field, since a proof looks only at those read. */
export function rangeProblem(file: CaseFile, maxItems: number | null = null): string | null {
  if (file.stepOutcomes !== undefined) return 'the case set holds sequences of steps, which cannot be proved yet';
  if (file.probes === undefined) return 'the case set has no probe generators, so no range to prove anything over';
  const look = (g: Gen, at: string): string | null => {
    switch (g.type) {
      case 'number': return `${at} can be a fraction; fractions cannot be proved yet`;
      case 'integer': return [g.min, g.max, ...(g.edge ?? [])].every(Number.isSafeInteger) ? null : `${at} goes beyond the safe integer range`;
      case 'enum': return g.values.some(fraction) ? `${at} has a fraction; fractions cannot be proved yet` : null;
      case 'const': return fraction(g.value) ? `${at} has a fraction; fractions cannot be proved yet` : null;
      case 'object': return first(g.fields, (f) => `${at}.${f}`);
      case 'array': {
        const [min, max] = listLength(g, maxItems);
        if (max < min) return `the range holds no input: ${at} has at least ${min} items and maxItems is ${maxItems}`;
        // A list that is always empty says nothing about its items, but a fraction in them is still refused.
        const inner = look(g.items, `${at}[]`);
        return max === 0 && inner?.startsWith('the range holds no input') ? null : inner;
      }
      case 'nullable': return look(g.of, at);
      case 'oneOf': return `${at} is one of several kinds (oneOf), which cannot be proved yet`;
      default: return null;
    }
  };
  const first = (fields: Gens, name: (f: string) => string): string | null => {
    for (const [f, g] of Object.entries(fields)) {
      const p = look(g, name(f));
      if (p !== null) return p;
    }
    return null;
  };
  return first(file.probes.generators, (f) => f);
}

/**
 * One symbolic input: every value the range holds, along the branches (list lengths, picks) the path decides. Its parts are
 * made when they are first read; `rangeProblem` has already seen to it that there is a value for each.
 */
export function makeInput(gens: Gens, maxItems: number | null, path: Path): Record<string, unknown> {
  const { solver: s } = path;
  // Numbered, never named after the field: `a.b` can be a field `b` in `a`, or a field called `a.b`. The count is the same
  // on every path up to where paths part.
  let count = 0;
  const fresh = (sort: Sym['sort']): Sym => s.fresh(sort, `i${count++}`);
  const among = (v: Sym, base: Sym | null, others: (string | number | boolean)[]): void => {
    const all = [...(base ? [base] : []), ...others.map((o) => s.op('eq', v, s.lit(o)))];
    path.assume(all.length === 1 ? all[0]! : s.op('or', ...all));
  };
  const later = (g: Gen): Later => new Later(() => make(g), () => firstValue(g));
  const make = async (g: Gen): Promise<unknown> => {
    switch (g.type) {
      case 'integer': {
        const v = fresh('int');
        among(v, s.op('and', s.op('le', s.lit(g.min), v), s.op('le', v, s.lit(g.max))), g.edge ?? []);
        return v;
      }
      case 'string': {
        const v = fresh('text');
        const [min, max] = textLength(g);
        const n = s.op('length', v);
        among(v, s.op('and', s.op('le', s.lit(min), n), s.op('le', n, s.lit(max)), s.made(v, g.chars ?? 'alnum')), g.edge ?? []);
        return v;
      }
      case 'boolean': return fresh('bool');
      case 'const': return structuredClone(g.value);
      case 'enum': {
        // Values of one plain kind become one symbol; between kinds, and for lists and objects, the path decides.
        const groups = new Map<unknown, unknown[]>();
        for (const v of g.values) {
          const key = typeof v === 'number' || typeof v === 'string' ? typeof v : Symbol('alone');
          groups.set(key, [...(groups.get(key) ?? []), v]);
        }
        const list = [...groups.values()];
        for (const [i, group] of list.entries()) {
          if (i < list.length - 1 && !(await path.decide(fresh('bool')))) continue;
          if (group.length === 1) return structuredClone(group[0]);
          const v = fresh(typeof group[0] === 'number' ? 'int' : 'text');
          among(v, null, group as (string | number)[]);
          return v;
        }
        return undefined;
      }
      case 'object': return fields(g.fields);
      case 'nullable': return (await path.decide(fresh('bool'))) ? null : make(g.of);
      case 'array': {
        const [min, max] = listLength(g, maxItems);
        let n = min;
        while (n < max && (await path.decide(fresh('bool')))) n++;
        return Array.from({ length: n }, () => later(g.items));
      }
      // `rangeProblem` has refused these.
      case 'oneOf': throw new Stopped('one of several kinds cannot be proved yet', null, 'limit');
      case 'number': throw new Stopped('fractions cannot be proved yet', null, 'limit');
    }
  };
  const fields = (all: Gens): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [f, g] of Object.entries(all)) Object.defineProperty(out, f, { value: later(g), enumerable: true, writable: true, configurable: true });
    return out;
  };
  return fields(gens);
}

const json = (v: unknown): string | undefined => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'object' && x !== null && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** Whether a plain input is one the proof speaks about. */
export function inRange(gens: Gens, maxItems: number | null, input: unknown): boolean {
  const has = (g: Gen, v: unknown): boolean => {
    switch (g.type) {
      case 'integer': return typeof v === 'number' && Number.isInteger(v) && ((v >= g.min && v <= g.max) || (g.edge ?? []).includes(v));
      case 'number': return typeof v === 'number' && ((v >= g.min && v <= g.max) || (g.edge ?? []).includes(v));
      case 'string': {
        if (typeof v !== 'string') return false;
        const [min, max] = textLength(g);
        return (v.length >= min && v.length <= max && PATTERNS[g.chars ?? 'alnum'].test(v)) || (g.edge ?? []).includes(v);
      }
      case 'boolean': return typeof v === 'boolean';
      case 'enum': return g.values.some((x) => json(x) === json(v));
      case 'const': return json(g.value) === json(v);
      case 'object': return fields(g.fields, v);
      case 'array': {
        const [min, max] = listLength(g, maxItems);
        return Array.isArray(v) && v.length >= min && v.length <= max && v.every((x) => has(g.items, x));
      }
      case 'nullable': return v === null || has(g.of, v);
      case 'oneOf': return g.of.some((x) => has(x, v));
    }
  };
  const fields = (all: Gens, v: unknown): boolean =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === Object.keys(all).length
    && Object.entries(all).every(([f, g]) => Object.hasOwn(v, f) && has(g, (v as Record<string, unknown>)[f]));
  return fields(gens, input);
}

const number = (n: number): string => n.toLocaleString('en-US');
const KINDS = { alnum: 'letters and digits', ascii: 'ASCII characters', email: 'letters and digits around one @', unicode: 'characters of any kind' };

/** The range in words, one line per field; a proof is never shown without it. */
export function rangeLines(gens: Gens, maxItems: number | null): string[] {
  const out: string[] = [];
  const tell = (g: Gen, at: string, also = ''): void => {
    const beside = (edge: unknown[]): string => (edge.length === 0 ? '' : `, or ${edge.map((e) => (typeof e === 'number' ? number(e) : JSON.stringify(e))).join(', ')}`);
    const outside = (g.type === 'integer' || g.type === 'string') && g.edge ? (g.edge as (string | number)[]).filter((e) => !inRange({ x: { ...g, edge: [] } as Gen }, null, { x: e })) : [];
    switch (g.type) {
      case 'integer': out.push(`${at}: whole numbers ${number(g.min)} to ${number(g.max)}${beside(outside)}${also}`); break;
      case 'number': out.push(`${at}: fractions, which are not covered${also}`); break;
      case 'string': out.push(`${at}: texts of ${textLength(g).join(' to ')} ${KINDS[g.chars ?? 'alnum']}${beside(outside)}${also}`); break;
      case 'boolean': out.push(`${at}: true or false${also}`); break;
      case 'enum': out.push(`${at}: ${g.values.map((v) => JSON.stringify(v)).join(', ')}${also}`); break;
      case 'const': out.push(`${at}: always ${JSON.stringify(g.value)}${also}`); break;
      case 'object':
        if (also !== '') out.push(`${at}: null, or an object`);
        for (const [f, x] of Object.entries(g.fields)) tell(x, `${at}.${f}`);
        break;
      case 'nullable': tell(g.of, at, ', or null'); break;
      case 'oneOf': out.push(`${at}: one of several kinds, which are not covered${also}`); break;
      case 'array': {
        const [min, max] = listLength(g, maxItems);
        const [, full] = listLength(g, null);
        out.push(`${at}: lists ${min === 0 ? 'up to' : `of ${min} to`} ${max}${max < full ? ` (the probes go to ${full})` : ''}${also}`);
        tell(g.items, `${at}[]`);
      }
    }
  };
  for (const [f, g] of Object.entries(gens)) tell(g, f);
  return out;
}
