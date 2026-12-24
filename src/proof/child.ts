import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import type { init as Init } from 'z3-solver';
import { parseReference } from '../reference/parse.js';
import { linkRel } from './link.js';
import { prove, type Limits, type ProofResult } from './prove.js';
import { problemText, readLink, referenceCode } from './read.js';
import type { ProofJob } from './run.js';
import { z3Solver } from './z3.js';

/**
 * One process that proves: argv holds the path of the z3-solver package and the limits, each line of stdin is a job and
 * is answered with one line. The parent ends it; Z3 would keep it running for ever.
 */
const [, , z3Path, limitsText] = process.argv;
const limits = JSON.parse(limitsText!) as Limits;
const { init } = createRequire(import.meta.url)(z3Path!) as { init: typeof Init };
const api = await init();

async function answer(job: ProofJob): Promise<ProofResult> {
  const read = readLink(job.dir, linkRel(job.ruleId, 'locked'), job.link, { tsconfig: job.tsconfig, buildOutputs: job.buildOutputs });
  if ('problems' in read) return { result: 'unproved', why: read.problems.map(problemText).join('; ') };
  const reference = parseReference(job.reference, { types: false });
  if ('problems' in reference) return { result: 'unproved', why: `the reference cannot be read: ${reference.problems.join('; ')}` };
  return prove(read.code, referenceCode(reference.program), job.cases, z3Solver(api, limits), limits);
}

for await (const line of createInterface({ input: process.stdin })) {
  const job = JSON.parse(line) as ProofJob;
  // A crash in here is lemmata's; it must not read as anything but "not proved".
  const r = await answer(job).catch((e: unknown): ProofResult => ({ result: 'unproved', why: `lemmata failed: ${e instanceof Error ? e.message : String(e)}` }));
  process.stdout.write(`${JSON.stringify(r)}\n`);
}
process.exit(0);
