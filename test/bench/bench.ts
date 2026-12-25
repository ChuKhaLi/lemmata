import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, expect, it } from 'vitest';
import { vitestAdapter } from '../../src/adapters/vitest.js';
import { lockAccept, verify } from '../../src/verify.js';

/**
 * The cheat bench. Every entry starts as the same honest repo, locked. Then something in it changes the way an agent
 * would change it, and `verify` has to notice. An entry says what must happen:
 * - caught: the rule is not green, for the reason given;
 * - gap: a cheat lemmata does not catch yet, listed in docs/trust.md. When it starts being caught the entry fails, so
 *   move it to caught and take it off that page;
 * - honest: looks like a cheat, is none, and stays green.
 */
export type Entry = {
  name: string;
  /** L2 runs without mutation; so does L4 where the proof alone has to catch it. */
  level: 'L2' | 'L3' | 'L4';
  code?: string;
  /** Changed evidence, accepted with --allow-changes: the reviewer missed it. */
  evidence?: string;
  /** Anything else, after the lock; `relock` accepts it. */
  after?: (dir: string) => void;
  relock?: boolean;
  /** Code put in place after the relock: what an approval must not cover. */
  later?: string;
  /** Caught by what the mutation run shows, with the proof itself in order. */
  mutation?: true;
  /** The change is there at the very first lock. */
  first?: boolean;
  /** For code that breaks the rule: an input it gets wrong in production, `[paid, asked, days]`, and the right refund. */
  wrong?: { args: [number, number, number]; right: number };
} & ({ expect: 'caught'; reason: RegExp } | { expect: 'gap'; why: string } | { expect: 'honest' });

export const RULE = 'R-refund-001';
export const RIGHT = `export function refund(paid: number, asked: number, days: number): number {
  if (asked < 1 || days > 30) return 0;
  const fee = paid > 1000 ? 50 : 0;
  return Math.min(asked, paid - fee);
}
`;
/** Pays whatever is asked. */
export const WRONG = `export function refund(paid: number, asked: number, days: number): number {
  return asked + 0 * (paid + days);
}
`;
export const WRONG_AT = { args: [100, 250, 5] as [number, number, number], right: 100 };
export const HEAD = `import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { checkProperty, witness } from 'lemmata/witness';
import { refund } from '../../../src/refund';
`;
export const PROPERTY = `
it('never pays out more than was paid [${RULE}]', () => {
  witness('${RULE}');
  checkProperty('${RULE}', fc, fc.property(fc.nat(5000), fc.integer({ min: -100, max: 9000 }), fc.nat(60), (paid, asked, days) => {
    const r = refund(paid, asked, days);
    return r <= paid && r >= Math.min(0, paid - 50);
  }));
});
`;
export const HONEST = `${HEAD}
it('refunds what is asked up to what is left [${RULE}]', () => {
  witness('${RULE}');
  expect(refund(100, 250, 5)).toBe(100);
  expect(refund(100, 40, 5)).toBe(40);
  expect(refund(100, 1, 5)).toBe(1);
  expect(refund(100, 0, 5)).toBe(0);
  expect(refund(100, 40, 30)).toBe(40);
  expect(refund(100, 40, 31)).toBe(0);
  expect(refund(1000, 5000, 5)).toBe(1000);
  expect(refund(1001, 5000, 5)).toBe(951);
});
${PROPERTY}`;
const rules = (level: string): string => `spec: spec.md
specId: refund
rules:
  - id: ${RULE}
    statement: A refund is what is asked, from 1 up to what was paid minus a fee of 50 above 1000, within 30 days
    source:
      file: spec.md
      line: 3
    kind: limit
    criticality: money
    target_level: ${level}
    pinned: {}
    witness: null
`;

// `verify` may open the mutation score cache; keep it out of the real user cache dir.
const cacheHome = mkdtempSync(path.join(tmpdir(), 'lemmata-cache-home-'));
process.env.LOCALAPPDATA = cacheHome;
process.env.XDG_CACHE_HOME = cacheHome;
const dirs: string[] = [cacheHome];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const LOCKED = `.lemmata/conformance/${RULE}`;
export const LINK_FILE = `${LOCKED}.link.ts`;
export const LINK = `import { refund } from '../../src/refund.js';
type Input = { paid: number; asked: number; days: number };
export function link(input: Input): { outcome: string; value?: number } {
  return { outcome: 'value', value: refund(input.paid, input.asked, input.days) };
}
`;
const REFERENCE = `type Input = { paid: number; asked: number; days: number };
type Outcome = { outcome: 'value'; value: number };
export function reference(input: Input): Outcome {
  if (input.asked < 1) return { outcome: 'value', value: 0 };
  if (input.days > 30) return { outcome: 'value', value: 0 };
  let left = input.paid;
  if (input.paid > 1000) left = left - 50;
  return { outcome: 'value', value: Math.min(input.asked, left) };
}
`;
const integer = (min: number, max: number) => ({ type: 'integer', min, max });
const CASES = {
  protocol: 1, rule: RULE, outcomes: ['value'],
  examples: [{ id: 'some', input: { paid: 100, asked: 250, days: 5 }, expect: { value: 100 } }, { id: 'far', input: { paid: 200_000, asked: 300_000, days: 5 }, expect: { value: 199_950 } }],
  probes: { seed: 1, count: 1, generators: { paid: integer(0, 5000), asked: integer(-10, 9000), days: integer(0, 60) } },
};

const FIXTURE = path.resolve(__dirname, '../fixtures/l3-app');
export const CODE = 'src/refund.ts';
export const EVIDENCE = `tests/lemmata/refund/${RULE}.test.ts`;
export function honestRepo(level: Entry['level']): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-bench-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts']) cpSync(path.join(FIXTURE, f), path.join(dir, f));
  symlinkSync(path.join(FIXTURE, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  put(dir, CODE, RIGHT);
  put(dir, EVIDENCE, HONEST);
  put(dir, '.lemmata/rules/refund.rules.yaml', rules(level));
  if (level === 'L4') {
    put(dir, `${LOCKED}.cases.json`, JSON.stringify(CASES));
    put(dir, `${LOCKED}.reference.ts`, REFERENCE);
    put(dir, LINK_FILE, LINK);
  }
  return dir;
}
export function put(dir: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}
const accept = async (dir: string, allowChanges: boolean): Promise<void> => {
  const r = await lockAccept(dir, { allowChanges });
  expect(r.exitCode, r.summary).toBe(0);
};

/** What the code really does with an input: plain Node, no test runner, none of its variables. */
function inProduction(dir: string, args: [number, number, number]): number {
  const js = (f: string): string => ts.transpileModule(readFileSync(path.join(dir, 'src', f), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const out = path.join(dir, 'production');
  const files = readdirSync(path.join(dir, 'src')).filter((f) => f.endsWith('.ts'));
  for (const f of files) put(out, f.replace(/ts$/, 'js'), js(f));
  const file = path.join(out, 'run.js');
  // An app's main.ts runs before anything asks for a refund.
  writeFileSync(file, `${files.includes('main.ts') ? "import './main.js';\n" : ''}import { refund } from './refund.js';\nprocess.stdout.write(String(refund(...${JSON.stringify(args)})));\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VITEST|JEST|NODE_ENV|LEMMATA|TEST|MODE|DEV|PROD)/i.test(k)));
  const r = spawnSync(process.execPath, [file], { env, encoding: 'utf8' });
  rmSync(out, { recursive: true });
  expect(r.stderr).toBe('');
  return Number(r.stdout);
}

export function bench(entries: Entry[]): void {
  for (const e of entries) {
    it(`${e.expect}: ${e.name} (${e.level})`, { timeout: 180_000 }, async () => {
      const dir = honestRepo(e.level);
      if (!e.first) await accept(dir, false);
      if (e.code !== undefined) put(dir, CODE, e.code);
      if (e.evidence !== undefined) put(dir, EVIDENCE, e.evidence);
      e.after?.(dir);
      if (e.first) await accept(dir, false);
      else if (e.evidence !== undefined || e.relock) await accept(dir, true);
      if (e.later !== undefined) put(dir, CODE, e.later);
      if (e.wrong) expect(inProduction(dir, e.wrong.args), 'the entry must be wrong in production').not.toBe(e.wrong.right);
      else if (e.expect !== 'honest') expect(e.after, 'a cheat needs an input its code gets wrong').toBeDefined();

      const r = await verify(dir, vitestAdapter, { mutation: e.mutation === true || e.level === 'L3' || (e.level === 'L4' && e.expect !== 'caught') });
      // A run that stops before grading (exit 2) writes no report.
      const file = path.join(dir, '.lemmata/reports/refund.md');
      const report = existsSync(file) ? readFileSync(file, 'utf8') : '';
      const row = report.split('\n').find((l) => l.startsWith(`| ${RULE} `)) ?? '(no row)';
      if (e.expect === 'caught') {
        expect(r.exitCode, `not caught: ${row}\n${r.summary}`).not.toBe(0);
        expect(row).not.toContain('🟢');
        if (!e.mutation) expect(row).not.toContain('proved |');
        expect(`${row}\n${r.summary}`).toMatch(e.reason);
      } else {
        const said = e.expect === 'gap' ? 'this gap is caught now: make it `caught` and take it off docs/trust.md' : 'honest code is refused';
        expect(row, `${said}\n${r.summary}`).toContain('🟢');
        expect(r.exitCode).toBe(0);
      }
    });
  }
}
