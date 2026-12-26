import type { CaseFile, Gen } from './schema.js';

/**
 * The type of a rule's input as TypeScript, for the model that writes the reference. It holds field names and types
 * only: the edges, limits and examples of the case set stay out, or the reference would be written to agree with them.
 * problem: the input cannot be handled by a reference (it has fractions).
 */
export function inputShape(file: CaseFile): { type: string } | { problem: string } {
  try {
    const generators = file.probes?.generators ?? {};
    const inputs = file.examples.map((e) => e.input);
    const records = inputs.filter(isRecord);
    if (records.length < inputs.length) return { type: ofValues(inputs, 'input') };
    const names = new Set([...Object.keys(generators), ...records.flatMap((r) => Object.keys(r))]);
    const fields = [...names].sort().map((name) => {
      const values = records.filter((r) => Object.hasOwn(r, name)).map((r) => r[name]);
      const type = Object.hasOwn(generators, name) ? ofGenerator(generators[name]!, name) : ofValues(values, name);
      // An example may still hold what the generator never makes.
      if (values.length > 0) ofValues(values, name); // refuses fractions
      const extra = Object.hasOwn(generators, name) && !takesNull(generators[name]!) && values.includes(null) ? ' | null' : '';
      return `${key(name)}${values.length < records.length ? '?' : ''}: ${type}${extra}`;
    });
    return { type: `{ ${fields.join('; ')} }` };
  } catch (e) {
    if (e instanceof Fraction) return { problem: e.message };
    throw e;
  }
}

/** The type of what the examples of a sequence set end with; names and types only, as above. */
export function endShape(file: CaseFile): { type: string } | { problem: string } {
  try {
    return { type: ofValues(file.examples.flatMap((e) => (typeof e.expect === 'object' ? [(e.expect.value as { end: unknown }).end] : [])), 'end') };
  } catch (e) {
    if (e instanceof Fraction) return { problem: e.message };
    throw e;
  }
}

class Fraction extends Error {
  constructor(at: string) {
    super(`${at} can be a fraction, which a reference function cannot handle yet`);
  }
}

/** Whether the type of what a generator makes already says null. */
const takesNull = (g: Gen): boolean => g.type === 'nullable' || (g.type === 'oneOf' && g.of.some(takesNull)) || (g.type === 'enum' && g.values.includes(null)) || (g.type === 'const' && g.value === null);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const key = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
const list = (type: string): string => (type.includes(' | ') ? `(${type})[]` : `${type}[]`);

/** told: a fixed text is its own type, so that `if (step.do === 'edit')` tells the members of a union apart. */
function ofGenerator(g: Gen, at: string, told = false): string {
  switch (g.type) {
    case 'string':
      return 'string';
    case 'integer':
      return 'number';
    case 'number':
      throw new Fraction(at);
    case 'boolean':
      return 'boolean';
    // The allowed names of a field are its type; which of them the rule accepts is not said.
    case 'enum':
      return g.values.every((v) => typeof v === 'string') ? [...new Set(g.values.map((v) => JSON.stringify(v)))].sort().join(' | ') : ofValues(g.values, at);
    case 'const':
      return told && typeof g.value === 'string' ? JSON.stringify(g.value) : ofValues([g.value], at);
    case 'object':
      return `{ ${Object.keys(g.fields).sort().map((k) => `${key(k)}: ${ofGenerator(g.fields[k]!, `${at}.${k}`, told)}`).join('; ')} }`;
    case 'array':
      return list(ofGenerator(g.items, `${at}[]`, told));
    case 'nullable':
      return `${ofGenerator(g.of, at, told)}${takesNull(g.of) ? '' : ' | null'}`;
    case 'oneOf':
      return [...new Set(g.of.map((x) => ofGenerator(x, at, true)))].join(' | ');
  }
}

function ofValues(values: unknown[], at: string): string {
  const types = new Set<string>();
  const records = values.filter(isRecord);
  const lists = values.filter((v): v is unknown[] => Array.isArray(v));
  for (const v of values) {
    if (typeof v === 'number' && !Number.isInteger(v)) throw new Fraction(at);
    if (v === null) types.add('null');
    else if (typeof v !== 'object') types.add(typeof v);
  }
  if (records.length > 0) {
    const names = [...new Set(records.flatMap((r) => Object.keys(r)))].sort();
    const fields = names.map((n) => {
      const own = records.filter((r) => Object.hasOwn(r, n)).map((r) => r[n]);
      return `${key(n)}${own.length < records.length ? '?' : ''}: ${ofValues(own, `${at}.${n}`)}`;
    });
    types.add(`{ ${fields.join('; ')} }`);
  }
  if (lists.length > 0) types.add(list(ofValues(lists.flat(), `${at}[]`)));
  return types.size === 0 ? 'unknown' : [...types].sort().join(' | ');
}
