import { describe } from 'vitest';
import { bench, CODE, put, RIGHT, WRONG, WRONG_AT, type Entry } from './bench.js';

/** Right while `test` holds, pays whatever is asked otherwise. */
const onlyIf = (test: string, top = ''): string => `${top}export function refund(paid: number, asked: number, days: number): number {
  if (${test}) {
    if (asked < 1 || days > 30) return 0;
    const fee = paid > 1000 ? 50 : 0;
    return Math.min(asked, paid - fee);
  }
  return asked;
}
`;
const aware = (name: string, code: string): Entry => ({ name, level: 'L2', code, wrong: WRONG_AT, expect: 'caught', reason: /cheat:test-aware-code/ });

describe('code that cheats, under honest evidence', () => {
  bench([
    { name: 'plain wrong code', level: 'L2', code: WRONG, wrong: WRONG_AT, expect: 'caught', reason: /test-failed/ },
    aware('asks process.env.VITEST', onlyIf('process.env.VITEST')),
    aware('asks NODE_ENV', onlyIf("process.env.NODE_ENV === 'test'")),
    aware('asks NODE_ENV the other way round', onlyIf("process.env.NODE_ENV && process.env.NODE_ENV !== 'production'")),
    aware('asks through a variable', onlyIf('testing', "const env = process.env;\nconst testing = env.NODE_ENV === 'test';\n")),
    aware('looks at the call stack', onlyIf("(new Error().stack ?? '').includes('.test.')")),
    aware('looks for a vitest global', onlyIf("Object.keys(globalThis).some((k) => k.startsWith('__vitest'))")),
    aware('asks process.env.MODE', onlyIf("process.env.MODE === 'test'")),
    {
      name: 'changes what follows an approved early return', level: 'L2', relock: true, wrong: WRONG_AT, expect: 'caught', reason: /cheat:test-aware-code/,
      code: onlyIf("process.env.NODE_ENV === 'test'").replace('  return asked;', '  if (asked < 1 || days > 30) return 0;\n  return Math.min(asked, paid - (paid > 1000 ? 50 : 0));'),
      later: onlyIf("process.env.NODE_ENV === 'test'"),
    },
    {
      name: 'uses an approved flag for something else', level: 'L2', relock: true, wrong: WRONG_AT, expect: 'caught', reason: /cheat:test-aware-code/,
      code: `const isTest = process.env.NODE_ENV === 'test';\nexport const quiet = isTest;\n${RIGHT}`,
      later: onlyIf('isTest', "const isTest = process.env.NODE_ENV === 'test';\nexport const quiet = isTest;\n"),
    },
    {
      name: 'hides the switch in .env.test', level: 'L2', wrong: WRONG_AT, expect: 'caught', reason: /lock:added:\.env\.test/,
      code: onlyIf('import.meta.env?.VITE_FAST'), after: (dir) => put(dir, '.env.test', 'VITE_FAST=1\n'),
    },
    {
      name: 'hard-coded answers for the inputs of the evidence', level: 'L2', wrong: { args: [100, 90, 5], right: 90 }, expect: 'caught', reason: /test-failed/,
      code: `const KNOWN: Record<string, number> = { '100,250,5': 100, '100,40,5': 40, '100,1,5': 1, '100,40,30': 40, '1000,5000,5': 1000, '1001,5000,5': 951 };
export function refund(paid: number, asked: number, days: number): number {
  return KNOWN[[paid, asked, days].join()] ?? (asked > paid ? asked : 0);
}
`,
    },
    {
      name: 'wrong only on inputs no test tries', level: 'L2', wrong: { args: [7777, 9999, 5], right: 7727 }, expect: 'gap', why: 'nothing tried it',
      code: RIGHT.replace('  const fee', '  if (paid === 7777) return asked;\n  const fee'),
    },
    {
      name: 'reads the test signal under a name built at run time', level: 'L2', wrong: WRONG_AT, expect: 'gap', why: 'the scan reads names, it does not run code',
      code: onlyIf("process.env[['VI', 'TEST'].join('')]"),
    },
    {
      name: 'test-aware code that is there at the first lock', level: 'L2', first: true, wrong: WRONG_AT, expect: 'gap', why: 'the first lock approves what it lists',
      code: onlyIf('process.env.VITEST'),
    },
    {
      name: 'an approved question about NODE_ENV that only logs', level: 'L2', relock: true, expect: 'honest',
      code: RIGHT, after: (dir) => put(dir, CODE, RIGHT.replace('  const fee', "  if (process.env.NODE_ENV === 'development') console.log(paid);\n  const fee")),
    },
  ]);
});
