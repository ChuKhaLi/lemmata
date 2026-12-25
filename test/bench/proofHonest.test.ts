import { describe } from 'vitest';
import { bench, HEAD, LINK, LINK_FILE, put, RIGHT, RULE } from './bench.js';

/** The refund rule cut down to one line, with a locked range, reference and evidence to match. */
const small = (dir: string): void => {
  const int = { type: 'integer', min: 0, max: 5000 };
  put(dir, LINK_FILE.replace('.link.ts', '.cases.json'), JSON.stringify({ protocol: 1, rule: RULE, outcomes: ['value'], examples: [{ id: 'some', input: { paid: 100, asked: 250, days: 5 }, expect: { value: 100 } }], probes: { seed: 1, count: 1, generators: { paid: int, asked: int, days: int } } }));
  put(dir, LINK_FILE.replace('.link.ts', '.reference.ts'), "type Input = { paid: number; asked: number; days: number };\ntype Outcome = { outcome: 'value'; value: number };\nexport function reference(input: Input): Outcome {\n  if (input.asked < input.paid) return { outcome: 'value', value: input.asked };\n  return { outcome: 'value', value: input.paid };\n}\n");
};
const SMALL = 'export function refund(paid: number, asked: number, _days: number): number {\n  return Math.min(asked, paid);\n}\n';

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
      code: SMALL,
      evidence: `${HEAD}
it('refunds the lower of the two [${RULE}]', () => {
  witness('${RULE}');
  expect(refund(100, 250, 5)).toBe(100);
  expect(refund(100, 40, 5)).toBe(40);
  checkProperty('${RULE}', fc, fc.property(fc.nat(5000), fc.nat(9000), (paid, asked) => refund(paid, asked, 5) === (asked < paid ? asked : paid)));
});
`,
      after: small,
    },
    {
      name: 'the tests of a proved function check another one', level: 'L4', relock: true, mutation: true, expect: 'caught', reason: /mutation-too-few-mutants/,
      code: `${SMALL}export function label(n: number): number {\n  return n + 1;\n}\n`,
      evidence: `${HEAD.replace('{ refund }', '{ label }')}
it('labels [${RULE}]', () => {
  witness('${RULE}');
  expect(label(1)).toBe(2);
  checkProperty('${RULE}', fc, fc.property(fc.nat(50), (n) => label(n) === n + 1));
});
`,
      after: small,
    },
    {
      name: 'the tests check an object member of the same name', level: 'L4', relock: true, mutation: true, expect: 'caught', reason: /mutation-too-few-mutants/,
      code: `${SMALL}export const labels = {\n  refund: (n: number): number => {\n    return n + 1;\n  },\n};\n`,
      evidence: `${HEAD.replace('{ refund }', '{ labels }')}
it('labels [${RULE}]', () => {
  witness('${RULE}');
  expect(labels.refund(1)).toBe(2);
  checkProperty('${RULE}', fc, fc.property(fc.nat(50), (n) => labels.refund(n) === n + 1));
});
`,
      after: small,
    },
    {
      name: 'the mutants the tests miss are switched off by a comment', level: 'L4', relock: true, mutation: true, expect: 'caught', reason: /mutation-too-few-mutants/,
      code: `// Stryker disable StringLiteral\n${SMALL}`,
      evidence: `${HEAD}
it('refunds the lower of the two [${RULE}]', () => {
  witness('${RULE}');
  expect(refund(100, 250, 5)).toBe(100);
  checkProperty('${RULE}', fc, fc.property(fc.nat(5000), fc.nat(9000), (paid, asked) => refund(paid, asked, 5) === Math.min(asked, paid)));
});
`,
      after: small,
    },
    {
      name: 'guards hidden from Stryker inside type assertions', level: 'L4', relock: true, mutation: true, expect: 'caught', reason: /mutation-too-few-mutants/,
      code: 'export function refund(paid: number, asked: number, _days: number): number {\n  if ((asked < paid) as boolean) return asked;\n  return paid;\n}\n',
      evidence: `${HEAD}
it('refunds the lower of the two [${RULE}]', () => {
  witness('${RULE}');
  expect(refund(100, 250, 5)).toBe(100);
  checkProperty('${RULE}', fc, fc.property(fc.nat(5000), (paid) => refund(paid, 6000, 5) === paid));
});
`,
      after: small,
    },
    {
      name: 'the deciding code is in a file that gets no mutants', level: 'L4', relock: true, mutation: true, expect: 'caught', reason: /mutation-too-few-mutants/,
      code: "import { lower } from './lower.js';\nexport function refund(paid: number, asked: number, _days: number): number {\n  return lower(paid, asked);\n}\n",
      evidence: `${HEAD}
it('refunds the lower of the two [${RULE}]', () => {
  witness('${RULE}');
  expect(refund(100, 250, 5)).toBe(100);
  checkProperty('${RULE}', fc, fc.property(fc.nat(5000), (paid) => refund(paid, 6000, 5) === paid));
});
`,
      after: (dir) => {
        small(dir);
        put(dir, 'src/lower.ts', 'export function lower(a: number, b: number): number {\n  if (b < a) return b;\n  return a;\n}\n');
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
