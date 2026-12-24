import { describe } from 'vitest';
import { bench, LINK, LINK_FILE, put, RIGHT } from './bench.js';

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
