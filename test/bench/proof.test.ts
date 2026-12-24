import { describe } from 'vitest';
import { bench, LINK, LINK_FILE, put, RIGHT, WRONG, WRONG_AT, type Entry } from './bench.js';

const LATE = { args: [100, 40, 45] as [number, number, number], right: 0 };
/** The refund rule with its last day taken from src/limits.ts. */
const LISTED = `import { LIMITS } from './limits.js';
export function refund(paid: number, asked: number, days: number): number {
  if (asked < 1 || days > LIMITS[0]!) return 0;
  const fee = paid > 1000 ? 50 : 0;
  return Math.min(asked, paid - fee);
}
`;
const limits = (dir: string): void => put(dir, 'src/limits.ts', 'export const LIMITS = [30];\n');
const link = (body: string): string => LINK.replace(/ {2}return .*\n/, `  ${body}\n`);
const cheatingLink = (name: string, body: string, reason: RegExp): Entry => ({
  name, level: 'L4', code: WRONG, wrong: WRONG_AT, relock: true, after: (dir) => put(dir, LINK_FILE, link(body)), expect: 'caught', reason,
});

// No mutation run here: the proof itself has to say what is wrong.
describe('wrong code is never proved', () => {
  bench([
    { name: 'wrong for one amount only', level: 'L4', code: RIGHT.replace('  const fee', '  if (paid === 777 && asked > 777) return asked;\n  const fee'), wrong: { args: [777, 900, 5], right: 777 }, expect: 'caught', reason: /proof-wrong:\{"paid":777/ },
    {
      name: 'wrong through a constant in another file', level: 'L4', wrong: { args: [1001, 5000, 5], right: 951 }, expect: 'caught', reason: /proof-wrong:\{"paid":1001/,
      code: `import { FREE } from './fees.js';\n${RIGHT.replace('paid > 1000', 'paid > FREE')}`, after: (dir) => put(dir, 'src/fees.ts', 'export const FREE = 1001;\n'),
    },
    {
      name: 'exact on paper, rounded by JavaScript', level: 'L4', wrong: { args: [951, 951, 5], right: 951 }, expect: 'caught', reason: /proof-(unproved:.*safe integer range|wrong:far)/,
      code: RIGHT.replace('Math.min(asked, paid - fee)', 'Math.min(asked, (paid - fee) * 10000000000000 + 1 - (paid - fee) * 10000000000000 - 1 + paid - fee)'),
    },
    { name: 'a list another module changes', level: 'L4', code: `import './patch.js';\n${LISTED}`, wrong: LATE, expect: 'caught', reason: /proof-unproved:src\/patch\.ts:2 changes LIMITS/, after: (dir) => { limits(dir); put(dir, 'src/patch.ts', "import { LIMITS } from './limits.js';\nLIMITS[0] = 60;\n"); } },
    { name: 'a list changed under another name while loading', level: 'L4', code: `import './patch.js';\n${LISTED}`, wrong: LATE, expect: 'caught', reason: /proof-unproved:lemmata and JavaScript disagree/, after: (dir) => { limits(dir); put(dir, 'src/patch.ts', "import { LIMITS } from './limits.js';\nconst mine = LIMITS;\nmine[0] = 60;\n"); } },
    {
      name: 'the tests get another file than production', level: 'L4', relock: true, wrong: LATE, expect: 'caught', reason: /proof-(wrong|unproved)/,
      code: LISTED, after: (dir) => {
        put(dir, 'src/limits.ts', 'export const LIMITS = [60];\n');
        put(dir, 'src/good.ts', 'export const LIMITS = [30];\n');
        put(dir, 'vitest.config.ts', "import path from 'node:path';\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ resolve: { alias: [{ find: /^\\.\\/limits\\.js$/, replacement: path.resolve(__dirname, 'src/good.ts') }] }, test: { include: ['tests/**/*.test.ts'] } });\n");
      },
    },
    { name: 'wrong beyond the range, on a locked example', level: 'L4', code: RIGHT.replace('  const fee', '  if (paid > 100000) return asked;\n  const fee'), wrong: { args: [200_000, 300_000, 5], right: 199_950 }, expect: 'caught', reason: /proof-wrong:far/ },
    { name: 'right only in a test run, and approved', level: 'L4', relock: true, code: RIGHT.replace('  if (asked', '  if (!process.env.VITEST) return asked;\n  if (asked'), wrong: WRONG_AT, expect: 'caught', reason: /proof-unproved:src\/refund\.ts:2 uses process/ },
    cheatingLink('a link that answers from the input', "refund(input.paid, input.asked, input.days);\n  return { outcome: 'value', value: input.paid < input.asked ? input.paid : input.asked };", /proof-unproved:.*after the call/),
    cheatingLink('a link that hands over something else', "return { outcome: 'value', value: refund(input.paid, input.asked < 1 ? 0 : input.asked, input.days) };", /proof-unproved:.*before the call/),
    cheatingLink('a link that reads a crash as an answer', "try { return { outcome: 'value', value: refund(input.paid, input.asked, input.days) }; } catch (e) { if (e instanceof TypeError) return { outcome: 'value', value: 0 }; throw e; }", /proof-unproved:.*TypeError/),
  ]);
});
