# lemmata configuration (`.lemmata/config.yaml`)

## LLM backend

The commands that draft (`lock`, `evidence`, `init`, `seed`, `check-plan`) call a model. Top-level keys in `.lemmata/config.yaml`:

| key | default | meaning |
|---|---|---|
| `llmBackend` | `auto` | `api`: the Anthropic Messages API. `claude-code`: the local Claude Code CLI (a Claude subscription login, no API key). `auto`: `api` when `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_PROFILE` is set, otherwise `claude-code`. A profile from `ant auth login` alone is not detected: set `llmBackend: api`. |
| `model` | `claude-opus-5-5` | Model id. With the `api` backend a model without a known price is refused before any call. |
| `effort` | `high` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `costCeilingUsd` | `5` | Spending limit for one run, tracked in `.lemmata/costs.jsonl`. Checked before each model call, on both backends: once the run has spent this much, the next call stops it (the call in flight may overshoot). With `claude-code` the cost is the CLI's list-price estimate, which stands for the subscription quota the run uses. A plain `evidence` run also estimates its cost before any call (cost per rule of the last 10 recorded evidence runs × the rules it drafts) and stops at once when the estimate is above this limit. |

Environment variables: `ANTHROPIC_API_KEY` for the `api` backend; `LEMMATA_CLAUDE_BIN` is the Claude Code executable (default `claude`, looked up on PATH); `GEMINI_API_KEY` is optional and turns on a second, cross-vendor review of drafted rules (without it that review is skipped and the run says so).

## `verify` keys

The `verify` section of `.lemmata/config.yaml` tells lemmata how to run evidence tests when the
repo's vitest setup is not the default (for example the Cloudflare Workers pool).

| key | default | meaning |
|---|---|---|
| `verify.vitestConfig` | `null` | Repo-relative vitest config. `null` keeps the search for `vitest.config.*` / `vite.config.*`. |
| `verify.tsconfig` | `null` | Repo-relative tsconfig that `typecheck` extends. `null` means `tsconfig.json`. |
| `verify.prepare` | `null` | Shell command run before tests (for example a build). `null` runs nothing. |
| `verify.witness` | `'file'` | `'file'` (Node pool: fast-check identity checked, mutation runs) or `'meta'` (Workers pool: no fast-check identity check, no mutation). Both record through the same setup-file sink, which checks the caller on the stack. Explicit, never auto-detected. |
| `verify.buildOutputs` | `[]` | Repo-relative globs of files that `prepare` generates (for example `dist/**`). Modules that tests reach and that match are skipped by the scan: no `unscanned-evidence-file` cheat, no reached-module scan. |
| `verify.mutationTimeoutMinutes` | `15` | Positive integer. Time limit for each rule's Stryker run (one run per L3 candidate: its own direct targets, its own tests); past it that rule is `mutation-unavailable:timeout` and stays at L2, the others are still scored. A run where Stryker exits non-zero (e.g. its initial test run fails) gives that rule `mutation-unavailable:stryker-failed`, also without stopping the others. Any other unavailable reason (e.g. `web-suite`) applies to the whole repo, so the remaining rules take it without running. A Timeout mutant counts as killed only when every test covering it is tagged with the rule, and only after a re-check: the lines holding such Timeouts are run again in a second Stryker run (one worker, per-mutant limit 3x the initial run instead of 1.5x, the same time limit of its own); a Timeout that holds counts, one that now survives or is killed counts as that, one not reported again counts as survived. Parallel workers slow heavy tests enough for Stryker to report survivors as Timeouts (one real repo: 123 of 199). A re-check that runs out of time makes the rule `mutation-unavailable:timeout`. A rule with more than 50 such Timeouts is `mutation-unavailable:too-many-timeouts` without a re-check (one worker could not get through them in time; one real rule had 461). The re-check runs every mutant lying wholly inside the re-checked lines, so a Timeout on a long block brings back all mutants nested in it; a re-check that then runs out of time makes the rule `timeout`; it is cached like a timeout, served from the second in a row. |
| `verify.mutationTotalMinutes` | none | Positive integer, optional. Cap on the whole mutation phase: once reached, rules not yet started get `mutation-unavailable:budget`; a run already started is not cut. Unset means no cap (a large repo's first run may take long; `verify` prints one progress line per rule on stderr). |
| `verify.mutationConcurrency` | none | Positive integer, optional. Number of Stryker workers for the first run of each rule (none = Stryker's own, CPU cores minus one). Lower it when evidence tests are heavy (databases, ffmpeg, subprocesses): with many workers they run slow enough for survivors to be reported as Timeouts, which then need the one-worker re-check (one real repo: 15 workers gave 199 Timeouts, 2 workers none). Part of the cache key. The re-check always uses one worker. |
| `verify.mutationIgnore` | `[]` | Gitignore-style patterns (`/` = repo root, for example `/data` or `*.sqlite`) of files Stryker does not copy into its sandbox, added to the built-in `/.claude/worktrees` and `/.worktrees`. Use it for large gitignored data dirs (one real repo: a 1.7 GB `data/` cost about 10 s per rule run). Applies to the first run and the Timeout re-check. Not part of the cache key: it changes how long a run takes, not what a score means. Tests that need an ignored file fail under Stryker (the rule gets `mutation-unavailable:stryker-failed`), so list only files no evidence test reads. Patterns that match the whole repo (`/`, `*`, `**`, `.`) and negations (`!...`) are rejected at config load. |
| `verify.mutationMinMutants` | `10` | Integer >= 0. Minimum covered mutants a rule needs for L3; fewer gives `mutation-too-few-mutants:<n>` even at a perfect score (the minimum is inclusive). A rule whose [proof](#proofs) succeeds can reach `L4` with fewer ([when](#proofs)). `0` disables the check. |

**TypeScript 7.** Stryker rewrites the repo's tsconfig into its sandbox with an API TypeScript 7 removed, so on TypeScript 7 lemmata has Stryker skip that rewrite. A tsconfig whose `extends` or `references` leave the repo (`../shared/tsconfig.json`) then does not resolve from the sandbox: such a rule gets `mutation-unavailable:stryker-failed`.

**vitest 5.** It needs `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1 or later. Older runners find no test inside a `describe` there and report every mutant as survived, so `verify` stops and says what to install.

**Where a rule's mutation time goes.** As soon as Stryker's first run for a rule finishes, `verify` prints how it split, for example `mutation 3/12 R-x: 56 mutants; first run: tests 8.1s, setup 8.8s (52% setup)`. Setup is everything outside the tests themselves: starting the runner, loading the test files, their imports, `beforeAll` and fixtures. Every mutant pays that setup again for each test file that covers it, so a rule at 50% setup or more gets the hint `each mutant pays the setup again; cheaper fixtures or fewer test files for this rule speed it up`, and the summary lists such rules (`mostly test-file setup (each mutant pays it again): R-x 52%`). Estimates from test time alone miss this (one real repo: 11 min expected, 60 min real). The Timeout re-check prints no split.

`buildOutputs` entries are trusted because `prepare` regenerates those files from repo source before every run, so evidence cannot author them. In an Angular SSR app on the Workers pool, `src/worker.ts` imports `../dist/app/server/server.mjs` (the Angular SSR bundle built by `npm run build`), and `dist/**` keeps that `.mjs` from tainting every rule. Entries use the same path checks as the other verify paths (no absolute path, no `..`). A pattern that could match the evidence dir is rejected at config load, and files under the evidence dir are never skipped.

The `vitestConfig` and `tsconfig` paths go through the same normalisation and safety checks as `evidence.guides` (no
absolute path, no `..`, no secret-looking names) and are added to the protected paths, so
seeds and evidence cannot edit them. When `vitestConfig` is `null`, vitest picks a config by name from the repo root,
so the root globs `vitest.config.*`, `vite.config.*`, `vitest.workspace.*` and `vitest.projects.*` are protected
too (a higher-priority file added later is locked as well).

`prepare` runs with the repo root as cwd, under `invert.timeoutMs`, with the scrubbed test
environment. It runs once at the start of `verify` and of each `evidence` command that
trials, and in each `invert` worktree after node_modules are set up and again after the
source diff is reverse-applied. It never runs inside `verifyRun()`. A non-zero exit is a hard
error ("prepare failed: ...").

## Example (Angular SSR app on the Workers pool)

```yaml
verify:
  vitestConfig: vitest.api.config.mts
  tsconfig: test/tsconfig.json
  prepare: npm run build
  witness: meta
  buildOutputs:
    - dist/**
```

## Package suites (`runner: vitest`)

The `verify` keys above describe the `main` suite, which runs at the repo root. A repo with more vitest setups, each
in its own package (its own `package.json`, `node_modules`, vitest and typescript), adds one suite per package under
`suites:` with `runner: vitest`. Its evidence then runs in that package, with that package's vitest, typescript and
config. Rules pick the suite with `suite: <name>`; `evidence --suite <name>` drafts for it.

```yaml
suites:
  worker:
    runner: vitest
    root: shop/worker                            # package root: must contain package.json
    evidenceDir: shop/worker/tests/lemmata       # inside root
    vitestConfig: shop/worker/vitest.config.ts   # optional, inside root; default: vitest.config.* / vite.config.* in root
    tsconfig: shop/worker/tsconfig.json          # optional, inside root; default <root>/tsconfig.json
    prepare: pnpm run cf-typegen                 # optional; runs with cwd = root
    witness: meta                                # optional; only meta is accepted
    description: booking backend (Workers pool)
```

| key | meaning |
|---|---|
| `runner` | `vitest` (an Angular suite is `runner: angular`, with its own keys). |
| `root` | Repo-relative package directory holding a `package.json`. `.` (the repo root) is refused: that is `main`. Several suites may share a `root`. |
| `evidenceDir` | Repo-relative, inside `root`. Suites may not share an evidence dir. |
| `vitestConfig` | Repo-relative, inside `root`. Unset: the usual search for `vitest.config.*` / `vite.config.*`, in `root`. |
| `tsconfig` | Repo-relative, inside `root`, extended by the type check (run with the package's typescript). Unset: `<root>/tsconfig.json`. |
| `prepare` | Shell command run with cwd = `<root>`, like `verify.prepare`: once at the start of `verify` (right after `verify.prepare`), and in each `invert` worktree wherever `verify.prepare` runs. Never inside `verifyRun()`. A non-zero exit fails like `verify.prepare`, naming the suite. |
| `witness` | `meta` only. `file` is refused ("package-root suites run in meta mode only"). |

All paths are repo-relative, like every other path in the config, and go through the same checks (no absolute path,
no `..`). lemmata converts them to package-relative paths for the run and converts the results back, so reports,
reasons and type errors name repo-relative paths (`shop/worker/tests/lemmata/...`).

What such a suite does:

- Runs guarded, in meta mode. The import guard allows what `main`'s allows (the repo root, its realpath and its
  trusted `node_modules` dirs) plus the package and its own `node_modules`, so tests may import shared code from the
  repo and hoisted workspace packages. The summary and report carry `<suite> suite: witness meta` (no "no runtime
  import guard" note), and hand edits to its evidence are gated like `main`'s.
- Protects the files that shape its run like `verify.vitestConfig` / `verify.tsconfig` for `main`: its vitest config
  (given or found), its tsconfig, `<root>/package.json` and the config files matching these globs in `root`:
  `<root>/vitest.config.*`, `<root>/vite.config.*`, `<root>/vitest.workspace.*`, `<root>/vitest.projects.*` and
  `<root>/wrangler.*`.
- Locks the package's `name` from `<root>/package.json` (`lock.suites.<name>.packageName`): a module under `root`
  may keep an app store on `globalThis` under `Symbol.for('<package name>.…')`, like the repo's own name for `main`.
  A renamed package needs `lock --accept --allow-changes`.

What it cannot do:

- **L3.** No mutation testing: its rules grade at most L2 (as for Angular suites and a Workers-pool `main`).
- **`witness: file`.** Meta mode only.
- **The evidence trial.** `evidence --suite <name>` drafts without the trial at HEAD (the `suite` reason). `--survivors`
  stays main-only.

Example: a Workers package next to a root app. The root stays `main`; the Workers package generates its
`worker-configuration.d.ts` before its tests run:

```yaml
suites:
  worker:
    runner: vitest
    root: shop/worker
    evidenceDir: shop/worker/tests/lemmata
    prepare: pnpm run cf-typegen
```

`test/fixtures/pkg-suite-app` is a minimal repo with one such suite (`packages/api`); `test/verify.pkgsuite.e2e.test.ts`
runs it end to end. On a fresh clone the fixture needs `pnpm install` in `test/fixtures/pkg-suite-app/packages/api`
first; the test throws a message saying so otherwise.

`invert` and package installs: without `invert.linkNodeModules`, invert installs at the worktree root and, for each
vitest suite whose root has its own lockfile, also in `<worktree>/<root>` (with the install command that root's lockfile
implies, not `invert.install`; same timeout and error wording, naming the suite), so a package with its own lockfile and no workspace gets a `node_modules`. With
`invert.linkNodeModules: true` nothing is installed and the main checkout's `node_modules` are linked in.

## What the evidence writer sees

The writer gets declarations without function bodies: of the files the spec's plans name, of the locked contract's
modules, of the modules whose function a rule's locked link calls (see [Proofs](#proofs); the writer is also told which
function decides which rule) and of the repo's test harnesses. A harness `.d.ts` (e.g. a Workers test env declaring its bindings) is sent
as written, under the same comment and string rules below. It also gets the declarations of in-repo modules those files import, one
level deep and at most 30 per spec, so it can build the types their functions take; the review file lists them
(and any left out by the limit). Imports whose real path leaves the repo (through a symlink or junction) are not
followed.

Comments: the writer gets the doc comments of interfaces, type aliases, enums and their fields and members (what the
data means: write conventions such as "keyed by caller file" there), not those of functions, classes, methods or
variables (a test built on what the code says about itself would check the code instead of the spec). A comment
holding `@example` is dropped. The spec's own evidence helpers (`<evidenceDir>/<specId>/helpers/`) keep all their
comments. Comments are not redacted: keep secrets out of them.

String values: the modules of the locked contract (the rules' targets, reviewed when the contract was locked) keep the
string values written out in them (`export const KIT = ['hat', 'glasses'] as const` is sent as is, so a test can use the
ids). A value taken from elsewhere (`export const key = API_KEY`, imported) is declared as `string`, and so is the whole
constant when any part of it is. So is a constant, class field or object property whose name looks like a credential
(contains key, token, secret, passw, pwd, credential, auth, cookie, private, signature, salt or dsn, any case). In
every other file (files a plan only mentions, imported modules, test harnesses) string values of constants and class
fields are declared as `string`, including `as const` objects and arrays, so a key hardcoded in a constant there is not
sent; number and boolean values are kept. The review file lists the files sent with their string values: keep secrets
out of those. String literals in type aliases and interfaces (`kind: "circle"`), string enum values and literal
function return types are still sent from every file: keep secrets out of those, or out of the source.
`evidence.wiring` and `evidence.guides` add files sent in full.

## Trial at HEAD (`evidence.trial`)

`evidence` can run the drafted tests against the current code before you review them. That runs unreviewed,
LLM-written code, so it is **off by default**. Turn it on with `--trial` for one run, or for every run:

```yaml
evidence:
  trial: true
```

`--no-trial` and `trial: false` keep it off explicitly. When it runs, the tests get only basic system
environment variables; that is not isolation, since the tests can read any file your account can read. The
summary and the review file say `trial at HEAD: off (default; ...)` when nothing turned it on. Package-root
suites and suites without the import guard never run it.

## Node builtins in reached modules (`evidence.allowBuiltins`)

Modules that tests reach and evidence helpers may load only these Node builtins (static
import, `export … from`, `import x = require()`, `require()`, literal `import()`; `node:` or
bare form): assert, assert/strict, async_hooks, buffer, child_process, console, crypto, dgram,
diagnostics_channel, dns, dns/promises, events, fs, fs/promises, http, http2, https, net, os,
path, path/posix, path/win32, perf_hooks, process, querystring, readline, readline/promises,
stream, stream/consumers, stream/promises, stream/web, string_decoder, timers, timers/promises,
tls, tty, url, util, util/types, zlib. Any other builtin (v8, repl, wasi,
trace_events, sqlite, test, cluster, … and any builtin a later Node adds) is a
`helper-imports-test-runtime` cheat whose detail names it.

| key | default | meaning |
|---|---|---|
| `evidence.allowBuiltins` | `[]` | Extra builtin names to allow (`node:` is stripped; subpaths such as `fs/promises` are kept). `module`, `vm`, `inspector` (and `inspector/promises`) and `worker_threads` stay refused even when listed: the first three load code under any file name, and a worker is a fresh realm without lemmata's guard, from which `inspector.Session.connectToMainThread()` evaluates code in the main thread under any URL. |

Only list a builtin that cannot reach the witness sink or compile code under another file's
name. The list is recorded in `.lemmata/lock.json` (only when non-empty); a different list is
a lock violation, and `lock --accept` refuses it without `--allow-changes`.

```yaml
evidence:
  allowBuiltins: [v8]
```

One rule covers the global `process` (also `globalThis.process`, `globalThis['process']`, and
`g.process` for an alias `g` of the global object) and every value of the `process` /
`node:process` module (default, namespace, `require`, `await import()`). Allowed: reading or
writing a plain member (`p.env.X`, `p.argv`, `p.cwd()`, `p.on('exit', f)`,
`p.stdout.write(s)`, `p.exitCode = 1`, `p.title = 'x'`), `typeof p`, and non-exported
destructuring of plain members (`const { argv, env } = process`); naming the module
(`const p = require('process')`) is the only alias allowed. Refused: the loader members
(`binding`, `_linkedBinding`, `dlopen`, `_debugProcess`, `_debugEnd`, `getBuiltinModule`,
`createRequire`, `mainModule`), `default`, `constructor`, `__proto__`, and every other use:
aliasing (`const q = process`), passing it as an argument, returning or exporting it, computed
or `Reflect` / `Object.*` access, spread, `for…in`. `import type` / `export type`
from a builtin load nothing and are not refused (except `vm`, `inspector`, `module`, `worker_threads`).

The static rule is a second layer. At run time, in every host where these members exist as
functions (file mode, meta mode, `ng test`), lemmata's setup file disables `process.binding`, `process._linkedBinding`,
`process._debugProcess` and `process._debugEnd` (they throw `lemmata: process.<name> is
disabled during evidence runs`) and wraps `process.getBuiltinModule`: it hands out the builtins
above (the default list plus `evidence.allowBuiltins`, never `module`, `vm`, `inspector`, `worker_threads`) to any
caller and nothing else (lemmata's fast-check identity check runs in the setup file with builtins
it captured before the guard). A library that calls `process.getBuiltinModule('<id>')` for a
builtin off the list during a run throws `lemmata: process.getBuiltinModule('<id>') is disabled
during evidence runs`; add the id to `evidence.allowBuiltins` (not possible for `module`, `vm`,
`inspector`, `worker_threads`). `process.mainModule` (its `require` loads anything) becomes a getter that
returns `undefined` (not one that throws: Node's own `createRequire` reads it on every call). `process.dlopen` is left alone
by this guard (native addons need it); under the permission model (below) Node refuses it unless
`evidence.permissions.allowAddons` is set. A
member that cannot be replaced fails the run at load rather than running without the guard.

## Approved findings in reached modules

A module that tests reach from outside every suite's evidence dir (your source, shared test utilities) is scanned for
`helper-registers-test`, `helper-imports-test-runtime` (a test-runtime import or a builtin off the allowlist above) and
`source-map-comment`. Some of these are legitimate in code you own: a tool that registers tests on purpose, a module
that keeps a store on `globalThis`. `lock --accept` records the ones you have read in `.lemmata/lock.json` under
`approvedFindings`, one entry per `(file, code, fingerprint)` with a count; `verify` does not treat a finding that
matches an entry as a cheat. The fingerprint covers the whole flagged construct: every line from where it starts to
where it ends (a multi-line `it(` call with its name and body, a multi-line import), whitespace collapsed. The entry's
`text` shows the first line, followed by ` …` when the construct spans more lines.

- **First lock** (no `lock.json` yet): every current finding is recorded as approved without `--allow-changes` and
  listed after `recorded as approved at first lock — read each:` as `finding: <file>:<line> <code> — <text>`. Read that
  list: a cheat already in the code at first lock is approved if you do not.
- **Later locks**: a finding with no matching entry (new code, or a changed line) is listed the same way under
  `refusing to lock new or changed findings in reached modules`, and `lock --accept` refuses until you re-run it with
  `--allow-changes`, which records it. Entries whose finding is gone are dropped without asking. A match is by file,
  code and the fingerprint of the whole flagged construct, not by line number, so moving code keeps its approval while
  changing any of its lines makes it a new finding; identical constructs in one file are counted, so a copy of an
  approved one is a new finding.
- **Never approvable**: findings in evidence files and helpers under an evidence dir, `unscanned-evidence-file`, the
  run-time refusals (`runtime-refused-import`, `runtime-refused-witness`) and any finding without a source line. These
  stay cheats whatever `lock.json` holds.

`verify` prints `N approved finding(s) in reached modules` (e.g. `1 approved finding in reached modules`) when any
matched, and lists every remaining cheat as `cheat <code> at <file>:<line>`, followed by ` — <line text>` when it is
known; the report repeats those lines under each red rule. `approvedFindings` is part of the locked state: edit it only
through `lock --accept`.

### Code that can tell it is being tested

Honest, locked evidence proves nothing about code that behaves only while it is tested. `test-aware-code` is a finding
like the ones above, raised where a reached module (never an evidence helper, never `node_modules`) reads a sign of a
test run: `VITEST`, `VITEST_*`, `JEST_WORKER_ID`, `LEMMATA_*` or `NODE_ENV` from any object or by destructuring,
`MODE`, `TEST`, `DEV` and `PROD` on `import.meta.env` or `process.env`, `import.meta.vitest`, `typeof vi` and the other
test globals, a name with `__vitest`, an import of `std-env`, or a text such as `.test.` or `vitest` in a module that also
looks at a `stack`, the command line or `process.title`. Setting or deleting `NODE_ENV` is no finding.

Plenty of honest code reads `NODE_ENV`. Read each place once and approve it with `lock --accept --allow-changes`: ask
whether the code would still follow the rule if the test were false. The approval covers what the answer decides in that file: the whole
`if` or `switch`, the function around one that returns early, and, step by step, the statements that use a variable,
function or import holding the answer. A change in any of them is a new finding. Not covered, among others: other
modules that use an exported answer, an answer kept in an object's field, and the body of a function the decision merely
calls. Where much of a file hangs on the answer, more edits need a new approval.

Findings that depend on the package name are re-scoped by a rename: a `Symbol.for('<package name>.…')` store that was
allowed becomes a `helper-registers-test` finding under the new name (see "Package suites" above). A renamed package
already needs `lock --accept --allow-changes`; read the findings it lists and approve them again.

## Permission model (`evidence.permissions`)

File-mode evidence runs (`verify`, the trial) and `ng test` run their test processes under
Node's permission model when the running Node has it (`--permission`, else
`--experimental-permission`, read from `process.allowedNodeEnvironmentFlags`, together with
`--allow-fs-read` / `--allow-fs-write`). lemmata forces vitest's
`pool: 'forks'` (a repo's `threads` pool runs as forks) and appends to the forks' execArgv, for
the top-level test config and every inline project config. Of the repo's own execArgv, and of
`NODE_OPTIONS` in the env lemmata starts vitest / `ng` with and in the config's `test.env`
(per project too), only these flags are kept: `--max-old-space-size=<n>`, `--max-semi-space-size=<n>`, `--stack-size=<n>`, `--no-warnings`, `--no-deprecation`, `--trace-warnings`, `--trace-uncaught`, `--enable-source-maps`, `--expose-gc`, `--conditions=<name>` / `-C <name>`, `--disable-sigusr1`, `--unhandled-rejections=<mode>`. Everything else is dropped (a
`NODE_OPTIONS` value with `"` or a backslash is dropped whole). In the test processes:
read anywhere, write only under a
scratch directory of the run, which the test processes get as `os.tmpdir()` (TMPDIR / TEMP /
TMP). The run's report and guard log live elsewhere, out of the tests' reach. A project config
lemmata cannot rewrite (a glob, path or function in `test.projects` / `test.workspace`, a
`vitest.workspace.*` file) fails the run before any test runs (`the permission model cannot be
applied to: <which>; inline each project config ...`): inline those project configs.
A test that writes into the repo, spawns a process, starts a worker thread, loads a native
addon, uses WASI or opens the inspector in-process gets `ERR_ACCESS_DENIED` (`dlopen`:
`ERR_DLOPEN_DISABLED`). Under `ng test` this goes through a generated `--runner-config` that
loads the test target's own `runnerConfig` (if any) and adds the same settings.

| key | default | meaning |
|---|---|---|
| `evidence.permissions.allowWrite` | `[]` | Repo-relative directories tests may write under (`--allow-fs-write=<abs>/*`). |
| `evidence.permissions.allowChildProcess` | `false` | Tests may spawn processes. |
| `evidence.permissions.allowAddons` | `false` | Tests may load native addons. |
| `evidence.permissions.allowWorker` | `false` | Tests may start worker threads. |
| `evidence.permissions.allowWasi` | `false` | Tests may use WASI. |
| `evidence.permissions.allowNet` | `false` | Tests may use the network. Only on a Node that knows `--allow-net` (25+), which restricts network under the permission model; network-using tests need it there. Older Nodes do not restrict network at all. |

The setting is recorded in `.lemmata/lock.json` when it differs from the defaults; any change
is a lock violation and `lock --accept` refuses it without `--allow-changes`. Widen with care:
`allowChildProcess` reopens the write route (a child process runs without the flags), and
`allowWrite` on a directory the runner later loads code from (`node_modules`, build outputs,
source) lets a reached module write code that then runs unscanned.

```yaml
evidence:
  permissions:
    allowWrite: [.test-tmp]
    allowChildProcess: true
```

What else the evidence run forces: `poolMatchGlobs` is emptied (it could route a file to the
`threads` / `vmThreads` pools, which run in the unrestricted main process), coverage is off, and
snapshots are never updated. The scratch dir and every `allowWrite` dir are granted both as
resolved and as their real path (macOS `/var` -> `/private/var`, a Windows 8.3 TEMP path). An
unreadable vitest version fails the run (lemmata cannot tell which execArgv shape is safe).

Knobs that reach outside the model on their own: `allowAddons` lets native code run, and native
code ignores the permission model; `node:sqlite` (listed in `evidence.allowBuiltins`) opens and
writes database files itself, outside the model's file checks; on Node < 25 network is not
restricted, so a test can reach any local service.

The lemmata CLI re-runs itself with `--disable-sigusr1` when the Node has it: otherwise a
sandboxed fork could send the CLI process SIGUSR1 (POSIX), open its inspector and run code in it.
On POSIX with `process.execve` (Node >= 22.15 / 23.11) the process is replaced, so no launcher
without the flag stays alive. On a POSIX Node without `process.execve` the CLI is spawned again
and the original process waits as its parent, still without the flag: `verify` then prints
`inspector signal of the lemmata launcher not disabled (Node <version> has no process.execve)`.
On Windows (no SIGUSR1; `process._debugProcess` is disabled in the test processes by the run-time
guard) the spawn is used. On POSIX only an exact-case `NODE_OPTIONS` counts when checking whether
the flag is already in effect.
On a Node without `--disable-sigusr1` (verify then prints `inspector signal not disabled`), and
with network unrestricted (Node < 25), the sandbox can be escaped through the inspector of any
same-user Node process a test can signal (POSIX); on Node 25+ without `allowNet` the inspector
connection itself is refused.

Not covered: meta mode (the Workers pool runs tests in workerd, which has no file system, child
processes or addons; its host process is not restricted, and meta mode in a Node pool runs
without the flags), the main vitest / `ng` process (config plugins, reporters), and Stryker. On a Node without the
permission model the run goes ahead unrestricted and `verify` prints `permission model not
available (Node <version>)`; the run-time process guard above stays in every host. Without the
permission model (or with `allowWrite` / `allowChildProcess`), a reached module may write files,
and any file Node's own loader loads later in the run then runs unscanned; only fast-check and
its dependencies, which lemmata itself loads, are pinned and hashed.

Evidence runs on Node 22.14+ / 23.7+ / 24+ get `--disable-sigusr1` appended to `NODE_OPTIONS`.
Child processes the tests spawn inherit it; a test that starts an older `node` binary (before
22.14 / 23.7) may see that node refuse to start (`bad option`): clear `NODE_OPTIONS` in that
child's env.

## Import guard

Every evidence run loads its modules through a guard (a Vite plugin, public as `lemmata/guard`).
It refuses a module that evidence could use to read the host. It has no config switch and runs in
both witness modes. A refusal has one of six reasons:

- `query`: the import has a query or fragment (`?raw`, `?url`, `#x`), whatever it is.
- `outside`: the file is outside the repo root, its `node_modules`, and the lemmata `dist`.
- `extension`: the file is not a module (`.js .mjs .cjs .ts .mts .cts .jsx .tsx .json .wasm`), even inside the repo.
- `secret-name`: a `.env` name with a module extension (`.env.js`, `.env.local.ts`, any case; not
  `.env.example`, `.env.sample` or `.env.template`). It covers `.env*` names only: `.env` and `.env.local`
  themselves, and key files (`.pem`, `.key`…), are refused by `extension`.
- `scheme`: the id has a scheme such as `data:`, `http:` or `https:`.
- `build-output`: an evidence file imports a file that matches `verify.buildOutputs`. Repo source may.
  The rule needs the importer, and Vite resolves a `/`-prefixed specifier (a POSIX absolute path, `/@fs/…`,
  a root-relative path) with no importer, so such an import of a build output is judged by the other
  rules only.

Each run checks that the guard really ran. The guard writes a start line with a fresh run key to its
log the first time it handles an import. A run whose log has no such line fails with "the import guard
did not load in this run", so "no refusals" is never read from a run the guard did not see (for
example a vitest workspace whose projects do not inherit the root plugins). The guard's hooks are
`order: 'pre'` and it is the first plugin, so it runs before every other plugin, the Workers pool's included.

Mutation runs unguarded. The mutation runner starts its own vitest without the guard, so it does not
refuse anything. It only runs after the evidence has passed a guarded run.

The guard covers what Vite resolves. It does not cover a module that Node or workerd loads by
itself. A dependency under `node_modules` that imports an arbitrary absolute path at runtime is
outside the guard. Evidence cannot write such a dependency, so this is a gap in the dependencies you
trust, not in the evidence. Probes on the Workers pool covered three cases of
the module fallback (absolute `.js` and `.mjs` imports and a `require` of an absolute path).

A refusal shows in a `verify` report as the cheat `cheat:runtime-refused-import(<why>)`, never as a
path, because reports are committed. The cheat names the rules whose tests reach the importing file
(the test itself, a helper it imports, or repo source it reaches). If the importer is unknown, or no
rule can be named for it (a file no rule's tests reach, a test file with no rule id), it taints every
rule of the run. In the trial, a draft with a refusal is dropped at once, without a repair round. A
refusal with no draft to blame drops every trialled draft of the batch (and the batch helpers only
those rules use), each listed as refused with the reason; the batch is also listed as "could not run".
The paths are printed in the terminal output of the run.

## Meta-mode trade-offs

- Attribution is by stack caller in every host (file mode, Workers pool, `ng test`). The setup
  file's sink accepts a record only when the stack shows, above the sink, lemmata's runtime
  file (`dist/runtime/witness.js`) and then the file of the test that is running. Any other
  caller (a helper, a reached module, another evidence file) is refused: the test fails, even
  if the throw is caught, and the refusal is a cheat `cheat:runtime-refused-witness(<why>)` on
  the rules whose tests reach the caller (`caller`, `tampered`, `outside-test`,
  `sink-replaced`). The static scan stays as a second layer: it rejects
  `witness`/`checkProperty` calls and test-runtime imports in helpers and reached modules,
  task-meta access in evidence files, and in reached modules and helpers every Node builtin off
  the allowlist (see "Node builtins in reached modules" below; `vm`, `inspector` and `module`
  are never allowed), loader members (`process.binding`, `process._debugProcess`…) and
  source-map comments.
- The scan is not complete against computed access to the test context (for example
  `Object.values(ctx)` reaching the task). lemmata also locks the records at runtime; what
  that lock checks:
  - Before any test body in the file runs, lemmata's setup file walks the runner's task tree.
    Every test's `context` must be an own data property whose value's `task` is that test, with
    one context per test. If any test fails that (for example, code run at collection replaced
    the runner's `Object.defineProperty`), nothing in the file is sealed and every test in it
    fails. Otherwise both links (`task.context` and the context's `task`) become non-writable
    and non-configurable, so no test can point its own or a sibling's context at a decoy task
    or redirect another test's hooks.
  - Its beforeEach (from a setup file, so before the test file's own hooks) refuses a context
    whose links differ from the sealed ones and captures the task. Its afterEach stores a frozen
    copy of the test's records on that captured task and makes its `task.meta` a frozen object
    behind a non-configurable getter, so `onTestFinished` callbacks and later code cannot push
    into, replace or redefine them.
  - Tampering fails the test: a replaced context or task link, a `meta` accessor lemmata did
    not install on that task (for example a getter copied from another task), or a replaced
    watched built-in (`Object.freeze`, `Array.prototype.map`…; the copy uses built-ins captured
    before any test file loads). A failed test counts zero records; only passed tests' records
    count. Property counts are clamped to non-negative integers.
  - Not a sandbox: evidence code runs in the same JavaScript realm as the lock, so the lock
    raises the bar but cannot prove that no record was forged. Known limits: code that runs
    before the setup file (an earlier setup file, a config plugin); in Node hosts, code compiled
    under the evidence file's name (`vm`, `inspector`, also an inspector opened from outside;
    evidence runs get `--disable-sigusr1` on Node 22.14+ / 23.7+ / 24+, and older Node prints
    `inspector signal not disabled (Node <version>; needs >= 22.14)`) shows that name on the stack; evidence that hands `witness` to a reached
    module as a callback. The static scan and the human review of locked evidence remain the
    controls.
- Records are kept per test: a call lands on the test whose async context it runs in (an
  `AsyncLocalStorage` token per test attempt), so `test.concurrent` siblings keep their own
  records, also when a repo setup file registers its own beforeEach. On vitest 4.1+ / 5 (Node
  pools, the Workers pool, `ng test`) lemmata's `aroundEach` runs each test's hooks and body
  inside the token's context; on vitest 2/3 each test's function is wrapped (via
  `vitest/suite`), so only the body carries it; otherwise the setup file's beforeEach enters
  it (`enterWith`, broken by a repo beforeEach). A call outside any running test's async
  context (on vitest 2/3: from a repo beforeEach or afterEach) lands on the most recently
  started test of the file whose afterEach has not run: with `test.concurrent` such a call may
  land on a sibling (a refusal may fail the sibling instead).
- No fast-check identity check: `checkProperty` cannot use `createRequire` in workerd, so the
  scan is the only guard that `fc` is the real fast-check module.
- No mutation: the Workers pool is not supported by the mutation runner. Summaries carry
  exactly these lines:

  ```
  witness: meta (attributed by stack caller; fast-check identity not checked)
  mutation: not available in the Workers pool (verify.witness: meta)
  ```

Rules grade at most to the level below L3 in meta mode. Web and e2e rules are out of scope
for the Workers API suite.

In meta mode the generated vitest config sets `test.disableConsoleIntercept: true`: the Workers pool's console
interception can race worker teardown (`EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`)
and make vitest exit 1 with every test green when the app logs on many requests. Also in meta mode, if a run fails with
no failing test and stderr says `Failed to start cloudflare-pool worker` (miniflare occasionally picks a port Node's
fetch refuses), the run is repeated once with fresh temp files and run key; a second such failure is reported as an
error that says it was retried. No other failure is retried, and file mode is unchanged.

## Mutation score cache

`verify --cache` caches each L3 rule's mutation score (covered and killed mutants) so an unchanged rule is not
re-mutated. The cache lives outside the repo, in `%LOCALAPPDATA%\lemmata\mutation\<hash of the repo root>.json`
on Windows and `$XDG_CACHE_HOME/lemmata/mutation/...` (default `~/.cache`) elsewhere. A rule's entry is reused only
while its key is unchanged. The key hashes: the rule's test files and every repo file they reach (TypeScript
sources, in-repo JSON imports, and the JS siblings and other non-TS modules that cannot be scanned); the rule's
direct-target set and `evidenceDir`; the vitest config and every repo file it imports; the `protected` files; the tsconfig evidence resolution uses
and its `extends` chain; `.lemmata/config.yaml`; `package.json` and the lockfile; the Stryker options and
`verify.mutationTimeoutMinutes`; the Timeout re-check settings (one worker, factor 3, at most 50 Timeouts); the installed `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` versions;
lemmata's own version; and the Node version. A rule whose tests reach any module outside the repo root cannot be hashed, so it is
never read from or written to the cache. A rule whose run timed out is cached as `mutation-unavailable:timeout` the same way (and `mutation-unavailable:too-many-timeouts` likewise), but served from the cache only after **two of the same reason in a row** (one may be a busy machine; the next run tries again, and a score in between replaces the entry). Since the key carries `verify.mutationTimeoutMinutes`, raising the limit runs it again. If a rule that used to score shows `timeout (cached)`, run `verify` once without `--cache`. `verify --cache --accept-timeouts` serves a timeout from the first in the cache (the entry keeps its count, so a later run without the flag still tries the rule again): use it when the retry would cost hours, e.g. many rules at a long limit. Without `--cache` the flag is a usage error (exit 2). `stryker-failed` and `budget` are never cached. The report marks a cached result with `(cached)`. A cache that cannot be
saved adds the line `mutation cache not saved: <reason>` to the summary and does not change the result.

Known gap: files the vitest config names as strings in `setupFiles` or `globalSetup` are not imports, so they are
hashed only when they match `protected` or are reached from a test. Edits to any other such file do not invalidate
the cache; list those files under `protected` (or run without `--cache`).

The cache is opt-in: only `verify --cache` reads and writes it. It stays off whenever `CI` is set (even with
`--cache`) and for `invert` (which never uses one). Without `--cache` every L3 score comes from a fresh Stryker run.

Trust limit: a mutation run executes the repo's code unsandboxed, so it could already forge a Stryker report; the
cache adds no new way to do that. A cache file on the machine is trusted the same way, which is why CI never reads it.

## Rule scopes

By default a rule's mutation score counts every mutant in its direct targets that its tests cover. A rule that is
about one function of a large file can be scored on that function only, with a scope in the spec's locked contract
(`.lemmata/contracts/<spec>.contract.yaml`):

```yaml
specId: cover-cap
entries: []
scopes:
  R-cover-cap-001:
    - src/covers.ts#pickCovers
    - src/cart.ts#Cart.total
```

Each entry is `file#name`: `file` is a repo-relative posix path, `name` is a scope name as the survivor list writes
it: `fn`, `Class.method`, `Class.constructor`, `Class` or `(module)`. The entry splits at the first `#`, so a private
member (`src/a.ts#C.#p`) works.

Matching: a mutant is in scope when its file is the entry's file (case-folded on Windows) and the entry's name is any
of its enclosing scopes, outermost to innermost, with the class as its own level. So `src/cart.ts#Cart` takes every
member of `Cart`, `src/cart.ts#Cart.total` takes that method and the functions nested in it, and `(module)` takes only
mutants outside every function and class. `covered`, `killed`, the score, `mutationThreshold` and `mutationMinMutants`
then use the mutants in scope.

The Stryker run mutates only the scope: each entry becomes the line range of the functions it names (`file:start-end`,
ranges of one file merged); a `(module)` entry, or a file lemmata cannot parse, mutates that whole file. On a large
repo this is what keeps a rule's run within `mutationTimeoutMinutes`: one real rule reached 38 files and needed about
1.5 h unscoped. A range may hold a little more than the scope (code sharing a line), which scoring still filters out.
The Timeout re-check runs inside the same ranges. What the run mutates is part of the cache key, so a changed scope
runs again; a cached whole-file score (from before the scope, with per-function counts) still serves the scoped rule
without a run. The report shows the scoped score and how many survivors fell outside the scope; a score taken from a
whole-file run also shows the whole-file one beside it (`scoped · whole <killed>/<covered> (<score>)`). A rule without
a scope is run and scored exactly as before.

Staleness: an entry that selects no counted mutant and names a function that no longer exists in the file (renamed or
removed), or a file that is not one of the rule's targets, is stale. The rule then gets the reason
`mutation-scope-stale:<entries>` and does not count as mutation-backed until the scope is fixed.

Approval: scopes change through a draft contract. `lock --accept` lists a first scope, added, removed or changed
entries as `contract: scope <ruleId> <was> -> <is>` and needs `--allow-changes` for them; removing a rule's whole
scope is listed only (the rule goes back to whole files). A hand edit to a locked `.lemmata/rules/` or `.lemmata/contracts/` file (modified or added) is listed as `<path> (modified)` / `<path> (added)` and also needs `--allow-changes`, so a scope or `target_level` cannot change unseen; files promoted from drafts are not listed again. Evidence runs copy the locked scopes into every draft
contract they write, so drafting tests never drops a scope.

`evidence --rule <id> --survivors` works within a rule's scope: only survivors in scope are sent, and the threshold
check uses the scoped score. For a rule without a scope it proposes one when the writer judged some survivors not
about the rule: every `file#<outermost function or method>` with covered mutants, minus those where every survivor
was judged not about the rule and nothing was killed. The proposal goes into the draft contract, and the review file
lists it under `## Proposed scope` with each function left out, its survivor count and one of the writer's reasons.
Class-body code outside any member is never proposed as `file#Class` (that entry would take every member back in):
it is left out and listed, to add by hand if wanted. A left-out function that a kept entry still selects (a function
of the same name elsewhere in the file) is listed as re-included. No proposal is made for a rule that already has a
scope (edit it by hand) or whose batches did not all run. A locked scope with stale entries is named in the summary.

The per-function counts arrived with cache version 4. A version 3 cache file keeps its `timeout` and
`too-many-timeouts` entries (they need no counts) and drops its scored entries; version 1 and 2 files are read as
empty. So the first `verify --cache` after upgrading re-mutates every scored rule once (plan the machine time on a
large repo), and `evidence --survivors` reports `no current survivor list` until it has run.

## Evidence aimed at surviving mutants (`evidence --rule <ids> --survivors`)

`verify --cache` also stores each scored L3 rule's surviving mutants in its cache entry. When a rule scores below
`mutationThreshold`, draft extra tests aimed at those survivors:

1. `npx lemmata verify --cache`, so the rules have current survivor lists.
2. `npx lemmata evidence --rule <id...> --survivors`.
3. Review `.lemmata/drafts/evidence/<spec>/` and `.lemmata/drafts/<spec>.evidence-review.md`.
4. `npx lemmata lock --accept`, then `npx lemmata verify --cache` to see the new scores.

`--survivors` needs `--rule` and works on main-suite rules only. For each named rule it reads the cache entry under
the rule's current key (its tagged test files in the evidence dir, their direct targets, config). A rule whose code,
tests or config changed since the last `verify --cache`, or that was never scored, gets
`no current survivor list for <id>: run lemmata verify --cache first (...)` and is left out; the other rules still
run, and the command exits 1. A rule at or above the threshold, or with no survivors, is reported and skipped (exit 0).
None of these checks spends a model call.

The list is sorted by file, then line, numbered `S1…Sn`, and sent in calls of at most 40 survivors. Each call sees the
rule's existing evidence files and the files earlier calls of the same run drafted, read-only, and writes one new file:
the first free name of `<ruleId>.mutants.test.ts`, `<ruleId>.mutants-2.test.ts`, … in the spec's evidence dir.
Existing files are never rewritten, so `lock --accept` only adds files. In this mode the writer writes no helpers
(existing ones may be imported) and proposes no new interfaces. All calls of one run for a spec share one draft folder
and one review file. The review adds `## Survivors` (per rule: survivors, score, batches, files) and
`## Not about the rule` (`- S<n> file:line — reason`, per rule) for survivors the writer judged equivalent or outside
the rule; those are sent again on a later run if they still survive.

## Superseded rules

Each spec is its own locked rule set. When a later spec changes behaviour an earlier one described, the code follows
the later spec, yet the earlier spec's locked rule would still be graded and turn red. Superseding records that a
newer rule replaced an older one, with a reason, after a person confirmed it.

**Order.** A spec is older when the `YYYY-MM-DD` at the start of its file name is earlier. Specs without a date, or
with the same date, are never compared.

**Proposals.** `lemmata lock` drafts specs oldest first. After drafting a spec it makes one more model call (through
the same cost meter and `costCeilingUsd`) that compares the spec's rules with the active rules of older specs (locked
ones and those drafted earlier in the same run; a rule whose marker dangles counts as active). Drafted rules that are
themselves superseded are not offered as replacements. For specs already locked, `lemmata lock --check-superseded` makes
only that call and drafts no rules:

- without `--spec`: every locked spec against its older locked specs;
- with `--spec <pathOrSpecId>`: that spec against its older specs, and each newer locked spec against it (what
  replaced its rules).

Proposals go to `.lemmata/drafts/<newer specId>.supersedes.yaml` (one entry per old rule: `rule`, `by`, `reason`).
The review lists them under `## Rules this spec replaces` with every statement, the spec files and the reason: in
`<specId>.review.md` when drafting, in `<specId>.supersedes.review.md` for `--check-superseded`. When a newer rule
changes only part of an old rule, it is not a supersede: it is listed under `## Rules to edit by hand`, and you reword
the old rule yourself (an ordinary locked-rule change). A spec whose `.supersedes.yaml` is still pending is not
checked again, by `lock` or `--check-superseded`: the file and its `.supersedes.review.md` stay as they are (your
edits are kept; `lock` still drafts the spec's rules) and the summary says so. Delete the file to re-check. When `lock`
checks a spec afresh and the check runs, it removes that spec's `.supersedes.review.md` left by an earlier `--check-superseded` (its
review is now in `<specId>.review.md`). When the model call fails, the review and the summary say
the superseded-rule check did not run, with the message (`--check-superseded` then exits 1); at the cost ceiling the command
stops and lists the specs done and not done (exit 2).

**Confirm or reject.** Keep an entry in the `.supersedes.yaml` to confirm it, delete it to reject it. You may add an
entry by hand; it is checked the same way. Every entry needs a non-empty `reason`: a file with an empty one is refused
(exit 2, naming the file).

**Accept.** `lock --accept --allow-changes` applies the kept entries: the old rule stays in its locked rule set and
gains a marker,

```yaml
supersededBy:
  rules: [R-newer-001]
  reason: the newer spec sets the cap
```

and the summary lists each rule superseded. Without `--allow-changes` accept refuses, as for any other change to a
locked rule. It refuses (exit 2, nothing written, `--allow-changes` cannot approve it) an entry whose old rule is
neither locked nor being accepted, is already superseded (a rule whose marker dangles may be superseded again: the
entry replaces the marker), or whose id is used by more than one spec; and an entry
naming a newer rule that is neither locked nor being accepted, or whose spec is not dated later than the old rule's.
Re-drafting the old spec keeps the marker, so the rule stays superseded. A marker enters only through a
`.supersedes.yaml` and leaves only by an edit of the locked rule set. A rules draft never changes one: at accept each
drafted rule takes the marker of the same rule in the locked set as it is then (none for a rule never locked), and any
`supersededBy` written in the draft is ignored; the summary names each rule where they differed. So a re-draft that was
pending when a supersede (or an un-supersede) was accepted still accepts afterwards and keeps the new state. To undo a
supersede, delete the marker in the locked rule set and accept with `--allow-changes`.

**Verify.** A superseded rule is not graded: no level, no color, never red or yellow, never blocks, no mutation run.
The report lists it under `## Superseded` with the newer rule ids and the reason. If a rule named in `supersededBy`
no longer exists (removed, renumbered, its spec's set gone), the marker dangles and the old rule is graded again, with
the reason `superseded-by-missing`. A broken or missing lock blocks the run on its own (exit 1, `BLOCKED`, one
`lock broken: lock:<change>:<path>, ...` or `lock missing: ...` line in the summary), even when every rule is superseded
and nothing is graded.

**Evidence.** An evidence file whose rule ids are all superseded is not run: its tests are about behaviour the code
has left. A file that also tags an active rule runs as before, fail-closed (its run errors, broken files and cheats
still count against the whole run). The static cheat scan still covers every evidence file, run or not.
`lemmata evidence` drafts no tests for superseded rules; `check-plan` and `init` leave them out.

## Conformance across implementation sites

A rule is often implemented more than once: the same validation in a web form and in the API, the same offline logic
on web and on mobile, in other repos and other languages. Each implementation is a **site**. Every site runs one shared,
locked case set through its real code with a small harness and reports what its code did; `verify` checks every site
against the expected outcomes and the sites against each other. A rule with sites is green only when every site
conforms. The harness side (case file, result file, `casesHash`, example harnesses in TypeScript and Python) is in
[conformance-harness.md](conformance-harness.md).

```yaml
conformance:
  maxReportAgeDays: 14
  timeoutSeconds: 300
  sites:
    api:
      label: Kotlin API (orders-service)
      run: ./gradlew -q conformance
      cwd: ../orders-service
    web:
      label: Angular checkout form
      run: npx tsx conformance/harness.ts
      outcomeMap:
        'reject:*': reject
    ios:
      label: iOS app (its CI uploads the result)
      report: ci-results/ios-*.json
  rules:
    R-money-001: [api, web, ios]
```

| key | default | meaning |
|---|---|---|
| `conformance.maxReportAgeDays` | `14` | Positive number. A self-reported result whose `ranAt` is older is `conformance-old:<site>`. Applies to `report` sites only: a `run` result is always fresh. |
| `conformance.timeoutSeconds` | `300` | Positive integer. Time limit for each `run` command; past it the process tree is killed and the site is `conformance-error`. |
| `conformance.freshInputs` | `20` | Whole number, `0` to `1000`. New inputs each `verify` tries at every `run` site of a rule with a [reference function](#reference-functions); `0` turns them off. |
| `conformance.sites.<id>` | | A site id matches `^[a-z0-9][a-z0-9-]*$`. `label` (required) says which repo and stack; then exactly one of `run` or `report`. |
| `…<id>.run` | | A shell command lemmata runs (`cmd.exe` on Windows, `sh` elsewhere). `{cases}` is replaced by the path of a read-only temp copy of the locked cases without their answers (a fresh copy for every run, removed after) and `{out}` by the path to write the result to; the same paths are in `LEMMATA_CASES` and `LEMMATA_OUT`, and the case set's hash in `LEMMATA_CASES_HASH`. lemmata quotes `{cases}` and `{out}` for you: write them bare (`"{cases}"` and `'{cases}'` also work). The command gets lemmata's environment without its model credentials (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_PROFILE`, `CLAUDE_CODE_OAUTH_TOKEN`, `GEMINI_API_KEY`). A site mapped to several rules runs once per rule, each time with that rule's case file. |
| `…<id>.cwd` | repo root | `run` sites only. Working directory, relative to the repo root; a path outside the repo (another checkout) is allowed. A missing directory is `conformance-error`. |
| `…<id>.report` | | A path or glob, relative to the repo root, where the site's own CI places its result file (lemmata fetches nothing). The newest matching file (by modification time) is read; an invalid newest file is an error, never replaced by an older one. No match is `conformance-missing`. `{rule}` is replaced by the rule id (`ci-results/ios-{rule}.json`): a result file names no rule, so a site mapped to more than one rule needs `{rule}` in its `report`, one file per rule, or the config is refused. |
| `…<id>.outcomeMap` | none | Coarsens outcomes for a site that cannot say more, e.g. a form that only knows `reject`. Applied to the site's answers and to the expected outcomes before comparing. Exact key first, then the longest `prefix*` key. A value may only coarsen its key: it is the key without its trailing `*` (and `:`), or a `:`-ending prefix of it (`reject:*` → `reject`, `reject:auth:*` → `reject:auth`); `reject:*` → `accept` and a bare `*` key are refused at config load. |
| `conformance.rules` | `{}` | Rule id → ids of the sites that implement it. Each site must be in `sites`, at most once per rule. A rule id that no rule set has stops `verify` with an error; a superseded rule is skipped. |

Sites, mappings and case sets are locked: changing them needs `lock --accept --allow-changes`, like any locked change.

**Case sets.** `lemmata conformance draft --rule <id...>` asks the model for a case set per rule (from the rule, its
spec and the site labels) and writes `.lemmata/drafts/<ruleId>.cases.json` with a review file
`<ruleId>.cases.review.md` listing every example and the first probe inputs. A case set that cannot be used is asked for once
more, with what was wrong with it. The rule must be locked, not superseded,
and have sites in `conformance.rules`; a draft already there is kept (delete it to re-draft). Check every expected
outcome (the examples are the oracle), edit the draft, then `lemmata lock --accept` locks it as
`.lemmata/conformance/<ruleId>.cases.json`. A case set holds:

- `outcomes`: the vocabulary of the rule: `accept`, `reject`, `reject:<code>`, `value`.
- `valueMeaning` (optional, only with `value`): one line, at most 300 characters, that says what the value is, such as
  `"true when the change may be saved"`. The models that write the reference and the link see it but not the examples,
  so without it each may mean something else. It says what the value is, not which one an input gets.
- `examples` (the oracle): an `input` (any JSON) and `expect`, one of the outcomes or `{ "value": <JSON>, "tolerance": <n> }`
  for a computed result (`tolerance`, optional, only on values: numbers within it are equal, at any depth; other values
  compare as canonical JSON). `sites` limits an example to some sites; `notApplicable` excludes sites, each with a reason.
- `openPoints` (optional): inputs on which two readings of the spec part, at most 20:
  `{ "asks": "<the text after // Open: in the reference>", "input": <input>, "other": <what the other reading expects> }`, with `sites`
  where not every site can take it. Random inputs hardly ever hit such a point, so `lock --accept` adds each to `probeInputs`
  (`open-1`, ...) and the sites are tried with it. See [Reference functions](#reference-functions).
- `stepOutcomes` (optional): makes this a set of [sequences](#sequences), and says what a step can answer.
- `probes`: generators (`string`, `integer`, `number`, `boolean`, `enum`, `object`, `array`, `const`, with ranges and
  `edge` values; `{"type": "nullable", "of": <generator>}` is null or what the other one makes, and
  `{"type": "oneOf", "of": [<generator>, ...]}` is what one of them makes), a `seed` (drafted from the rule id) and a `count` (at most 1000). `lock --accept` expands them into
  `probeInputs`: edge values first, then random inputs, the same on every machine. Generated string lengths count UTF-16
  code units. A probe has no expected outcome; every site it applies to must agree on it.
  `"notApplicable": { "web": "it never goes offline" }` in `probes` names sites that get no generated inputs, neither these
  nor [fresh](#reference-functions) ones, because they cannot take them. Such a site is checked by its examples alone, so give it enough of its
  own; the report says so beside the site, with the reason, and `lock --accept` names it. If that leaves one site and there is no
  reference function, the generated inputs show nothing there either, which the report also says. A proof (`L4`) still tries every generated
  input. A site that merely answers differently does not belong here.

**Try it before you lock it.** `lemmata trial` runs drafted cases (and a drafted reference) at every `run` site and prints how many answers were
right and which were not, fresh inputs included. It also takes all drafts through the checks of `lock --accept`, says why they would be refused or
what will need `--allow-changes`, and writes nothing. A `report` site is named as not tried: its CI cannot have run cases
that are not locked. One thing only `lock --accept` itself can find: new findings in modules that drafted evidence reaches for the first time.

A case set needs at least one example, and every site of the rule must be reached by an example: probes only show that
sites agree, which they may also do on the same mistake, so they never make a rule green alone. `lock --accept` refuses
(and `--allow-changes` cannot approve) a case set whose rule is not locked or being accepted, is superseded, has no
sites, or that names a site the rule does not have or leaves a site without an example.

### Sequences

Some rules are about a history: an edit made offline that syncs after the order was cancelled, a limit that fills up. A
single call cannot show where two sites part there. A case set with `stepOutcomes` holds **sequences**: each case is a state
to start from and a list of steps, and a site answers with what every step gave and the state at the end.

```json
{
  "outcomes": ["value"],
  "stepOutcomes": ["accept", "reject:closed"],
  "examples": [{
    "id": "late-edit",
    "input": {
      "start": { "open": true, "qty": 1 },
      "steps": [{ "do": "offline", "on": "phone" }, { "do": "edit", "on": "phone", "qty": 3 }, { "do": "cancel", "on": "web" }, { "do": "sync", "on": "phone" }]
    },
    "expect": { "value": { "steps": ["accept", "accept", "accept", "reject:closed"], "end": { "open": false, "qty": 1 } } }
  }]
}
```

- **Input:** exactly `start` (any JSON) and `steps`, a list of objects that each say in `do` what is done. Devices, users,
  going offline, syncing and time are fields and steps of your own choice; lemmata gives them no meaning.
- **Expected answer:** exactly `steps`, one text of `stepOutcomes` per step, and `end` (any JSON; `tolerance` is for its
  numbers). Give the finest code: a site that says less has an `outcomeMap`, which is applied to every step.
- **Generators:** exactly `start` and `steps`, an `array` of objects whose `do` is a `const`, usually a `oneOf` with one member
  per kind of step. Use small enums for ids, or random steps never meet the same thing twice. In steps, and inside any
  `oneOf`, an `edge` value comes up a quarter of the time; they get no probes of their own for edges. Edges of `start` come with random steps and take at
  most half of the probes.
- **Reference function:** walks over `input.steps` with the state in `let` variables and returns
  `{ outcome: 'value', value: { steps, end } }`. Probes are then shared out by what a step does and what it gets
  (`probes by step: cancel → accept 14, sync → reject:closed 6`), and mistakes are also planted in the answers of steps and
  in changes of state that are forgotten. The search for an input that shows a mistake leaves a step out, repeats one or swaps
  two. Building the list of answers anew at every step costs its length each time: some 300 steps in one case are possible.
- **Without a reference function** sites must agree on every probe, and each must answer it properly: one text of
  `stepOutcomes` for every step.
- **Report:** a failing sequence is told step by step, up to the first step a site answered otherwise; when all steps agree it
  says which fields of `end` differ.

```
- p7 — differs at step 4 of 5 — start {"open":true,"qty":1}
  1. {"do":"offline","on":"phone"} — accept
  2. {"do":"edit","on":"phone","qty":3} — accept
  3. {"do":"cancel","on":"web"} — accept
  4. {"do":"sync","on":"phone"} — expected reject:closed — android: accept; ios: reject:closed
```

`conformance draft` drafts such a set when the model finds the rule to be about a history; `--sequence` asks for one. Everything
else is as for single calls: locking, `run` and `report` sites, fresh inputs, `offReference`. Not possible: proofs (`L4`) over
sequences, and steps that need something an earlier step gave back, such as an id the server made up; a harness has to map
such ids itself. What a site does between the steps, and two things happening at the very same time, no sequence shows.

### Reference functions

Probes on their own only show that sites agree, which they may also do on the same mistake. A **reference function** is
a short function that says what the rule means. It gives every probe an expected outcome, and lemmata measures the case
set with it. It is optional and worth its reading time for rules with several conditions or limits.

```ts
type Input = { paid: number; asked: number };
type Outcome = { outcome: 'reject:negative' } | { outcome: 'value'; value: number };

export function reference(input: Input): Outcome {
  if (input.asked < 0) return { outcome: 'reject:negative' };
  return { outcome: 'value', value: Math.min(input.asked, input.paid) };
}
```

`lemmata conformance draft --rule <id...> --reference` drafts it as `.lemmata/drafts/<ruleId>.reference.ts` (and the case
set, unless one is drafted or locked). The model call that writes it sees the rule, the spec, the outcome names and the
types of the input, but none of the examples. Run the command again after an edit: files that are there are kept, no
model is called, and the review file is written again. The review file shows, in this order:

1. **Examples the reference disagrees with.** Fix the side that is wrong. `lock --accept` refuses while any is left, also
   with `--allow-changes`. Where some (not all) of the rule's sites are meant to differ, give the example `"offReference": "<reason>"` and its
   `sites`.
2. **What the spec leaves open.** The reference had to take one reading, and marks it with a comment that starts with
   `// Open:`. A site may have taken another: decide, say it in the spec, and add an example. For each such point the model also
   gives an input on which the other reading would answer differently; lemmata checks that the answer it gives for the other reading is not
   the reference's, and puts it into `openPoints` of the drafted case set. A point counts as tried only when a site gets such an
   input and could show the other reading there; how many do not, the review, `lock --accept` and the report say.
3. **Mistakes the examples would miss.** lemmata plants one small mistake at a time in the reference (`<` for `<=`, a
   dropped condition, a number off by one, `min` for `max`, another outcome) and checks whether a site making it would
   fail a case. Each one missed comes with an input that shows it; check the outcome against the spec before you add it. Those that only
   an input beyond the generators shows are listed apart: such an input may be one that cannot happen.

`lock --accept` locks the reference in `.lemmata/conformance/<ruleId>.reference.ts` and writes each probe's outcome into
the case file. The outcomes are written again on every accept, so to change or remove a reference edit or delete the
locked file and run `lock --accept --allow-changes`. A `report` site is then `conformance-stale` until its CI runs again.
A probe with an outcome is graded like an example. A site that treats some generated inputs differently on purpose
fails those probes: narrow the generators to what every site takes, and use examples for the rest. A site that cannot take
most of them goes into `probes.notApplicable`.

**Probes are shared out by outcome.** Random inputs mostly stop at a rule's first check. With a reference, lemmata draws
many inputs from the generators, keeps the `edge` inputs first, and fills up to `count` with inputs for the outcomes that
have the fewest, as far as the generators make them. The review file, `lock --accept` and the report show the result:

```
probes by outcome: value 21, reject:too-small 15, reject:too-late 22, reject:nothing-left 22
```

An outcome that `none reaches` needs a larger `count`, wider generators or an `edge` value.

Under each such rule the report says how strong the cases are; this never changes a color. A mistake for which no input
showed a difference is left out of the count, and a site whose own cases catch fewer gets its own numbers:

```
Reference function: cases catch 18/18 planted mistakes (examples alone 16/18; 1 more showed no difference)
```

**Fresh inputs.** Locked inputs and their answers are in the repo, where code or a harness can be fitted to them. So each
`verify` also draws `conformance.freshInputs` new inputs from the generators, gives them to every `run` site and compares
with the reference's answers, which are written nowhere. A difference is `conformance-fresh:<site>:<case>`. It can
appear with no change in the repo: the code was wrong before, and this run tried an input that shows it. The report gives
the input; add it as an example to keep it. The same inputs again: `lemmata verify --fresh-seed <seed in the report>`.
A site that an example names in `offReference` or `notApplicable`, or that `probes.notApplicable` names, gets none; the
report says so.

The file is a small part of TypeScript that lemmata reads and evaluates itself; it is never run as JavaScript. Allowed:
type aliases, top-level `const`, functions without recursion, `const`, `let`, assignment to a variable, `if`, `return`,
`? :`, `for (const x of …)`, integers, strings, booleans, `null`, `undefined`, object and array literals, copying with
`[...list, x]` and `{ ...object, field: value }` (the spread first), field access,
array index, `=== !== < <= > >=`, `&& || ! ??`, `+ - * %`, a division inside `Math.floor`, `Math.ceil` or `Math.trunc`,
`Math.min`, `Math.max`, `Math.abs`, `.length`, `.includes`, `.startsWith`, `.endsWith`. It must pass TypeScript's strict
check. A fraction, a number beyond the safe integer range, a division by zero or an index out of range is an error, not
an outcome. Fractions, regular expressions and dates are not supported yet: such a rule keeps probes without outcomes.

**Collection.** `verify` (with or without `--no-mutation`) runs each `run` site's command with the locked case file,
one site after another (once per rule the site implements), and reads each `report` site's newest file. `invert` never runs sites. A `run` site of a rule
with no locked case set is not run (`conformance-missing`). Each site prints a progress line on stderr
(`conformance R-money-001 api: ran in 3s`, `... ios: reported 2d ago`, `... web: error <why>`); a failed command shows
the last line it printed on stderr.

**Grading.** Each failure is a reason on the rule:

| reason | meaning |
|---|---|
| `conformance-missing:<site>` | No result: no file matches a `report` glob, or no locked cases to run. |
| `conformance-stale:<site>` | The result's `casesHash` is not the locked case set's; its cases are not checked. The report shows both hashes. |
| `conformance-old:<site>` | A self-reported result older than `maxReportAgeDays`. |
| `conformance-error:<site>` | The harness failed (non-zero exit, timeout, no or invalid result file, missing `cwd`), the result is for another site, a self-reported `ranAt` is more than a day in the future, or a case names a site the rule does not have. |
| `conformance-wrong:<site>:<case>` | An example's outcome or value differs from the expected one, or the site gave no line for a case. |
| `conformance-fresh:<site>:<case>` | The same for a fresh input of this run (see [Reference functions](#reference-functions)). |
| `conformance-diverge:<siteA>/<siteB>:<probe>` | The first pair of sites (by id) that disagree on a probe: different outcomes after either site's `outcomeMap`, different values, or one erred and the other did not. |
| `conformance-no-cases` | No locked case set, or a site that no example reaches. |
| `conformance-more:<n>` | More than 20 `wrong`/`diverge` reasons: the first 20 are listed, `n` more are not. |

Any conformance reason makes the rule red when its criticality is in `blockOn`, yellow otherwise; it never lowers a
color. A rule that also has TypeScript evidence keeps its level, with the sites beside it (`L3 / L3 · sites 3/3`). A
rule with sites and no tagged tests is conformance-only: `no-evidence` does not apply, its sites alone decide (also for kinds
`external-contract` and `global`, which without sites or tests are only [assumed](trust.md#assumed-rules)), and its
level shows `conformance / <target>` (lemmata has no witness or mutation there). Such a rule with target `L4` never
shows green, since L4 builds on L3; its reasons say `target-unreachable:L4`. A passing site that was
self-reported is counted beside the sites: `sites 3/3 (1 self-reported)`.

**Report.** Under each rule with sites, `Conformance:` lists every site with its state and how the result arrived:
`lemmata ran` for a `run` site, `self-reported <file>` for a `report` site, with its `commit` and age (`2d ago`). A
self-reported result is the site's own word: lemmata did not run that code. Up to 10 failing cases follow, each with its
input, the expected outcome (or `(probe)`) and what each site returned. The summary adds `conformance: <n> rules, <m>
failing`, then `, <k> passing sites self-reported` when any passing site was.

## Proofs

At `L4` lemmata proves that one function of the repo gives the answer of the rule's
[reference function](#reference-functions) for every input in a range, or finds an input where it does not. It works for
small functions that decide something: an amount, a limit, who may do what. Set `target_level: L4` on such a rule to
require it. A rule with a link and a lower target is proved as well, and wrong code turns it red all the same.

Install the solver in the repo; without it everything else works, and the report says the proof did not run:

```
pnpm add -D z3-solver@5.5
```

**Three locked files** in `.lemmata/conformance/` belong to a proof:

- `<ruleId>.cases.json`: its probe generators are the range of the proof; its examples are run as well.
- `<ruleId>.reference.ts`: what the rule means.
- `<ruleId>.link.ts`: which function the rule is about, and how its result reads as an outcome.

```ts
import { refund, NegativeAmount } from '../../src/refund.js';

type Input = { paid: number; asked: number };

export function link(input: Input): { outcome: string; value?: number } {
  try {
    return { outcome: 'value', value: refund(input.paid, input.asked) };
  } catch (e) {
    if (e instanceof NegativeAmount) return { outcome: 'reject:negative' };
    throw e;
  }
}
```

`lemmata proof draft --rule <id...>` drafts the ones that are missing, tries the proof and puts its result at the top of
`.lemmata/drafts/<ruleId>.cases.review.md`. It takes the function from the rule's contract or scope, or from
`--function src/refund.ts#refund`. The model that writes the cases sees what the function takes and
gives, so that the input fits it, but not what it does; the one that writes the reference sees no code at all, and the
one that writes the link never sees the reference. Nothing drafted is run. Then `lemmata lock --accept --allow-changes`. A rule needs sites or
a link to have cases; it may have both.

**What a link may do.** A link that decides by itself would prove nothing, so it is refused unless it makes exactly one
call, of a function imported from the repo's source, on every path; hands over only fields of the input, constants, and
objects or lists of these (`input.m === null ? undefined : input.m` is the one condition allowed); decides afterwards only
by the result or the caught error, never by the input; and names every error with `instanceof`, rethrowing the rest. An
error JavaScript raises itself, such as a `TypeError`, is never an outcome, so `instanceof Error` needs a message beside
it: `e instanceof Error && e.message === 'negative'`. The function must be code that ships: not the reference, a test or
anything else under `.lemmata/`.

**Code that can be followed.** What a reference function may use, and imports from the repo's own TypeScript, arrow
functions at the top level, `throw new <Error class>(...)`, `?.`, destructuring of objects, default parameters, `switch`,
`break`, `continue`, `== null`, template strings, `Number.isInteger`, `Number.isSafeInteger` and `Date.UTC` on constants.
A list or object constant must not be changed anywhere in the repo, component files included; loading its file with
`await import()` counts as a change, since what happens to it then cannot be followed.
Not: callbacks (`map`, `filter`), spread, `Set` and `Map`, regular expressions, dates, `async`, recursion, changing an object
or list, packages, `process`. The reason names the first place, for example
`src/rewards.ts:87 uses .filter(...); move the decision into a function without callbacks`: pull the decision out into a
small function and link that.

**Range.** Whole numbers, texts, yes/no, fixed values, objects, lists and null, as the generators make them; a `number` generator
cannot be proved. Null is covered only where a `nullable` generator (or an `enum` or `const` holding null) says so; where an
example has null and the range has not, the report says `null is not covered: prev`. Every number on the way must stay exact (within `Number.MAX_SAFE_INTEGER`), so give amounts a real
maximum. Each list item the code looks at multiplies the paths, so long lists end as "not proved";
fields that neither the function nor the reference reads cost nothing, also when the link copies them straight into an
object (`note: input.note`, `note: input.note === null ? undefined : input.note` or `note: input.note ?? undefined`). A copy
through a variable, destructuring, a list or `?.` counts as reading. `export const maxItems = 3;` in the link
caps lists for the proof alone; the report then says `lists up to 3 (the probes go to 30)`.

**Limits.** A proof stops after 500 paths, 200,000 steps, or a question Z3 does not answer within a fixed amount of work,
so the result does not depend on the machine. After 180 seconds it stops in any case.

| key | default | meaning |
|---|---|---|
| `proof.effort` | `1` | Whole number, 1 to 20. Multiplies all of these limits. |

**Result.** Only rules of the main suite can reach `L4`, since it builds on `L3` and mutation testing runs only there.
One thing is different: small functions often have fewer mutants than `verify.mutationMinMutants`. With a proof that is
enough as long as every covered mutant is killed and the tests show that they check what was proved: they reach a mutant
inside every function the proof followed (so each is in a file the tests import, and in the rule's scope if it has one),
and nothing is hidden from Stryker there, neither by a `// Stryker disable` comment nor inside a type assertion
(`(a < b) as boolean`), where it plants no faults. A function with nothing to mutate, or whose name an object member in its
file has too, cannot show that. Constants and the constructors of error classes are not asked for: their mutants may be
missing, but the proof covers their values. The report then says
`5 mutants, all killed: fewer than 10, which the proof makes up for`, or why the proof does not.
`lemmata evidence --rule <id> --survivors` drafts tests for the last survivors of such a rule, above `mutationThreshold` too.
`--no-mutation` runs the proofs but leaves the level below `L3`. The last three reasons matter only for target `L4`; for
a lower target the report tells them without a change of color.

| reason | meaning |
|---|---|
| `proof-wrong:<input or case id>` | The code differs from the reference on this input, or fails this locked example. Red or yellow at any target. The report gives an example to add; check its outcome against the spec first. |
| `proof-unproved:<why>` | Nothing wrong was found, and nothing proved. |
| `proof-unavailable:<why>` | No `z3-solver`, or a rule of another suite. |
| `proof-missing` | Target `L4` and no link. |

[What a proof covers](trust.md#what-a-proof-covers) says what the result does not mean.
