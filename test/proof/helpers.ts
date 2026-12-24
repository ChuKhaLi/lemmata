import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { problemText, readLink } from '../../src/proof/read.js';
import type { Code } from '../../src/proof/tree.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' } });

/** A repo with these files, removed after the tests of the file. */
export function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-proof-'));
  dirs.push(dir);
  for (const [f, text] of Object.entries({ 'tsconfig.json': TSCONFIG, ...files })) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  return dir;
}

export const LINK_REL = '.lemmata/conformance/R-x-001.link.ts';
export const LINK = `import { refund, NegativeAmount } from '../../src/refund.js';

type Input = { paid: number; asked: number };
type Outcome = { outcome: 'reject:negative' } | { outcome: 'value'; value: number };

export function link(input: Input): Outcome {
  try {
    return { outcome: 'value', value: refund(input.paid, input.asked) };
  } catch (e) {
    if (e instanceof NegativeAmount) return { outcome: 'reject:negative' };
    throw e;
  }
}
`;
/** A link that hands the whole input to `f` of src/f.ts and gives back its value. */
export const PASS = `import { f } from '../../src/f.js';
export function link(input: any): any { return { outcome: 'value', value: f(input) }; }
`;

export const readFrom = (root: string, link: string, buildOutputs: string[] = []) => readLink(root, LINK_REL, link, { tsconfig: null, buildOutputs });
export const linkOf = (files: Record<string, string>, link = LINK) => readFrom(repo(files), link);
/** The reading of `src/f.ts`, which exports `f(input)`. */
export const f = (source: string, more: Record<string, string> = {}) => linkOf({ 'src/f.ts': source, ...more }, PASS);
export const codeOf = (r: ReturnType<typeof readLink>): Code => {
  if ('problems' in r) throw new Error(r.problems.map(problemText).join('\n'));
  return r.code;
};
export const problemsOf = (r: ReturnType<typeof readLink>): string[] => ('problems' in r ? r.problems.map(problemText) : []);
