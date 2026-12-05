import type { Config, WitnessMode } from './config.js';
import type { Rule } from './rules/schema.js';

export const MAIN_SUITE = 'main';

export type Suite = {
  name: string;
  evidenceDir: string;
  runner: 'vitest' | 'angular';
  tsconfig: string | null;
  witness: WitnessMode;
  description: string;
  mutation: boolean;
  trial: boolean;
  angular?: { project: string | null; target: string };
  /** Package root of a `runner: vitest` suite (repo-relative); null for main and angular suites. */
  root: string | null;
  prepare: string | null;
  vitestConfig: string | null;
};

/** `main` first, then the configured suites in config order. */
export function listSuites(config: Config): Suite[] {
  const main: Suite = {
    name: MAIN_SUITE,
    evidenceDir: config.evidenceDir,
    runner: 'vitest',
    tsconfig: config.verify.tsconfig,
    witness: config.verify.witness,
    description: '',
    mutation: config.verify.witness !== 'meta',
    trial: true,
    root: null,
    prepare: null,
    vitestConfig: null,
  };
  const rest = Object.entries(config.suites).map(
    ([name, s]): Suite =>
      s.runner === 'vitest'
        ? {
            name,
            evidenceDir: s.evidenceDir,
            runner: 'vitest',
            tsconfig: s.tsconfig,
            witness: 'meta',
            description: s.description,
            mutation: false,
            trial: false,
            root: s.root,
            prepare: s.prepare,
            vitestConfig: s.vitestConfig,
          }
        : {
            name,
            evidenceDir: s.evidenceDir,
            runner: 'angular',
            tsconfig: s.tsconfig,
            witness: 'meta',
            description: s.description,
            mutation: false,
            trial: false,
            angular: { ...s.angular },
            root: null,
            prepare: null,
            vitestConfig: null,
          },
  );
  return [main, ...rest];
}

const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** The suite whose evidence dir contains the repo-relative path, or null. */
export function suiteOfPath(config: Config, repoRelPath: string): Suite | null {
  const p = fold(repoRelPath.split(String.fromCharCode(92)).join('/'));
  for (const s of listSuites(config)) {
    const d = fold(s.evidenceDir);
    if (p === d || p.startsWith(d + '/')) return s;
  }
  return null;
}

export function suiteOfRule(config: Config, rule: Rule): Suite {
  const name = rule.suite ?? MAIN_SUITE;
  const found = listSuites(config).find((s) => s.name === name);
  if (!found) throw new Error(`rule ${rule.id} names unknown suite "${name}"`);
  return found;
}

/** Drafts dir name under `.lemmata/drafts/` for a suite's evidence: `evidence` for main, `evidence-<suite>` otherwise. */
export const evidenceDraftsName = (suite: string): string => (suite === MAIN_SUITE ? 'evidence' : `evidence-${suite}`);

/** File name under `.lemmata/drafts/` of a spec's evidence review for a suite. */
export const evidenceReviewName = (specId: string, suite: string): string =>
  suite === MAIN_SUITE ? `${specId}.evidence-review.md` : `${specId}@${suite}.evidence-review.md`;
