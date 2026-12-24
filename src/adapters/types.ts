import type { WitnessMode } from '../config.js';
import type { EvidencePermissions } from './permissions.js';
import type { End } from '../proof/execute.js';
import type { GuardRefusal } from '../runtime/guard.js';
import type { LoggedImport } from '../runtime/importLog.js';
import type { WitnessWhy } from './witnessSink.js';

/**
 * A witness call the setup-file sink refused. `caller` is the offending frame's file (repo-relative posix when under
 * the root, else null: unparsable, outside the repo, or not known); `file` the repo-relative test file whose result
 * carried it.
 */
export type WitnessRefusal = { caller: string | null; why: WitnessWhy; file: string };

export type TestOutcome = {
  file: string;
  name: string;
  status: 'pass' | 'fail' | 'skip';
  ruleIds: string[];
  /** First failure message (ANSI stripped, clipped); failing tests only. */
  message?: string;
  /** Failing tests only: true when the test failed on an assertion (AssertionError), false for any other thrown error. */
  assertion?: boolean;
};

export type TypeErrorEntry = { file: string; line: number; message: string };

/**
 * Stryker's first (dry) run: its tests' own time (net) and the rest (overhead: starting the runner, loading test files,
 * their imports, beforeAll and fixtures). Every mutant pays that setup again for each test file that covers it.
 */
export type FirstRun = { mutants: number | null; tests: number; netMs: number; overheadMs: number };

export type Mutant = {
  file: string;
  line: number;
  status: 'Killed' | 'Survived' | 'Timeout' | 'NoCoverage' | 'CompileError' | 'RuntimeError' | 'Ignored';
  /** Test names. */
  coveredBy: string[];
  /** Test names. */
  killedBy: string[];
  /**
   * Start column, end line and column, mutator and replacement: with file and line they tell one mutant from another
   * (Stryker identifies mutants the same way).
   */
  column?: number;
  endLine?: number;
  endColumn?: number;
  mutator?: string;
  replacement?: string;
};

export type RunResult = {
  outcomes: TestOutcome[];
  /** rule id -> repo-relative posix files (requested evidence files only) that called witness(id). */
  witnessed: Map<string, Set<string>>;
  /** Unhandled errors/rejections seen in a failed run (empty when clean). They taint every rule. */
  runErrors: string[];
  /** Files that failed to load (zero assertions); reported per file instead of failing the run. */
  loadFailures: { file: string; message: string }[];
  /** rule id -> caller file (repo-relative posix, requested files only) -> checkProperty runs/skips summed. */
  properties: Map<string, Map<string, { numRuns: number; numSkips: number }>>;
  /** Refusals of the import guard (importer repo-relative when under the root); absent = none. */
  guardRefusals?: GuardRefusal[];
  /** Refusals of the witness sink, deduplicated by (caller, why); absent = none. */
  witnessRefusals?: WitnessRefusal[];
};

/**
 * allowBuiltins: `evidence.allowBuiltins`, added to the builtins `process.getBuiltinModule` hands out during the run.
 * permissions: `evidence.permissions`, what the test processes may do under Node's permission model (absent = defaults).
 * guardRoot: the absolute repo root when `root` is a package inside it; the import guard also allows it and its
 * node_modules.
 */
export type RunOpts = { env?: NodeJS.ProcessEnv; timeoutMs?: number; witness?: WitnessMode; vitestConfig?: string | null; evidenceDir?: string; buildOutputs?: string[]; allowBuiltins?: string[]; permissions?: EvidencePermissions; guardRoot?: string };

/** A link (repo-relative file that exports `link`) and the inputs to run it on. */
export type LinkJob = { ruleId: string; link: string; inputs: unknown[] };
/** ends: per rule, how the link ended on each input. imports: what the runner resolved each import to, paths repo-relative. */
export type LinkRun = { ends: Map<string, { ends: End[] } | { failed: string }>; imports: LoggedImport[] };

export interface LanguageAdapter {
  name: string;
  runTests(root: string, files: string[], opts?: RunOpts): Promise<RunResult>;
  /** Runs the code rules are linked to, for a proof; absent where that is not possible. */
  runLinks?(root: string, jobs: LinkJob[], opts?: RunOpts): Promise<LinkRun>;
  /** vitestConfig: the repo-relative vitest config evidence runs load (verify.vitestConfig; null = detect). */
  /**
   * mutate: repo-relative files, or `file:start-end` line ranges. concurrency / timeoutFactor: Stryker's worker count and
   * per-mutant time limit factor (its defaults when absent; the Timeout re-check sets both). ignore: extra Stryker
   * ignorePatterns (verify.mutationIgnore), added to the built-in ones.
   */
  runMutation(
    root: string,
    opts: {
      mutate: string[];
      testFiles: string[];
      vitestConfig?: string | null;
      timeoutMs?: number;
      concurrency?: number;
      timeoutFactor?: number;
      ignore?: string[];
      /** Called once with Stryker's first-run split (test time vs setup), as soon as it is known. */
      onFirstRun?: (r: FirstRun) => void;
    },
  ): Promise<Mutant[]>;
  typecheck(root: string, files: string[], opts?: { overlayRoot?: string; tsconfig?: string | null }): Promise<TypeErrorEntry[]>;
}

/** Thrown when the test runner is missing, crashes, or yields no results. */
export class AdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterError';
  }
}

/**
 * Stryker ran and exited non-zero (e.g. its initial test run failed). With one run per rule this is about that rule's
 * tests, so the rule gets `mutation-unavailable:stryker-failed` and the other rules still run.
 */
export class StrykerRunError extends AdapterError {
  constructor(message: string) {
    super(message);
    this.name = 'StrykerRunError';
  }
}

/**
 * Thrown by runMutation when mutation testing cannot run in this repo for a known reason (e.g.
 * `web-suite`: an Angular suite has no mutation runner). Candidates get
 * `mutation-unavailable:<reason>` and stay below L3 instead of failing the whole run.
 */
export class MutationUnavailableError extends AdapterError {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'MutationUnavailableError';
  }
}
