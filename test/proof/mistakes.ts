import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { differIn, int, proveAll, type Try } from './jobs.js';

/** inputs: a JavaScript expression that makes 20,000 inputs near the numbers of the code, given `rnd`. */
type Sample = Try & { inputs: string };
const near = (list: number[], spread: number): string => `[${list.join(',')}][Math.floor(rnd() * ${list.length})] + Math.floor(rnd() * ${2 * spread + 1}) - ${spread}`;
const many = (fields: string): string => `Array.from({ length: 20000 }, () => (${fields}))`;
const V = (body: string): string => body.replace(/=> ([^;]+);/g, "return { outcome: 'value', value: $1 };");

export const SAMPLES: Record<string, Sample> = {
  table: {
    code: "const LEVELS = [{ level: 1, at: 3 }, { level: 2, at: 7 }, { level: 3, at: 15 }] as const;\nexport function f(input: any): any { let level = 0; for (const l of LEVELS) if (input.n >= l.at) level = l.level; return level; }",
    reference: V('if (input.n < 3) { => 0; } if (input.n < 7) { => 1; } if (input.n < 15) { => 2; } => 3;'),
    gens: { n: int(0, 1_000_000) }, inputs: many(`{ n: Math.max(0, ${near([0, 3, 7, 15, 500], 3)}) }`),
  },
  swipe: {
    code: "const MIN = 12;\nexport function f({ dx, dy, side }: any): any { const ax = Math.abs(dx); const ay = Math.abs(dy); const toward = side === 'right' ? dx <= -MIN : dx >= MIN; if (toward && ax > ay) return 'lift'; if (ay > MIN && ay >= ax) return 'scroll'; return 'wait'; }",
    reference: V("const inward = input.side === 'right' ? 0 - input.dx : input.dx; const ay = Math.abs(input.dy); if (inward >= 12 && inward > ay) { => 'lift'; } if (ay > 12 && ay >= Math.abs(input.dx)) { => 'scroll'; } => 'wait';"),
    gens: { dx: int(-5000, 5000), dy: int(-5000, 5000), side: { type: 'enum', values: ['left', 'right'] } }, inputs: many(`{ dx: ${near([-12, 0, 12], 3)}, dy: ${near([-12, 0, 12], 3)}, side: rnd() < 0.5 ? 'left' : 'right' }`),
  },
  box: {
    code: 'export function f({ p, r }: any): any { if (!r) return false; return p.x >= r.left && p.x <= r.left + r.width && p.y >= r.top && p.y <= r.top + r.height; }',
    reference: V('if (input.r === null) { => false; } const x = input.p.x - input.r.left; const y = input.p.y - input.r.top; => 0 <= x && x <= input.r.width && 0 <= y && y <= input.r.height;'),
    gens: {
      p: { type: 'object', fields: { x: int(-500, 500), y: int(-500, 500) } },
      r: { type: 'enum', values: [null, { left: -20, top: 10, width: 40, height: 7 }, { left: 0, top: 0, width: 0, height: 3 }] },
    },
    inputs: many(`{ p: { x: ${near([-20, 0, 20], 2)}, y: ${near([0, 3, 10, 17], 2)} }, r: [null, { left: -20, top: 10, width: 40, height: 7 }, { left: 0, top: 0, width: 0, height: 3 }][Math.floor(rnd() * 3)] }`),
  },
  angle: {
    code: 'export function f({ t }: any): any { const a = ((((t + 180) % 360) + 360) % 360) - 180; return a >= -70 && a <= 70; }',
    reference: V('const a = Math.abs(input.t % 360); => a <= 70 || a >= 290;'),
    gens: { t: int(-100_000, 100_000) }, inputs: many(`{ t: ${near([-790, -430, -360, -290, -180, -70, 0, 70, 180, 290, 430, 650], 3)} }`),
  },
  market: {
    code: "export function f({ m, lang }: any): any { if (m === 'vn' || m === 'us' || m === 'gb') return m; if (m) return 'us'; return lang === 'vi' ? 'vn' : 'us'; }",
    reference: V("if (input.m === null || input.m === '') { => input.lang === 'vi' ? 'vn' : 'us'; } if (input.m === 'vn') { => 'vn'; } if (input.m === 'gb') { => 'gb'; } => 'us';"),
    gens: { m: { type: 'enum', values: ['vn', 'us', 'gb', '', 'fr', 'zz', null] }, lang: { type: 'enum', values: ['vi', 'en', 'zz'] } },
    inputs: many("{ m: ['vn', 'us', 'gb', '', 'fr', 'zz', null][Math.floor(rnd() * 7)], lang: ['vi', 'en', 'zz'][Math.floor(rnd() * 3)] }"),
  },
  access: {
    code: "export function f({ status, admin }: any): any { switch (status) { case 'live': case 'demo': return true; case 'new': return admin; default: return false; } }",
    reference: V("if (input.status === 'new') { => input.admin; } => input.status === 'live' || input.status === 'demo';"),
    gens: { status: { type: 'enum', values: ['live', 'demo', 'new', 'off', 'zz'] }, admin: { type: 'boolean' } },
    inputs: many("{ status: ['live', 'demo', 'new', 'off', 'zz'][Math.floor(rnd() * 5)], admin: rnd() < 0.5 }"),
  },
  cart: {
    code: 'export function f({ lines }: any): any { let total = 0; let ask = false; for (const { price, qty } of lines) { if (price === 0) ask = true; else total += price * qty; } return { total, ask }; }',
    reference: V('let total = 0; let ask = false; for (const l of input.lines) { total = total + l.qty * l.price; if (l.price === 0) { ask = true; } } => { total: total, ask: ask };'),
    gens: { lines: { type: 'array', maxItems: 2, items: { type: 'object', fields: { price: int(0, 1_000_000), qty: int(1, 20) } } } },
    inputs: many(`{ lines: Array.from({ length: Math.floor(rnd() * 3) }, () => ({ price: Math.max(0, ${near([0, 5, 900], 2)}), qty: 1 + Math.floor(rnd() * 20) })) }`),
  },
  closing: {
    code: "const END = Date.UTC(2026, 11, 31, 17);\nexport function f({ name, now }: any): any { return now >= END ? 'closed' : name === '' ? 'empty' : null; }",
    reference: V("if (input.now >= 1798736400000) { => 'closed'; } if (input.name.length === 0) { => 'empty'; } => null;"),
    gens: { name: { type: 'string', maxLength: 5 }, now: int(0, 4_000_000_000_000) },
    inputs: many(`{ name: ['', 'a', 'zz'][Math.floor(rnd() * 3)], now: ${near([1798736400000, 1798732800000, 1798740000000, 1798650000000, 1830272400000, 1796058000000], 2)} }`),
  },
};

const K = ts.SyntaxKind;
const SWAP = new Map<ts.SyntaxKind, string>([
  [K.LessThanToken, '<='], [K.LessThanEqualsToken, '<'], [K.GreaterThanToken, '>='], [K.GreaterThanEqualsToken, '>'], [K.PlusToken, '-'], [K.MinusToken, '+'], [K.AsteriskToken, '+'],
  [K.PlusEqualsToken, '-='], [K.EqualsEqualsEqualsToken, '!=='], [K.ExclamationEqualsEqualsToken, '==='], [K.AmpersandAmpersandToken, '||'], [K.BarBarToken, '&&'],
]);
/** Every copy of the code with one operator, number, text, yes/no or min/max changed. */
function planted(source: string): string[] {
  const sf = ts.createSourceFile('f.ts', source, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const put = (n: ts.Node, text: string): void => void out.push(source.slice(0, n.getStart(sf)) + text + source.slice(n.end));
  const walk = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return;
    if (ts.isBinaryExpression(n) && SWAP.has(n.operatorToken.kind)) put(n.operatorToken, SWAP.get(n.operatorToken.kind)!);
    if (ts.isNumericLiteral(n)) put(n, String(Number(n.text) + 1));
    if (n.kind === K.TrueKeyword) put(n, 'false');
    if (n.kind === K.FalseKeyword) put(n, 'true');
    if (ts.isStringLiteral(n)) put(n, "'zz'");
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

/** Every planted mistake is found with an input that shows it in Node, or 20,000 inputs show no difference either. */
export function checkMistakes(names: string[]): void {
  describe.each(names)('planted mistakes in %s', (name) => {
    it('are found, or change nothing', async () => {
      const sample = SAMPLES[name]!;
      const tries = Object.fromEntries([['none', sample], ...planted(sample.code).map((code, i) => [`m${i}`, { ...sample, code }] as const)]);
      const got = await proveAll(tries);
      expect(got.get('none')).toMatchObject({ result: 'proved' });
      const real = differIn(Object.fromEntries(Object.entries(tries).map(([id, t]) => {
        const r = got.get(id)!;
        return [id, { ...t, inputs: r.result === 'wrong' ? `[${JSON.stringify(r.input)}]` : sample.inputs }];
      })));
      let found = 0;
      for (const [id, r] of got) {
        const code = tries[id]!.code;
        expect(r.result, `${code}\n${JSON.stringify(r)}`).not.toBe('unproved');
        expect(real[id], `${r.result}: ${code}\n${JSON.stringify(r)}`).toHaveLength(r.result === 'wrong' ? 1 : 0);
        if (r.result === 'wrong') found++;
      }
      expect(found).toBeGreaterThan(got.size / 2);
    }, 180_000);
  });
}
