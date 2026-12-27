# lemmata

Check AI-written code against locked spec rules.

lemmata reads your spec documents, drafts rules from them with an LLM, and lets you review and lock those rules. It then drafts evidence tests tagged with a rule id, and `verify` runs them and grades how well each rule is proven. Each rule in a spec is a lemma that needs its own proof.

## Levels

`verify` grades every locked rule. The levels it can award:

| level | meaning |
|---|---|
| L0 | no proof: no evidence tagged with the rule, a failing or skipped test, no witness reached from the rule's own tests, or a forced-red problem (a cheat found in the evidence, a lock violation, a run error, a broken contract) |
| L2 | every test tagged with the rule passes and one of them recorded a witness (`lemmata/witness`) from the rule's own test file, showing it reached the code it claims to check |
| L3 | L2, plus a property test that ran (not mostly skipped) and a Stryker mutation score at or above `mutationThreshold` (default 0.8) over enough covered mutants (`verify.mutationMinMutants`, default 10) |
| L4 | L3, plus a proof that the function the rule is linked to equals the rule's locked reference function for every input in a range the report names ([Proofs](docs/config.md#proofs)); for small functions that decide something, which may have fewer mutants than L3 asks for if all of them are killed |
| `conformance` | a rule implemented only outside this repo's TypeScript tests (other repos, other languages), registered with sites in `conformance.rules` and no tagged tests: green when every site passes the rule's locked case set; shown as `conformance / <target>` |

Rules also carry a `target_level` (L1 to L4). `verify` never awards L1: a target of L1 or L2 asks for L2, a target of L3 for L3, a target of L4 for L4. No rule gets target L4 by itself. A rule below its target reports why (for example `mutation-unavailable:timeout` keeps it at L2) and shows red or yellow depending on its criticality and `blockOn`.

A rule with implementation sites (`conformance` in config: the same rule in an API, a web form, a mobile app) is green only when every site also passes its locked case set; the level then shows the sites beside it (`L2 / L2 · sites 3/3`). See [Conformance across implementation sites](docs/config.md#conformance-across-implementation-sites).

A rule about something outside the repository (kind `external-contract`) or a project-wide principle (kind `global`)
gets no drafted evidence. With no test and no sites it is ⚪ `assumed`: listed apart, never green, and it does not block.
[What a green result means](docs/trust.md) says what lemmata claims, what it trusts and what it does not cover.

## Requirements

- Node >= 20.16
- vitest in the repository you check (the evidence tests are vitest tests)
- Stryker, for L3 mutation scores (10.1.1 or later with vitest 5)
- `z3-solver` 5.5, for L4 proofs (optional)
- An LLM backend for the commands that draft (`lock`, `evidence`, `init`, `seed`, `check-plan`); see [LLM backend](docs/config.md#llm-backend) in docs/config.md

## Install

From git:

```sh
npm install --save-dev git+https://github.com/ChuKhaLi/lemmata.git
```

The package builds itself on install (`prepare` runs `tsc`) and provides the `lemmata` command plus two imports: `lemmata/witness` (used by evidence tests) and `lemmata/guard`.

## Quick start

Run these from the root of the repository you want to check. Every command takes `--root <dir>` (default `.`).

```sh
lemmata init                  # optional: audit existing code against the spec rules
lemmata lock                  # draft rules from your specs; review the drafts
lemmata lock --accept         # promote the reviewed drafts to locked rules and hash them (no LLM calls)
lemmata evidence              # draft rule-tagged evidence tests and an interface contract; review them
lemmata lock --accept         # lock the evidence you reviewed
lemmata verify                # run the evidence and print each rule's level
```

Changing or removing an already-locked rule, or changing locked evidence, needs `lock --accept --allow-changes`. So does
re-locking after any other locked file changed since the last lock, `.lemmata/config.yaml` and protected test setup
included, even when there are no drafts to promote, and so does a new or changed finding in a module the tests reach (the
first lock records those as approved and lists each one to read; see
[Approved findings in reached modules](docs/config.md#approved-findings-in-reached-modules)). To re-lock an edited config
while drafts are still under review, use `lock --accept --keep-drafts --allow-changes`: it promotes no drafts.

When a newer spec changes what an older spec said, `lock` proposes which older locked rules the newer rules replace;
confirm them in the review and accept with `--allow-changes`. For specs already locked, run
`lemmata lock --check-superseded [--spec <pathOrSpecId>]`. A superseded rule is no longer graded; see
[Superseded rules](docs/config.md#superseded-rules).

Specs are read from `docs/superpowers/specs/*-design.md` (the rule set id is the file name without `-design.md`); `check-plan` reads plans from `docs/superpowers/plans/*.md`.

## Commands

| command | what it does |
|---|---|
| `lemmata lock [--accept] [--allow-changes] [--keep-drafts] [--check-superseded] [--spec <pathOrSpecId>]` | draft rules from specs (and propose which locked rules of older specs they replace); with `--accept`, lock reviewed drafts (`--keep-drafts`: promote none, only re-lock already-locked files); `--check-superseded` only proposes replaced rules for specs already locked and drafts no rules (see [Superseded rules](docs/config.md#superseded-rules)) |
| `lemmata evidence [--spec <specId>] [--rule <id...>] [--suite <name>] [--all] [--survivors] [--trial]` | draft evidence tests from locked rules: by default the blocking rules (criticality in `blockOn`) that have no evidence yet, `--all` adds the others, `--rule` names exactly which; prints the number of rules and an estimated cost first, and stops before any call when the estimate is above `costCeilingUsd`; `--trial` also runs the drafts against the current code before review (off by default; `evidence.trial: true` in config sets it too); `--survivors` aims new tests at the surviving mutants of the last `verify --cache` |
| `lemmata trial [--spec <specId>] [--suite <name>]` | try everything waiting for review in `.lemmata/drafts/` before you lock it: whether `lock --accept` would take the drafts and what it would ask `--allow-changes` for, what every `run` [site](docs/config.md#conformance-across-implementation-sites) answers to drafted cases, and which drafted evidence tests do not pass (`--suite`: only the evidence of that suite). No model call; nothing is locked and no draft changes (edit them, run it again, then `lock --accept`). It runs unreviewed tests with only basic environment variables, and the sites' own commands as `verify` does: not isolation |
| `lemmata verify [--cache [--accept-timeouts]] [--no-mutation]` | run the evidence and grade each rule; `--cache` keeps per-rule mutation scores outside the repo (ignored when `CI` is set); `--accept-timeouts` serves a rule whose last mutation run timed out from the cache instead of running it again (a timeout is otherwise retried once); `--no-mutation` skips mutation testing for a quick check (rules grade at most L2; an L3 rule held only by mutation shows `mutation-not-run`) |
| `lemmata conformance draft --rule <id...> [--reference] [--sequence]` | draft each rule's shared case set (`--sequence`: cases of [several steps](docs/config.md#sequences)) with the LLM (`.lemmata/drafts/<ruleId>.cases.json` and a review file); review the expected outcomes, then `lock --accept` locks it in `.lemmata/conformance/`. Every implementation site runs it with a harness ([protocol and examples](docs/conformance-harness.md)) and `verify` grades the sites. `--reference` also drafts a short [reference function](docs/config.md#reference-functions) that gives every generated input an expected outcome and shows which mistakes the cases would miss |
| `lemmata proof draft --rule <id...> [--function <file#name>]` | draft what is missing of a rule's cases, reference function and link to the code, and try to prove the code right (`.lemmata/drafts/`, review, then `lock --accept --allow-changes`); nothing drafted is run. See [Proofs](docs/config.md#proofs) |
| `lemmata check-plan [--plan <path>] [--spec <specId>]` | compare locked rules with an implementation plan and report the rules it does not cover |
| `lemmata init [--spec <path\|specId>] [--expect <file>]` | audit existing code against spec rules (sends code to the model) |
| `lemmata seed <commits...> [--force]` | turn old fix commits into draft patches that bring each bug back at HEAD |
| `lemmata invert [commits...] [--seeds [manifest]] [--mutation] [--at-commit] [--spec <specId>]` | revert old fix commits (or apply approved seeds) in a throwaway worktree and report which rules turn red |

Exit code 0 is a pass, 1 a failed check, 2 a usage or configuration error.

## The `.lemmata/` directory

```
.lemmata/
  config.yaml     settings (backend, cost ceiling, verify, suites, ...)
  rules/          locked rules
  contracts/      interface contracts for the evidence
  conformance/    locked case sets that every implementation site of a rule runs
  drafts/         rules and evidence waiting for review
  seeds/          seeded-bug patches (seeds.yaml)
  reports/        verify, init and invert reports
  lock.json       hashes of everything locked
  costs.jsonl     LLM cost log
```

Evidence tests live outside `.lemmata/`, in `tests/lemmata/` by default (`evidenceDir` in `config.yaml`; each package suite has its own).

Commit `rules/`, `contracts/`, `conformance/`, `config.yaml` and `lock.json`. Drafts, reports and temporary files are working state.

## Configuration

See [docs/config.md](docs/config.md) for the `verify` keys, package suites, conformance sites and how to run evidence in a non-default vitest setup.

## Development

The test suite runs real vitest, typescript and Stryker inside fixture repos, and each fixture has its own lockfile.
After `pnpm install` at the root, install the fixtures once:

```bash
for d in ev-repo l3-app sample-app pkg-suite-app/packages/api; do (cd test/fixtures/$d && pnpm install --frozen-lockfile); done
pnpm exec tsc --noEmit
pnpm test
```

Without the fixture installs, a few hundred tests fail with `typescript not found` or `Cannot find package 'vitest'`.
A full run takes about 30 minutes.

## License

MIT
