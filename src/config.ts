import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { readTestTarget, runnerConfigSearches, watchedFiles } from './adapters/angularWorkspace.js';
import { CONFIG_FILES } from './adapters/vitestConfigFiles.js';
import { DEFAULT_PERMISSIONS, type EvidencePermissions } from './adapters/permissions.js';
import { MAX_PROBES, SITE_ID_PATTERN } from './conformance/schema.js';
import { CRITICALITIES, RULE_ID_PATTERN, type Criticality } from './rules/schema.js';

export type Price = { input: number; output: number; cacheWrite?: number; cacheRead?: number };
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export const LLM_BACKENDS = ['auto', 'api', 'claude-code'] as const;
export type LlmBackend = (typeof LLM_BACKENDS)[number];
export type WitnessMode = 'file' | 'meta';

export type AngularSuiteConfig = {
  evidenceDir: string;
  runner: 'angular';
  angular: { project: string | null; target: string };
  tsconfig: string | null;
  description: string;
};

/** A package-root suite: vitest runs inside `root` (a directory with its own package.json). */
export type VitestSuiteConfig = {
  evidenceDir: string;
  runner: 'vitest';
  root: string;
  vitestConfig: string | null;
  tsconfig: string;
  prepare: string | null;
  description: string;
};

export type SuiteConfig = AngularSuiteConfig | VitestSuiteConfig;

/**
 * An implementation site of a rule: exactly one of `run` (a command lemmata runs in `cwd`; `{cases}` and `{out}` are
 * replaced by the case file and result file paths) or `report` (a path or glob where the site's CI places its result;
 * `{rule}` is replaced by the rule id).
 * outcomeMap coarsens the expected outcome for this site; a key ending in `*` matches by prefix.
 */
export type Site = { label: string; run?: string; cwd?: string; report?: string; outcomeMap?: Record<string, string> };

/** sites: by site id. rules: rule id -> ids of the sites that implement it. */
/** freshInputs: how many new inputs each `verify` tries at `run` sites of a rule with a reference function. */
export type ConformanceConfig = { maxReportAgeDays: number; timeoutSeconds: number; freshInputs: number; sites: Record<string, Site>; rules: Record<string, string[]> };

export type Config = {
  evidenceDir: string;
  protected: string[];
  blockOn: Criticality[];
  costCeilingUsd: number;
  model: string;
  effort: Effort;
  geminiModel: string;
  /** `api`: Messages API (API key). `claude-code`: headless Claude Code CLI (subscription login). `auto`: api when a key is set. */
  llmBackend: LlmBackend;
  /** Max fraction of property runs that may be skipped (fc.pre) before L3 grading fails. */
  maxPropertySkipRatio: number;
  /** Minimum mutation score (0..1) for L3 grading. */
  mutationThreshold: number;
  /** USD per 1M tokens, merged over the built-in prices. */
  prices: Record<string, Price>;
  init: { maxBytes: number; extraFiles: number; sourceExtensions: string[] };
  /** linkNodeModules: junction the main checkout's node_modules into each worktree instead of installing. */
  invert: { install: string | null; timeoutMs: number; linkNodeModules: boolean };
  /** trial: run drafted evidence at HEAD (null = not set: off; the trial runs only with true here or --trial). wiring: repo-relative composition-root files to show the drafter (null = detect). */
  /** guides: repo-relative files written by the maintainers on how to test the repo (sent to the drafter in full). */
  /** allowBuiltins: Node builtins (bare names, `node:` stripped) that reached modules and evidence helpers may load on top of the default allowlist; module, vm and inspector stay refused. Locked. */
  /** permissions: what the processes running evidence tests may do under Node's permission model (allowWrite: repo-relative dirs). Locked. */
  evidence: { trial: boolean | null; wiring: string[] | null; guides: string[]; allowBuiltins: string[]; permissions: EvidencePermissions };
  /** vitestConfig/tsconfig: repo-relative files used to run evidence (null = detect). prepare: shell command run before evidence. witness: how the witness is recorded. buildOutputs: repo-relative globs of files `prepare` generates from repo source; modules matching them are trusted, not scanned. */
  verify: { vitestConfig: string | null; tsconfig: string | null; prepare: string | null; witness: WitnessMode; buildOutputs: string[]; mutationTimeoutMinutes: number; mutationMinMutants: number; mutationTotalMinutes: number | null; mutationConcurrency: number | null; mutationIgnore: string[] };
  /** Extra evidence suites besides the default `main` (top-level evidenceDir + verify). */
  suites: Record<string, SuiteConfig>;
  /** Absent unless the config has a `conformance` block. */
  conformance?: ConformanceConfig;
  /** effort: 1 to 20; multiplies how many paths, steps and solver work one proof may take. */
  proof: { effort: number };
};

const CONFORMANCE_DEFAULTS = { maxReportAgeDays: 14, timeoutSeconds: 300, freshInputs: 20 };

/**
 * An outcomeMap may only coarsen: `reject:*` -> `reject`, never `reject:*` -> `accept`, which would turn a site's wrong
 * answer into the expected one.
 */
function coarsens(key: string, value: string): boolean {
  const base = (key.endsWith('*') ? key.slice(0, -1) : key).replace(/:$/, '');
  return value === base || base.startsWith(`${value}:`);
}

const DEFAULTS: Config = {
  evidenceDir: 'tests/lemmata',
  protected: [
    '**/__snapshots__/**',
    'vitest.config.*',
    'vite.config.*',
    'vitest.workspace.*',
    'vitest.projects.*',
    'vitest.setup.*',
    // Loaded in test mode only: a value there reaches the code under test and nothing else.
    '.env.test',
    'test/helpers/**',
    'test/fixtures/**',
  ],
  blockOn: ['money', 'security', 'data-loss'],
  costCeilingUsd: 5,
  model: 'claude-opus-5-5',
  effort: 'high',
  geminiModel: 'gemini-2.5-pro',
  llmBackend: 'auto',
  maxPropertySkipRatio: 0.5,
  mutationThreshold: 0.8,
  prices: {},
  init: { maxBytes: 300000, extraFiles: 10, sourceExtensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py'] },
  invert: { install: null, timeoutMs: 1800000, linkNodeModules: false },
  evidence: { trial: null, wiring: null, guides: [], allowBuiltins: [], permissions: DEFAULT_PERMISSIONS },
  verify: { vitestConfig: null, tsconfig: null, prepare: null, witness: 'file', buildOutputs: [], mutationTimeoutMinutes: 15, mutationMinMutants: 10, mutationTotalMinutes: null, mutationConcurrency: null, mutationIgnore: [] },
  suites: {},
  proof: { effort: 1 },
};

type RawSuite =
  | {
      evidenceDir: string;
      runner: 'angular';
      angular?: { project?: string | null; target?: string };
      tsconfig?: string | null;
      description?: string;
    }
  | {
      evidenceDir: string;
      runner: 'vitest';
      root: string;
      vitestConfig?: string | null;
      tsconfig?: string | null;
      prepare?: string | null;
      witness?: 'meta' | 'file';
      description?: string;
    };

const BS = String.fromCharCode(92);
const SUITE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** Repo-relative POSIX form: `\` -> `/`, no leading `./`, no trailing `/`. Rejects absolute and `..`. */
function normalizeEvidenceDir(input: string): string {
  let p = input.trim().split(BS).join('/');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) {
    throw new Error(`evidenceDir must be a path relative to the repo root, got absolute path "${input}"`);
  }
  if (p.split('/').includes('..')) {
    throw new Error(`evidenceDir must stay inside the repo, ".." is not allowed: "${input}"`);
  }
  while (p.startsWith('./')) p = p.slice(2);
  p = p
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.')
    .join('/');
  if (p === '') throw new Error(`evidenceDir must name a directory inside the repo, got "${input}"`);
  return p;
}

/** Repo-relative POSIX form of an evidence.wiring / evidence.guides file. Rejects absolute and `..` like evidenceDir. */
function normalizeWiringPath(input: string, key = 'evidence.wiring'): string {
  let p = input.trim().split(BS).join('/');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) {
    throw new Error(`${key} must hold paths relative to the repo root, got absolute path "${input}"`);
  }
  if (p.split('/').includes('..')) {
    throw new Error(`${key} must stay inside the repo, ".." is not allowed: "${input}"`);
  }
  while (p.startsWith('./')) p = p.slice(2);
  p = p
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.')
    .join('/');
  if (p === '') throw new Error(`${key} must name a file inside the repo, got "${input}"`);
  return p;
}

/** `evidence.allowBuiltins`: `node:` stripped, trimmed, deduplicated and sorted; an empty name is rejected. */
function normalizeAllowBuiltins(names: string[]): string[] {
  const out = new Set<string>();
  for (const n of names) {
    const name = n.trim().replace(/^node:/, '');
    if (name === '') throw new Error(`evidence.allowBuiltins must hold Node builtin names, got "${n}"`);
    out.add(name);
  }
  return [...out].sort();
}

/** Could this glob match the evidence dir or anything under it? Conservative: a glob segment that might match counts as a hit. */
function coversEvidenceDir(pattern: string, evidenceDir: string): boolean {
  const pat = pattern.split('/');
  const dir = evidenceDir.split('/');
  for (let i = 0; i < pat.length; i++) {
    const seg = pat[i]!;
    if (i >= dir.length) return true; // pattern lies inside the evidence dir
    if (seg === '**') return true;
    if (/[[\]{}()!+@]/.test(seg)) return true; // classes, braces, extglobs: assume a match
    if (/[*?]/.test(seg)) {
      const re = new RegExp('^' + seg.replace(/[.^$|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      if (!re.test(dir[i]!)) return false;
    } else if (seg !== dir[i]) return false;
  }
  return true; // pattern equals the evidence dir, or is a prefix of it
}

const ConfigSchema = z
  .object({
    evidenceDir: z.string().min(1).optional(),
    protected: z.array(z.string()).optional(),
    blockOn: z.array(z.enum(CRITICALITIES)).optional(),
    costCeilingUsd: z.number().nonnegative().optional(),
    model: z.string().min(1).optional(),
    effort: z.enum(EFFORTS).optional(),
    geminiModel: z.string().min(1).optional(),
    llmBackend: z.enum(LLM_BACKENDS).optional(),
    maxPropertySkipRatio: z.number().min(0).max(1).optional(),
    mutationThreshold: z.number().min(0).max(1).optional(),
    prices: z
      .record(
        z
          .object({
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            cacheWrite: z.number().nonnegative().optional(),
            cacheRead: z.number().nonnegative().optional(),
          })
          .strict(),
      )
      .optional(),
    init: z
      .object({
        maxBytes: z.number().int().positive().optional(),
        extraFiles: z.number().int().nonnegative().optional(),
        sourceExtensions: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    invert: z
      .object({
        install: z.string().min(1).nullable().optional(),
        timeoutMs: z.number().int().positive().optional(),
        linkNodeModules: z.boolean().optional(),
      })
      .strict()
      .optional(),
    evidence: z
      .object({
        trial: z.boolean().optional(),
        wiring: z.array(z.string().min(1)).nullable().optional(),
        guides: z.array(z.string().min(1)).optional(),
        allowBuiltins: z.array(z.string().min(1)).optional(),
        permissions: z
          .object({
            allowWrite: z.array(z.string().min(1)).optional(),
            allowChildProcess: z.boolean().optional(),
            allowAddons: z.boolean().optional(),
            allowWorker: z.boolean().optional(),
            allowWasi: z.boolean().optional(),
            allowNet: z.boolean().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    verify: z
      .object({
        vitestConfig: z.string().min(1).nullable().optional(),
        tsconfig: z.string().min(1).nullable().optional(),
        prepare: z.string().min(1).nullable().optional(),
        witness: z.enum(['file', 'meta']).optional(),
        buildOutputs: z.array(z.string().min(1)).optional(),
        mutationTimeoutMinutes: z.number().int().positive().optional(),
        mutationTotalMinutes: z.number().int().positive().optional(),
        // Stryker workers for the first run of each rule (null = Stryker's own, cores - 1). Heavy tests under many workers
        // run slow enough for survivors to be reported as Timeouts (one real repo: 2 workers gave none, 15 gave 199).
        mutationConcurrency: z.number().int().positive().optional(),
        // Extra Stryker ignorePatterns (gitignore style, `/` = repo root): kept out of its sandbox copy, e.g. a large data dir.
        mutationIgnore: z.array(z.string().min(1)).optional(),
        mutationMinMutants: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    suites: z
      .record(
        z.string().min(1),
        z.discriminatedUnion('runner', [
          z
            .object({
              evidenceDir: z.string().min(1),
              runner: z.literal('angular'),
              angular: z
                .object({
                  project: z.string().min(1).nullable().optional(),
                  target: z.string().min(1).optional(),
                })
                .strict()
                .optional(),
              tsconfig: z.string().min(1).nullable().optional(),
              description: z.string().optional(),
            })
            .strict(),
          z
            .object({
              evidenceDir: z.string().min(1),
              runner: z.literal('vitest'),
              root: z.string().min(1),
              vitestConfig: z.string().min(1).nullable().optional(),
              tsconfig: z.string().min(1).nullable().optional(),
              prepare: z.string().min(1).nullable().optional(),
              witness: z.enum(['meta', 'file']).optional(),
              description: z.string().optional(),
            })
            .strict(),
        ]),
      )
      .optional(),
    proof: z.object({ effort: z.number().int().min(1).max(20).optional() }).strict().optional(),
    conformance: z
      .object({
        maxReportAgeDays: z.number().positive().optional(),
        timeoutSeconds: z.number().int().positive().optional(),
        freshInputs: z.number().int().min(0).max(MAX_PROBES).optional(),
        sites: z
          .record(
            z.string().regex(SITE_ID_PATTERN, 'site id must match ^[a-z0-9][a-z0-9-]*$'),
            z
              .object({
                label: z.string().min(1),
                run: z.string().min(1).optional(),
                cwd: z.string().min(1).optional(),
                report: z.string().min(1).optional(),
                // A bare `*` would swallow every outcome, hiding real mismatches.
                outcomeMap: z
                  .record(z.string().min(1), z.string().min(1))
                  .refine((m) => !('*' in m), { message: 'outcomeMap key "*" matches everything; use a prefix such as "reject:*"' })
                  .superRefine((m, ctx) => {
                    for (const [key, value] of Object.entries(m)) {
                      if (!coarsens(key, value)) {
                        ctx.addIssue({
                          code: z.ZodIssueCode.custom,
                          path: [key],
                          message: `outcomeMap "${key}" -> "${value}" must map to a coarser form of the key, such as "reject:*" -> "reject"`,
                        });
                      }
                    }
                  })
                  .optional(),
              })
              .strict(),
          )
          .optional(),
        rules: z.record(z.string().regex(RULE_ID_PATTERN, 'rule id must match ^R-[a-z0-9-]+-\\d{3}$'), z.array(z.string().min(1)).min(1)).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function stripUndefined<T extends object>(o: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Everything ng test loads for an angular suite besides its evidence: the suite tsconfig, setup files, the
 * effective tsconfig, runner config, providers, file replacements and polyfill files. All are protected.
 */
export function suiteFiles(root: string, suite: AngularSuiteConfig, t = readTestTarget(root, suite.angular.project, suite.angular.target)): string[] {
  return [...new Set([...(suite.tsconfig ? [suite.tsconfig] : []), ...watchedFiles(root, t)])];
}

/** Repo-relative files protected for a package-root suite: its vitest config, tsconfig, package.json and wrangler config. */
export function vitestSuiteFiles(root: string, s: VitestSuiteConfig): string[] {
  const found = s.vitestConfig ?? CONFIG_FILES.map((f) => `${s.root}/${f}`).find((f) => existsSync(join(root, f))) ?? null;
  const wrangler = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml'].map((f) => `${s.root}/${f}`).filter((f) => existsSync(join(root, f)));
  return [...new Set([...(found ? [found] : []), s.tsconfig, `${s.root}/package.json`, ...wrangler])];
}

const foldPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const insideDir = (p: string, dir: string): boolean => foldPath(p).startsWith(foldPath(dir) + '/');

export async function loadConfig(root: string): Promise<Config> {
  const file = join(root, '.lemmata', 'config.yaml');
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(DEFAULTS);
    throw e;
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (e) {
    throw new Error(`Invalid config ${file}: ${(e as Error).message}`);
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const msg = result.error.issues
      .map((i) => (i.code === 'unrecognized_keys' ? `unknown key(s) ${i.keys.join(', ')}` : `${i.path.join('.')}: ${i.message}`))
      .join('; ');
    throw new Error(`Invalid config ${file}: ${msg}`);
  }
  const defined = Object.fromEntries(
    Object.entries(result.data).filter(([, v]) => v !== undefined),
  );
  const { init, invert, evidence, verify, suites: rawSuites, conformance, proof, ...top } = defined as Partial<Pick<Config, 'init' | 'invert' | 'evidence' | 'verify'>> & {
    suites?: Record<string, RawSuite>;
    conformance?: Partial<ConformanceConfig>;
    proof?: Partial<Config['proof']>;
  } & Record<string, unknown>;
  const base = structuredClone(DEFAULTS);
  const config: Config = {
    ...base,
    ...top,
    init: { ...base.init, ...stripUndefined(init) },
    invert: { ...base.invert, ...stripUndefined(invert) },
    evidence: {
      ...base.evidence,
      ...stripUndefined(evidence),
      permissions: { ...base.evidence.permissions, ...stripUndefined(evidence?.permissions) },
    },
    verify: { ...base.verify, ...stripUndefined(verify) },
    suites: {},
    proof: { ...base.proof, ...stripUndefined(proof) },
  };
  if (conformance) {
    config.conformance = { ...CONFORMANCE_DEFAULTS, sites: {}, rules: {}, ...stripUndefined(conformance) };
  }
  try {
    for (const [id, site] of Object.entries(config.conformance?.sites ?? {})) {
      if ((site.run === undefined) === (site.report === undefined)) throw new Error(`conformance.sites.${id} needs exactly one of run or report`);
      if (site.cwd !== undefined && site.run === undefined) throw new Error(`conformance.sites.${id}.cwd only applies to a run site`);
    }
    for (const [rule, ids] of Object.entries(config.conformance?.rules ?? {})) {
      const dup = ids.find((id, i) => ids.indexOf(id) !== i);
      if (dup !== undefined) throw new Error(`conformance.rules.${rule} names site "${dup}" more than once`);
      for (const id of ids) {
        if (!Object.hasOwn(config.conformance!.sites, id)) throw new Error(`conformance.rules.${rule} names site "${id}", which is not in conformance.sites`);
      }
    }
    // The result header names no rule, so a site's CI keeps one file per rule; without {rule} every rule would read
    // the same newest file, current for one rule at most.
    for (const [id, site] of Object.entries(config.conformance?.sites ?? {})) {
      if (site.report === undefined || site.report.includes('{rule}')) continue;
      const rules = Object.keys(config.conformance!.rules).filter((r) => config.conformance!.rules[r]!.includes(id)).sort();
      if (rules.length > 1) {
        throw new Error(`conformance.sites.${id}.report needs {rule}: the site implements ${rules.join(', ')}, and each rule needs its own result file`);
      }
    }
    config.evidenceDir = normalizeEvidenceDir(config.evidenceDir);
    if (config.evidence.wiring) config.evidence.wiring = config.evidence.wiring.map((p) => normalizeWiringPath(p));
    config.evidence.guides = config.evidence.guides.map((p) => normalizeWiringPath(p, 'evidence.guides'));
    config.evidence.allowBuiltins = normalizeAllowBuiltins(config.evidence.allowBuiltins);
    config.evidence.permissions.allowWrite = [
      ...new Set(config.evidence.permissions.allowWrite.map((p) => normalizeWiringPath(p, 'evidence.permissions.allowWrite'))),
    ].sort();
    if (config.verify.vitestConfig) config.verify.vitestConfig = normalizeWiringPath(config.verify.vitestConfig, 'verify.vitestConfig');
    if (config.verify.tsconfig) config.verify.tsconfig = normalizeWiringPath(config.verify.tsconfig, 'verify.tsconfig');
    config.verify.buildOutputs = config.verify.buildOutputs.map((p) => normalizeWiringPath(p, 'verify.buildOutputs'));
    for (const p of config.verify.buildOutputs) {
      if (coversEvidenceDir(p, config.evidenceDir)) {
        throw new Error(`verify.buildOutputs pattern "${p}" would match the evidence dir (evidenceDir "${config.evidenceDir}"); build outputs must not include evidence files`);
      }
    }
    for (const p of config.verify.mutationIgnore) {
      // Each would leave Stryker's sandbox without the repo (match everything) or re-include a built-in entry (negation).
      if (/^\/?(\*\*?(\/\*\*?)*|\.?)\/?$/.test(p.trim()) || p.startsWith('!')) {
        throw new Error(`verify.mutationIgnore pattern "${p}" is not allowed: it would ignore the whole repo, or is a negation`);
      }
    }
    // Unset: vitest picks a config by name from the root, so a higher-priority file added later must be locked too.
    const detected = config.verify.vitestConfig ? [] : ['vitest.config.*', 'vite.config.*', 'vitest.workspace.*', 'vitest.projects.*'];
    // Whatever `protected` says: see DEFAULTS.
    for (const p of [...detected, '.env.test', config.verify.vitestConfig, config.verify.tsconfig]) {
      if (p && !config.protected.includes(p)) config.protected.push(p);
    }
    for (const [name, raw] of Object.entries(rawSuites ?? {})) {
      if (name === 'main') throw new Error('suites: the name "main" is reserved for the default suite');
      // The name goes into draft paths (.lemmata/drafts/evidence-<name>/) and review file names.
      if (!SUITE_NAME.test(name)) throw new Error(`suites: suite name "${name}" must match ^[a-z0-9][a-z0-9-]*$`);
      if (raw.runner === 'vitest') {
        if (raw.witness === 'file') throw new Error(`suites.${name}.witness: package-root suites run in meta mode only`);
        const bare = raw.root.trim().split(BS).join('/').split('/').filter((seg) => seg !== '' && seg !== '.');
        if (bare.length === 0) throw new Error(`suites.${name}.root must be a package directory below the repo root, not "."`);
        const pkgRoot = normalizeWiringPath(raw.root, `suites.${name}.root`);
        if (!existsSync(join(root, pkgRoot, 'package.json'))) throw new Error(`suites.${name}.root "${pkgRoot}" has no package.json`);
        const evidenceDir = normalizeEvidenceDir(raw.evidenceDir);
        if (!insideDir(evidenceDir, pkgRoot)) throw new Error(`suites.${name}.evidenceDir "${evidenceDir}" must lie inside root "${pkgRoot}"`);
        const inRoot = (key: 'vitestConfig' | 'tsconfig', v: string): string => {
          const p = normalizeWiringPath(v, `suites.${name}.${key}`);
          if (!insideDir(p, pkgRoot)) throw new Error(`suites.${name}.${key} "${p}" must lie inside root "${pkgRoot}"`);
          return p;
        };
        if (!config.protected.includes(`${pkgRoot}/.env.test`)) config.protected.push(`${pkgRoot}/.env.test`);
        config.suites[name] = {
          evidenceDir,
          runner: 'vitest',
          root: pkgRoot,
          vitestConfig: raw.vitestConfig ? inRoot('vitestConfig', raw.vitestConfig) : null,
          tsconfig: raw.tsconfig ? inRoot('tsconfig', raw.tsconfig) : `${pkgRoot}/tsconfig.json`,
          prepare: raw.prepare ?? null,
          description: raw.description ?? '',
        };
        continue;
      }
      const suite: AngularSuiteConfig = {
        evidenceDir: normalizeEvidenceDir(raw.evidenceDir),
        runner: 'angular',
        angular: { project: raw.angular?.project ?? null, target: raw.angular?.target ?? 'test' },
        tsconfig: raw.tsconfig ? normalizeWiringPath(raw.tsconfig, `suites.${name}.tsconfig`) : null,
        description: raw.description ?? '',
      };
      config.suites[name] = suite;
    }
    const dirs: [string, string][] = [['evidenceDir', config.evidenceDir], ...Object.entries(config.suites).map(([n, s]): [string, string] => [`suites.${n}.evidenceDir`, s.evidenceDir])];
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const [ka, a] = dirs[i]!;
        const [kb, b] = dirs[j]!;
        if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) {
          throw new Error(`${kb} "${b}" overlaps ${ka} "${a}"; evidence directories must not equal, contain or sit inside each other`);
        }
      }
    }
    for (const [name, suite] of Object.entries(config.suites)) {
      if (suite.runner === 'vitest') {
        // Globs too: a config file added later (a higher-priority vite.config.mts, a wrangler.*) must be locked as well.
        const globs = ['vitest.config.*', 'vite.config.*', 'vitest.workspace.*', 'vitest.projects.*', 'wrangler.*'].map((g) => `${suite.root}/${g}`);
        for (const p of [...vitestSuiteFiles(root, suite), ...globs]) {
          if (!config.protected.includes(p)) config.protected.push(p);
        }
        continue;
      }
      const t = readTestTarget(root, suite.angular.project, suite.angular.target);
      if (runnerConfigSearches(t)) {
        throw new Error(`suites.${name}: angular test target sets runnerConfig: true; lemmata cannot tell which file it loads — set a path`);
      }
      // ng test compiles with the effective tsconfig: it types the suite's evidence unless one is configured.
      if (suite.tsconfig === null) suite.tsconfig = t.tsConfig;
      for (const p of suiteFiles(root, suite, t)) {
        if (!config.protected.includes(p)) config.protected.push(p);
      }
    }
  } catch (e) {
    throw new Error(`Invalid config ${file}: ${(e as Error).message}`);
  }
  return config;
}
