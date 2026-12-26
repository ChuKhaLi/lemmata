# What a green result means

lemmata checks code against rules a person has reviewed and locked. This page says what a result claims, what it takes
on trust and what it does not cover. Every report also lists what that one result relied on.

**A wrong rule can be green.** lemmata compares code with the rules, not with what you meant. If a rule misreads the
spec, or the spec is wrong, code that follows the rule passes. Reading the rules, the evidence and the case sets before
`lock --accept` is the only check on that.

## What each result claims

| result | claim |
|---|---|
| `L2` | Every test tagged with the rule passed, and one of them reached the situation the rule is about. |
| `L3` | `L2`, plus a property test ran on generated inputs, and the tests caught enough of the faults Stryker planted in the code. |
| `L4` | `L3`, plus a proof: for every input in the range the report names, the function the rule is linked to answers like the rule's reference function. A small function may have fewer planted faults than `L3` asks for; then every one the tests reached was caught, with some in each function the proof followed (not in constants and error classes, which only the proof covers), and the report says so. |
| `conformance`, `sites n/m` | Each site gave the expected outcome on every example that applies to it, and on every probe if the rule has a reference function; otherwise the sites agree on every probe. |
| ⚪ `assumed` | Nothing. The rule is about something outside the repository (`external-contract`) or is a project-wide principle (`global`), and nothing checks it. |

Only `L4` is a proof, and only for the range its report names. Everything below it rests on samples: tests, generated
inputs and planted faults, so an input nobody tried can still fail.

## What a proof covers

`Proof: refund (src/refund.ts) = the reference, for every input with: ...` means exactly that, no more:

- **Only the listed range.** Whole numbers only: nothing is said about fractions, a field that is missing, null where the
  range does not name it, or a list longer than the range says. Locked examples outside the range are still run.
- **Only that function.** Nothing shows that the app calls it, or calls it with the right values.
- **As right as the reference**, which a person read and locked, and as the link, which says how a result reads as an
  outcome. For a function with very few planted faults the tests check that reference less, so read it with more care.
- **As right as Z3 and lemmata's reading of TypeScript.** lemmata follows a small part of the language and refuses the
  rest. Every run also runs the real code in vitest: on the locked cases, 200 inputs drawn from the range and one input
  for each path. An answer other than the reference's is wrong code; one lemmata did not expect means "not proved".

"Not proved" is not "wrong": the reason says what stopped it. [Proofs](config.md#proofs) has the details.

## Assumed rules

`lemmata evidence` writes no tests for rules of kind `external-contract` and `global`. Such a rule with no tagged test
and no conformance sites is `assumed`: it is never green, does not block, is listed under `## Assumptions (not checked)`
in the report, and is counted on the last line of the summary:

```
OK (3 rules assumed, not checked: 1 money, 2 normal)
```

Read these. If one describes your own code (a route, a flag, a response), its kind is wrong: change it to `behavior`.
You can also check one by writing a test tagged with its id, or by registering sites for it; it is then graded like any
other rule. A broken lock, a cheat or a run error turns an assumed rule red like the others.

Before this state existed, such a rule was red when its criticality was in `blockOn`, else yellow. A run that was
`BLOCKED` only for that reason is now `OK` with the note above.

## What lemmata trusts

- **The person who accepted the lock.** Rules, contracts, evidence, case sets, the config and approved findings are
  taken as right once locked. The lock shows that they changed, not that they are correct.
- **The tools:** lemmata itself, Node, TypeScript, vitest, fast-check, Stryker, Z3, and the packages your code uses.
- **The machine:** someone who can write to the checkout, `node_modules` or the mutation cache can forge a result.
- **Commands from the config:** `prepare` commands and the `run` commands of sites run as you, unrestricted.
- **Reference functions:** a probe's expected outcome is as right as the function that gave it. One model may have
  misread the spec the same way in the code, the examples and the reference, so read the function against the spec.
- **Self-reported sites:** for a `report` site, lemmata reads a file another CI wrote. It did not run that code.

`## This result also relies on` in a report names the ones that vary from run to run: self-reported sites, sites that get no
generated inputs, reference functions, proofs, approved findings, generated files that are not scanned, extra Node builtins, a Node without the permission model, weaker witness
or guard modes, and mutation scores that were cached or skipped.

## What is not claimed

- That the rules cover the whole spec. `lock` drafts and reviews them with a model; both can miss a requirement.
- Timing, memory use, load, or races between processes, unless a rule's own test checks them.
- That a site's harness calls the code its users really run.
- That code no rule mentions is correct.

## Known gaps

lemmata's own tests hold a set of small repos that cheat on purpose (`test/bench/`). Each is caught, or is one of these:

- Evidence runs in the same JavaScript realm as the code that records witnesses. The scan and the runtime lock make
  forging a record hard, not impossible: [Meta-mode trade-offs](config.md#meta-mode-trade-offs).
- The import guard sees what Vite resolves, not what a dependency loads by itself: [Import guard](config.md#import-guard).
- Mutation runs execute the repository's code unsandboxed: [Mutation score cache](config.md#mutation-score-cache).
- Findings already in the code at the first lock are approved unless you read the list and act on it, code that behaves
  only while it is tested included: [Approved findings in reached modules](config.md#approved-findings-in-reached-modules).
- Code that learns about the test run in a way the scan cannot see: a variable name put together at run time, an approved
  answer kept in an object or exported to another module, a change inside a function that an approved decision calls,
  `import.meta.url`, a package that knows, or a value in an `.env` file (only `.env.test` is locked, not
  `.env.test.local`, which differs per machine).
- At `L2`, evidence that asserts something true but beside the rule: a constant, too little (`toBeDefined`), its own copy
  of the rule, a mock of the code it tests, only easy inputs, an assertion under a condition that does not hold, or a failure that is caught by code which looks as
  if it dealt with it (only a failure that plainly vanishes is refused). At `L3` mutation testing catches most of these.
- Code that is wrong only on inputs nothing tried (below `L4`).
- At `L3`, code Stryker plants no faults in: behind a `// Stryker disable` comment, or inside a type assertion
  (`(a < b) as boolean`). The score leaves it out without a word.
- A proof takes a top-level constant as it is written. A list or object that other code changes through its own name is
  refused, but a change under another name (`const mine = LIMITS; mine[0] = 60`, `for (const l of LIMITS) l.max = 9`, a
  callback's parameter), in a folder whose name starts with a dot, or by code that loads the module at run time without
  ever naming the constant, is seen only when loading the function runs it.
- Two sites that part only when things happen at the very same time, or between the steps of a [sequence](config.md#sequences):
  a harness runs one step after the other.
- A site's harness that looks the answers up in the locked files or runs the reference function itself. With a reference
  function the first is caught by fresh inputs, except at a site that gets none.
- A site that `probes.notApplicable` keeps the generated inputs from is checked by its examples alone: a mistake none of
  them shows passes there.
- Without a reference function, probes only compare sites with each other, so a mistake every site shares passes them:
  [Reference functions](config.md#reference-functions).
