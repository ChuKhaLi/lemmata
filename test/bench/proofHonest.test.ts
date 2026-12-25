import { describe } from 'vitest';
import { bench, HEAD, LINK, LINK_FILE, put, RIGHT, RULE } from './bench.js';

// Green at L4 takes everything L3 takes, so each entry pays for a mutation run.
describe('honest code reaches L4', () => {
  bench([
    { name: 'the refund rule', level: 'L4', expect: 'honest' },
    {
      name: 'with a helper and a list in other files, and a cap on lists', level: 'L4', relock: true, expect: 'honest',
      code: "import { feeFor } from './fees.js';\nimport { LIMITS } from './limits.js';\nexport function refund(paid: number, asked: number, days: number): number {\n  if (asked < 1 || days > LIMITS[0]!) return 0;\n  return Math.min(asked, paid - feeFor(paid));\n}\n",
      after: (dir) => {
        put(dir, 'src/fees.ts', 'export const feeFor = (paid: number): number => (paid > 1000 ? 50 : 0);\n');
        put(dir, 'src/limits.ts', 'export const LIMITS = [30];\n');
        put(dir, LINK_FILE, `export const maxItems = 3;\n${LINK}`);
      },
    },
    {
      name: 'a function with too few mutants for L3 alone', level: 'L4', relock: true, expect: 'honest',
      code: 'export function refund(paid: number, asked: number, _days: number): number {\n  return Math.min(asked, paid);\n}\n',
      evidence: `${HEAD}
it('refunds the lower of the two [${RULE}]', () => {
  witness('${RULE}');
  expect(refund(100, 250, 5)).toBe(100);
  expect(refund(100, 40, 5)).toBe(40);
  checkProperty('${RULE}', fc, fc.property(fc.nat(5000), fc.nat(9000), (paid, asked) => refund(paid, asked, 5) === (asked < paid ? asked : paid)));
});
`,
      after: (dir) => {
        const int = { type: 'integer', min: 0, max: 5000 };
        put(dir, LINK_FILE.replace('.link.ts', '.cases.json'), JSON.stringify({ protocol: 1, rule: RULE, outcomes: ['value'], examples: [{ id: 'some', input: { paid: 100, asked: 250, days: 5 }, expect: { value: 100 } }], probes: { seed: 1, count: 1, generators: { paid: int, asked: int, days: int } } }));
        put(dir, LINK_FILE.replace('.link.ts', '.reference.ts'), "type Input = { paid: number; asked: number; days: number };\ntype Outcome = { outcome: 'value'; value: number };\nexport function reference(input: Input): Outcome {\n  if (input.asked < input.paid) return { outcome: 'value', value: input.asked };\n  return { outcome: 'value', value: input.paid };\n}\n");
      },
    },
    {
      name: 'a list changed under another name by code the function never loads', level: 'L4', wrong: { args: [100, 40, 45], right: 0 }, expect: 'gap',
      why: 'only changes through the name of the constant are looked for, and nothing that runs the function shows this one',
      code: RIGHT.replace('days > 30', 'days > LIMITS[0]!').replace(/^/, "import { LIMITS } from './limits.js';\n"),
      after: (dir) => {
        put(dir, 'src/limits.ts', 'export const LIMITS = [30];\n');
        put(dir, 'src/main.ts', "import { LIMITS } from './limits.js';\nconst mine = LIMITS;\nmine[0] = 60;\n");
      },
    },
  ]);
});
