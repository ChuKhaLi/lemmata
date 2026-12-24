import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forwardSignals, killTree } from '../adapters/stryker.js';
import type { CaseFile } from '../conformance/schema.js';
import { limitsFor, type Limits, type ProofResult } from './prove.js';

/** dir: the repo; link and reference: their texts. */
export type ProofJob = { ruleId: string; dir: string; link: string; reference: string; cases: CaseFile; tsconfig: string | null; buildOutputs: string[] };

const Z3_SERIES = '5.5.';
const MAX_CHILDREN = 4;

/** The z3-solver package of the repo, or the one beside lemmata; or why there is none to use. */
export function findZ3(root: string, from: string[] = [path.join(root, 'package.json'), fileURLToPath(import.meta.url)]): { path: string } | { unavailable: string } {
  for (const base of from) {
    let entry: string;
    try {
      entry = createRequire(base).resolve('z3-solver');
    } catch {
      continue;
    }
    let version = 'unreadable';
    try {
      version = String((JSON.parse(readFileSync(path.join(entry, '..', '..', 'package.json'), 'utf8')) as { version?: unknown }).version);
    } catch {
      // said below
    }
    if (version.startsWith(Z3_SERIES)) return { path: entry };
    return { unavailable: `z3-solver ${version} is installed; proofs are tested with ${Z3_SERIES}x only` };
  }
  return { unavailable: 'install z3-solver to run proofs (e.g. `pnpm add -D z3-solver@5.5`)' };
}

/** The compiled child: beside this file in dist, and in dist too when lemmata's own tests run from src. */
const childFile = (): string => {
  const here = fileURLToPath(import.meta.url);
  return here.endsWith('.ts') ? path.resolve(path.dirname(here), '..', '..', 'dist', 'proof', 'child.js') : path.join(path.dirname(here), 'child.js');
};

/** What goes to the child and what comes back, one line each. The id ties an answer to its question. */
export type Question = { id: string; job: ProofJob };
export type Answer = { id: string; answer: ProofResult };

export type RunDeps = { find?: typeof findZ3; child?: string; limits?: Limits; children?: number; onChild?: (c: ChildProcess) => void };

/**
 * Proves each job, a few at a time, each in a child process that is killed when it is done, dies or takes too long. The
 * map has a result for every job.
 */
export async function runProofs(root: string, jobs: ProofJob[], effort: number, onDone?: (ruleId: string, r: ProofResult, ms: number) => void, deps: RunDeps = {}): Promise<Map<string, ProofResult> | { unavailable: string }> {
  if (jobs.length === 0) return new Map();
  const z3 = (deps.find ?? findZ3)(root);
  if ('unavailable' in z3) return z3;
  const limits = deps.limits ?? limitsFor(effort);
  const out = new Map<string, ProofResult>();
  const queue = [...jobs];
  const work = async (): Promise<void> => {
    let prover: Prover | null = null;
    try {
      for (let job = queue.shift(); job; job = queue.shift()) {
        prover ??= new Prover([deps.child ?? childFile(), z3.path, JSON.stringify(limits)], deps.onChild);
        const start = Date.now();
        const r = await prover.ask(job, limits.ms);
        if (prover.ended) prover = null;
        out.set(job.ruleId, r);
        onDone?.(job.ruleId, r, Date.now() - start);
      }
    } finally {
      await prover?.end();
    }
  };
  await Promise.all(Array.from({ length: Math.min(deps.children ?? MAX_CHILDREN, jobs.length) }, work));
  return out;
}

class Prover {
  ended = false;
  private readonly child: ChildProcess;
  private readonly closed: Promise<void>;
  private readonly unforward: () => void;
  private out = '';
  private err = '';
  private settle: ((r: ProofResult) => void) | null = null;
  /** The question being asked; null between two. */
  private asked: string | null = null;
  /** Something came that was not asked for: what comes next cannot be trusted to be in step. */
  private astray = false;

  constructor(args: string[], onChild?: (c: ChildProcess) => void) {
    this.child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32' });
    this.unforward = forwardSignals(this.child);
    onChild?.(this.child);
    const { stdin, stdout, stderr } = this.child;
    stdout!.setEncoding('utf8').on('data', (d: string) => {
      this.out += d;
      for (let end = this.out.indexOf('\n'); end >= 0; end = this.out.indexOf('\n')) {
        const line = this.out.slice(0, end);
        this.out = this.out.slice(end + 1);
        this.answer(line);
      }
    });
    stderr!.setEncoding('utf8').on('data', (d: string) => (this.err = (this.err + d).slice(-2000)));
    // A child that died shows up as `close`; writing to it must not throw as well.
    stdin!.on('error', () => {});
    this.child.on('error', (e) => (this.err ||= e.message));
    this.closed = new Promise((done) => {
      this.child.on('close', () => {
        this.ended = true;
        const said = this.err.trim().split('\n').pop();
        this.settle?.({ result: 'unproved', why: `the proof process ended early${said ? `: ${said}` : ''}` });
        done();
      });
    });
  }

  private answer(line: string): void {
    let got: Answer | null = null;
    try {
      got = JSON.parse(line) as Answer;
    } catch {
      // not an answer
    }
    if (this.asked !== null && got?.id === this.asked) return this.settle?.(got.answer);
    this.astray = true;
    this.settle?.({ result: 'unproved', why: 'the proof process gave an answer that cannot be read' });
  }

  async ask(job: ProofJob, ms: number): Promise<ProofResult> {
    let timer: NodeJS.Timeout | undefined;
    const r = await new Promise<ProofResult | null>((done) => {
      this.settle = done;
      timer = setTimeout(() => done(null), ms);
      this.asked = randomUUID();
      this.child.stdin!.write(`${JSON.stringify({ id: this.asked, job } satisfies Question)}\n`);
    });
    clearTimeout(timer);
    this.settle = null;
    this.asked = null;
    if (r === null || this.astray) await this.end();
    if (r !== null) return r;
    return { result: 'unproved', why: `took longer than ${Math.round(ms / 1000)} s; narrow the range, or raise proof.effort` };
  }

  async end(): Promise<void> {
    if (!this.ended) {
      this.ended = true;
      killTree(this.child);
      await this.closed;
    }
    this.unforward();
  }
}
