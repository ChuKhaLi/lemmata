import type { CaseFile, Gen } from './schema.js';

type ObjectGen = Extract<Gen, { type: 'object' }>;

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
// Printable ASCII, space through tilde.
const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
// Mixed so a probe reaches accents, CJK and astral code points (surrogate pairs).
const ALNUM_LIST = [...ALNUM];
const ASCII_LIST = [...ASCII];
const UNICODE = [...ALNUM.slice(0, 12), 'é', 'ü', 'ñ', '中', '日', 'ж', '😀', '𝒳', ' '];
const BMP = UNICODE.filter((c) => c.length === 1);

/** mulberry32: small, fast, and identical on every Node version and platform. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const between = (rnd: () => number, lo: number, hi: number): number => (hi <= lo ? lo : lo + Math.floor(rnd() * (hi - lo + 1)));

/** An own data property even for the key `__proto__`, which plain assignment would turn into a prototype change. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

// Lengths count UTF-16 code units (what JS, Java, Kotlin, C# and Dart measure), and a surrogate pair is never split.
function randomString(g: Extract<Gen, { type: 'string' }>, rnd: () => number): string {
  const min = g.minLength ?? 0;
  const max = Math.max(min, g.maxLength ?? 16);
  const chars = g.chars ?? 'alnum';
  const pick = (list: string[]) => list[Math.floor(rnd() * list.length)]!;
  if (chars === 'email') {
    // One '@' with something on both sides, so shorter than 3 is impossible: min 3 wins over a smaller maxLength.
    const len = Math.max(3, between(rnd, min, max));
    const at = between(rnd, 1, len - 2);
    let out = '';
    for (let i = 0; i < len; i++) out += i === at ? '@' : pick(ALNUM_LIST);
    return out;
  }
  const alphabet = chars === 'alnum' ? ALNUM_LIST : chars === 'ascii' ? ASCII_LIST : UNICODE;
  const len = between(rnd, min, max);
  let out = '';
  while (out.length < len) {
    let c = pick(alphabet);
    // An astral character needs two units; with one left, take a one-unit character instead.
    if (out.length + c.length > len) c = pick(BMP);
    out += c;
  }
  return out;
}

/** edgy: in the steps of a sequence and inside a `oneOf`, which get no edge probes, a listed edge comes up a quarter of the time instead. */
function randomValue(g: Gen, rnd: () => number, edgy = false): unknown {
  if (edgy && 'edge' in g && g.edge && g.edge.length > 0 && rnd() < 0.25) return g.edge[Math.floor(rnd() * g.edge.length)];
  switch (g.type) {
    case 'string':
      return randomString(g, rnd);
    case 'integer':
      return between(rnd, g.min, g.max);
    case 'number':
      return g.min + rnd() * (g.max - g.min);
    case 'boolean':
      return rnd() < 0.5;
    case 'enum':
      return g.values[Math.floor(rnd() * g.values.length)];
    case 'const':
      return g.value;
    case 'object':
      return randomObject(g, rnd, edgy);
    case 'array': {
      const min = g.minItems ?? 0;
      const len = between(rnd, min, Math.max(min, g.maxItems ?? 4));
      return Array.from({ length: len }, () => randomValue(g.items, rnd, edgy));
    }
    case 'nullable':
      return rnd() < 0.25 ? null : randomValue(g.of, rnd, edgy);
    case 'oneOf':
      return randomValue(g.of[Math.floor(rnd() * g.of.length)]!, rnd, true);
  }
}

// Sorted so the stream of random draws does not depend on key order in the config.
function randomObject(g: ObjectGen, rnd: () => number, edgy = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(g.fields).sort()) setOwn(out, name, randomValue(g.fields[name]!, rnd, edgy));
  return out;
}

/** What a field takes while another field is being pushed to an edge value. */
export function firstValue(g: Gen): unknown {
  switch (g.type) {
    case 'string':
      if (g.edge && g.edge.length > 0) return g.edge[0];
      // An email is at least 3 long ('a@b'), padded on the domain side up to minLength.
      return g.chars === 'email' ? 'a@' + 'b'.repeat(Math.max(3, g.minLength ?? 0) - 2) : 'a'.repeat(g.minLength ?? 0);
    case 'integer':
    case 'number':
      return g.edge && g.edge.length > 0 ? g.edge[0] : g.min;
    case 'boolean':
      return false;
    case 'enum':
      return g.values[0];
    case 'const':
      return g.value;
    case 'object':
      return firstObject(g);
    case 'array':
      return Array.from({ length: g.minItems ?? 0 }, () => firstValue(g.items));
    case 'nullable':
      return firstValue(g.of);
    case 'oneOf':
      return firstValue(g.of[0]!);
  }
}

function firstObject(g: ObjectGen): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(g.fields).sort()) setOwn(out, name, firstValue(g.fields[name]!));
  return out;
}

/** Whether a value this generator makes can hold null through a `nullable`; not asked inside a `oneOf` (see `randomValue`). */
const holdsNullable = (g: Gen): boolean =>
  g.type === 'nullable' || (g.type === 'object' ? Object.values(g.fields).some(holdsNullable) : g.type === 'array' && holdsNullable(g.items));

/** Every value this generator takes at an edge, in order; objects vary one field at a time. */
function edgeValues(g: Gen): unknown[] {
  switch (g.type) {
    case 'string':
    case 'integer':
    case 'number':
      return g.edge ?? [];
    case 'object': {
      const out: unknown[] = [];
      for (const name of Object.keys(g.fields).sort()) {
        for (const edge of edgeValues(g.fields[name]!)) {
          const input = firstObject(g);
          setOwn(input, name, edge);
          out.push(input);
        }
      }
      return out;
    }
    case 'nullable':
      return [null, ...edgeValues(g.of)];
    case 'oneOf':
      return g.of.flatMap(edgeValues);
    case 'array': {
      // Only for lists that can hold null: the probes of every other case set are locked as they are.
      if (!holdsNullable(g.items) || g.maxItems === 0) return [];
      const rest = Array.from({ length: Math.max(0, (g.minItems ?? 0) - 1) }, () => firstValue(g.items));
      return edgeValues(g.items).map((edge) => [edge, ...rest]);
    }
    default:
      return [];
  }
}

/** sequences: the inputs are `{ start, steps }`, told by the case file's `stepOutcomes`. */
type Drawing = { seed: number; count: number; generators: Record<string, Gen>; sequences?: boolean };
/** What a case file's probes are drawn from; null when it has none. */
export const drawnFrom = (file: Pick<CaseFile, 'probes' | 'stepOutcomes'>): Drawing | null => (file.probes ? { ...file.probes, ...(file.stepOutcomes ? { sequences: true } : {}) } : null);

/** Without end: the edge inputs, then random ones. One at a time, since inputs can be long. */
export function* probeStream(p: Drawing): Generator<{ input: unknown; edge: boolean }> {
  const root: ObjectGen = { type: 'object', fields: p.generators };
  const rnd = mulberry32(p.seed);
  if (p.sequences) {
    // An edge of the start says something only with steps after it, and must not take the place of all other histories.
    const steps = (): unknown[] => {
      let out: unknown[] = [];
      for (let i = 0; i < 20 && out.length === 0; i++) out = randomValue(p.generators.steps!, rnd, true) as unknown[];
      return out;
    };
    for (const start of edgeValues(p.generators.start!).slice(0, Math.floor(p.count / 2))) yield { input: { start, steps: steps() }, edge: true };
    // Steps have no edge probes, so their edges come up by chance, inside a `oneOf` or not.
    for (;;) yield { input: { start: randomValue(p.generators.start!, rnd), steps: randomValue(p.generators.steps!, rnd, true) }, edge: false };
  }
  for (const input of edgeValues(root)) yield { input, edge: true };
  for (;;) yield { input: randomObject(root, rnd), edge: false };
}

export function expandProbes(p: Drawing): { id: string; input: unknown }[] {
  const out: { id: string; input: unknown }[] = [];
  for (const { input } of probeStream(p)) {
    if (out.length >= p.count) break;
    out.push({ id: `p${out.length + 1}`, input });
  }
  return out;
}
