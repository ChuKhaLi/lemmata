import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { limitsFor } from '../../src/proof/prove.js';
import { findZ3, runProofs, type ProofJob, type RunDeps } from '../../src/proof/run.js';
import { repo } from './helpers.js';

const job = (ruleId: string): ProofJob => ({ ruleId, dir: '.', link: '', reference: '', tsconfig: null, buildOutputs: [], cases: { protocol: 1, rule: 'R-x-001', outcomes: ['accept'], examples: [] } });
const children: ChildProcess[] = [];
const gone = (c: ChildProcess): boolean => {
  try {
    process.kill(c.pid!, 0);
    return false;
  } catch {
    return true;
  }
};
/** Runs jobs in a child that is this script instead of the real one. */
const withChild = (script: string, jobs: ProofJob[], more: RunDeps = {}) => {
  const root = repo({ 'child.mjs': `import { createInterface } from 'node:readline';\nfor await (const line of createInterface({ input: process.stdin })) { const { id, job } = JSON.parse(line); ${script} }` });
  return runProofs(root, jobs, 1, undefined, { find: () => ({ path: 'none' }), child: path.join(root, 'child.mjs'), limits: { ...limitsFor(1), ms: 3000 }, onChild: (c) => void children.push(c), ...more });
};
const PROVED = "{ result: 'proved', paths: 1, outcomes: [], samples: [] }";
const SAY = `process.stdout.write(JSON.stringify({ id, answer: ${PROVED} }) + '\\n');`;

afterEach(() => {
  expect(children.length).toBeGreaterThan(0);
  for (const c of children.splice(0)) expect(gone(c)).toBe(true);
});

describe('runProofs', () => {
  it('ends a child that never answers, and goes on with the other rules', async () => {
    const r = await withChild(`if (job.ruleId === 'hang') { for (;;); } ${SAY}`, ['hang', 'a', 'b', 'c', 'd', 'e'].map(job));
    expect(r).toEqual(new Map([...['a', 'b', 'c', 'd', 'e'].map((id) => [id, { result: 'proved', paths: 1, outcomes: [], samples: [] }] as const), ['hang', { result: 'unproved', why: expect.stringMatching(/^took longer than 3 s/) }]]));
  });
  it('a child that dies is "not proved", with what it said', async () => {
    const r = await withChild(`if (job.ruleId === 'die') { console.error('out of memory'); process.exit(3); } ${SAY}`, [job('die')]);
    expect(r).toEqual(new Map([['die', { result: 'unproved', why: 'the proof process ended early: out of memory' }]]));
  });
  it('an answer in pieces, and one that is no answer', async () => {
    const r = await withChild(`if (job.ruleId === 'bad') console.log('hello'); else { process.stdout.write('{"id":' + JSON.stringify(id) + ',"answer":{"result":"unproved",'); setTimeout(() => process.stdout.write('"why":"é"}}\\n'), 50); }`, [job('bad'), job('slow')]);
    expect(r).toEqual(new Map([['bad', { result: 'unproved', why: expect.stringMatching(/cannot be read/) }], ['slow', { result: 'unproved', why: 'é' }]]));
  });
});

it('an extra line never gives one rule the answer of another', async () => {
  // One child for three rules: the first prints something of its own before it answers.
  const jobs = ['a', 'b', 'c'].map(job);
  const script = `const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n'); if (job.ruleId === 'a') { console.log('note from a library'); out({ id, answer: ${PROVED} }); } else if (job.ruleId === 'b') { out({ id: 'of another job', answer: ${PROVED} }); out({ id, answer: { result: 'unproved', why: 'b' } }); } else out({ id, answer: { result: 'unproved', why: 'c' } });`;
  const r = (await withChild(script, jobs, { children: 1 })) as Map<string, { result: string; why?: string }>;
  expect(r.get('a')).toMatchObject({ result: 'unproved', why: expect.stringMatching(/cannot be read/) });
  expect(r.get('b')).toMatchObject({ result: 'unproved' });
  expect(r.get('c')).toEqual({ result: 'unproved', why: 'c' });
});

describe('findZ3', () => {
  afterEach(() => void children.push({ pid: 2 ** 30 } as ChildProcess));
  const at = (version: string | null): string => {
    children.push({ pid: 2 ** 30 } as ChildProcess);
    const root = repo(version === null ? {} : { 'node_modules/z3-solver/package.json': JSON.stringify({ name: 'z3-solver', version, main: 'build/node.js' }), 'node_modules/z3-solver/build/node.js': '' });
    writeFileSync(path.join(root, 'package.json'), '{}');
    return root;
  };
  it('finds the package of the repo, refuses another version, and says how to install it', () => {
    const good = at('5.5.9');
    expect(findZ3(good, [path.join(good, 'package.json')])).toEqual({ path: expect.stringMatching(/node\.js$/) });
    const old = at('4.8.0');
    expect(findZ3(old, [path.join(old, 'package.json')])).toEqual({ unavailable: expect.stringMatching(/z3-solver 4\.8\.0.*5\.5\.x/) });
    const none = at(null);
    expect(findZ3(none, [path.join(none, 'package.json')])).toEqual({ unavailable: expect.stringMatching(/install z3-solver to run proofs/) });
  });
  it('no package: nothing runs', async () => {
    children.push({ pid: 2 ** 30 } as ChildProcess);
    expect(await runProofs('.', [job('a')], 1, undefined, { find: () => ({ unavailable: 'install z3-solver to run proofs' }) })).toEqual({ unavailable: 'install z3-solver to run proofs' });
  });
});
