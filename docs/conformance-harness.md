# Conformance harness protocol

A rule implemented in more than one place (an API and a web form, a web app and a mobile app) has one **site** per
implementation. Every site runs the rule's locked case set through its real code with a small program, the
**harness**, and writes one result file. `lemmata verify` checks each site against the expected outcomes and the sites
against each other. Sites, case sets and grading are configured as described in
[Conformance across implementation sites](config.md#conformance-across-implementation-sites); this page is what a
harness reads and writes, in any language.

## Input: the case file

The locked case set of rule `R-x-001` is `.lemmata/conformance/R-x-001.cases.json` (plain JSON, UTF-8, no BOM):

```json
{
  "protocol": 1,
  "rule": "R-money-001",
  "outcomes": ["value", "reject:negative"],
  "examples": [
    { "id": "over", "input": { "paid": 100, "asked": 250 }, "expect": { "value": 100 } },
    { "id": "negative", "input": { "paid": 100, "asked": -5 }, "expect": "reject:negative" },
    { "id": "huge", "input": { "paid": 100, "asked": 1000000000 }, "expect": { "value": 100 },
      "notApplicable": { "web": "the form field takes at most 6 digits" } }
  ],
  "probes": { "seed": 1234, "count": 20, "generators": { "paid": { "type": "integer", "min": 0, "max": 1000 } } },
  "probeInputs": [{ "id": "p1", "input": { "paid": 0, "asked": 0 } }]
}
```

The harness reads `examples` and `probeInputs` and runs each `input` through the real code. The harness reports what
the code did and lemmata compares, so a `run` site gets the file without the answers: no `expect`, `offReference` or
`probes` (the generators lemmata expanded into `probeInputs`). `probeInputs` may also hold inputs drawn for this run
only ([fresh inputs](config.md#reference-functions)). A `report` site reads the locked file, answers included: never use
`expect` to choose an answer, or the site passes whatever its code does. A case with `sites` applies only to those sites, and `notApplicable` excludes sites with a
reason; a harness may still answer every case, lines for cases that do not apply to its site are ignored.

**Where the path comes from.** A `run` site's command gets it as `{cases}` and in the environment variable
`LEMMATA_CASES`: a read-only temp copy, fresh for every run and removed after, so a
harness that writes to it changes nothing else. A site that implements several rules runs once per rule, each time with
that rule's case file. A `report` site's CI reads the file from a checkout of this repo.

## Output: the result file

```json
{
  "protocol": 1,
  "site": "api",
  "casesHash": "9f2c...e1",
  "commit": "3b1d0c7",
  "ranAt": "2026-12-17T09:30:00Z",
  "results": [
    { "case": "over", "outcome": "value", "value": 100 },
    { "case": "negative", "outcome": "reject:negative" },
    { "case": "p1", "error": "TypeError: cannot read properties of undefined" }
  ]
}
```

| key | meaning |
|---|---|
| `protocol` | `1`. |
| `site` | The site id from `conformance.sites`. A result for another site is `conformance-error`. |
| `casesHash` | The hash of the case set the harness ran (see below). Any other hash makes the site `conformance-stale`. |
| `commit` | Optional: the site repo's commit, shown in the report. |
| `ranAt` | When the harness ran, an ISO date-time: `2026-12-17T09:30:00Z`, `...+02:00`, `...+0200`, `...+02`, a space instead of `T`, lowercase `z`, fractions of a second; without an offset it counts as UTC. A self-reported `ranAt` more than one day in the future is `conformance-error`. |
| `results` | One line per case: `case` (the case id) and `outcome`, or `error` when the code threw. `value` (any JSON) goes with outcome `value` only. Each case id at most once. |

The outcome is one of the case file's `outcomes`: `accept`, `reject`, `reject:<code>` or `value`. A site that only
knows a coarser outcome (a form that only says `reject`) reports that and declares an `outcomeMap` in the config. Record
what happened, never drop a case: an exception is `error`, an outcome outside the vocabulary is reported as it is (it
then matches no expected outcome). A missing case line is `conformance-wrong`.

Write the file as UTF-8 JSON; a BOM is accepted (C# and PowerShell write one). A `run` site writes it to `{out}` /
`LEMMATA_OUT` (a temp file lemmata removes after reading); a `report` site's CI writes it anywhere its `report` glob
matches, and lemmata reads the newest matching file. The result names no rule, so a `report` site of several rules
writes one file per rule, named by `{rule}` in its `report` glob (`ci/ios-{rule}.json` → `ci/ios-R-money-001.json`).

## `casesHash`

`casesHash` names the exact case set a result is for: the lowercase hex sha256 of the case file's **canonical JSON**
(the parsed file with every object's keys sorted, written with no whitespace, as JavaScript's `JSON.stringify` writes
it), UTF-8 encoded.

- **`run` sites:** lemmata passes it in `LEMMATA_CASES_HASH`; copy it into the result. The hash of the file as handed out
  is accepted too.
- **`report` sites:** compute it in the harness from the case file it ran (both examples below do). Never hardcode it,
  nor copy it from a report: a result must name the case set it really ran, and a fixed hash would pass old results
  off as current.

Keys sort as strings everywhere: `"10"` comes before `"9"`. (A JavaScript object rebuilt with sorted keys still lists
integer-like keys first, so write the JSON out key by key, as both examples do.) Two details matter outside JavaScript:
keys sort by UTF-16 code units (sort by the UTF-16BE bytes of each key), and
numbers that are not integers are written the way JavaScript writes them (`1e-7`, not `1e-07`; `0.00001`, not
`1e-05`). The Python example does both.

## Probes

Probe inputs come from generators lemmata expands when locking, from a seed `conformance draft` derives from the rule id
(at most 1000 probes per rule).
For a rule with a [reference function](config.md#reference-functions) each probe has an `expect` like an example's, and a
wrong answer is `conformance-wrong:<site>:<probe>`. Otherwise a probe has no expected outcome: every site the probe applies to must give the same outcome (after either site's
`outcomeMap`) and the same value, or the rule gets `conformance-diverge:<siteA>/<siteB>:<probe>`. Two errors agree,
whatever their messages. Generated string lengths count UTF-16 code units (what JavaScript, Java, Kotlin, C# and Dart
measure); a Python or Swift harness counting code points sees astral characters (emoji) as one, so compare lengths in
UTF-16 units where the rule has a length limit.

## TypeScript harness

`harness/api.ts`, run by lemmata as `run: node harness/api.js` (compiled) or with any TypeScript runner. The only
rule-specific part is `outcomeOf`.

```ts
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { refund } from '../src/refund.js'; // the real implementation

const SITE = 'api';
type Answer = { outcome: string; value?: unknown } | { error: string };

// Run one input through the real code and say what it did.
function outcomeOf(input: { paid: number; asked: number }): Answer {
  try {
    return { outcome: 'value', value: refund(input.paid, input.asked) };
  } catch (e) {
    return e instanceof RangeError ? { outcome: `reject:${e.message}` } : { error: String(e) };
  }
}

// Canonical JSON written key by key: an object rebuilt with sorted keys would still list "9" before "10".
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v !== null && typeof v === 'object'
    ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
  : JSON.stringify(v);

const casesFile = process.argv[2] ?? process.env.LEMMATA_CASES!;
const outFile = process.argv[3] ?? process.env.LEMMATA_OUT!;
const cases = JSON.parse(readFileSync(casesFile, 'utf8'));
const casesHash = process.env.LEMMATA_CASES_HASH ?? createHash('sha256').update(canonical(cases)).digest('hex');
let commit: string | undefined;
try {
  commit = execSync('git rev-parse --short HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {} // not a git checkout: commit is optional
const results = [...cases.examples, ...(cases.probeInputs ?? [])].map((c) => ({ case: c.id, ...outcomeOf(c.input) }));
const header = { protocol: 1, site: SITE, casesHash, ...(commit ? { commit } : {}), ranAt: new Date().toISOString() };
writeFileSync(outFile, JSON.stringify({ ...header, results }, null, 2));
```

## Python harness

`harness.py`, as a `report` site's CI would run it: `python harness.py path/to/R-money-001.cases.json out.json` (with
no arguments it reads `LEMMATA_CASES` and `LEMMATA_OUT`, so it also works as a `run` site).

```python
import datetime, decimal, hashlib, json, os, subprocess, sys
from refund import refund  # the real implementation
SITE = "ios"

def outcome_of(inp):  # run one input through the real code and say what it did
    try:
        return {"outcome": "value", "value": refund(inp["paid"], inp["asked"])}
    except ValueError as e:
        return {"outcome": f"reject:{e}"}

def js_number(x):  # a non-integer number as JavaScript writes it
    sign, digits, exp = decimal.Decimal(repr(x)).normalize().as_tuple()
    d = "".join(map(str, digits)); k, n = len(d), exp + len(d)
    if k <= n <= 21: t = d + "0" * (n - k)
    elif 0 < n <= 21: t = d[:n] + "." + d[n:]
    elif -6 < n <= 0: t = "0." + "0" * -n + d
    else: t = d[0] + ("." + d[1:] if k > 1 else "") + ("e+" if n > 0 else "e-") + str(abs(n - 1))
    return ("-" if sign else "") + t

def canonical(v):  # keys sorted by UTF-16 code units, no whitespace, like lemmata
    if isinstance(v, dict):
        keys = sorted(v, key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canonical(v[k]) for k in keys) + "}"
    if isinstance(v, list): return "[" + ",".join(map(canonical, v)) + "]"
    return js_number(v) if isinstance(v, float) else json.dumps(v, ensure_ascii=False)

cases_file, out_file = (sys.argv[1:3] if len(sys.argv) > 2 else (os.environ["LEMMATA_CASES"], os.environ["LEMMATA_OUT"]))
with open(cases_file, encoding="utf-8") as f: cases = json.load(f)
cases_hash = os.environ.get("LEMMATA_CASES_HASH") or hashlib.sha256(canonical(cases).encode("utf-8")).hexdigest()
results = []
for c in cases["examples"] + cases.get("probeInputs", []):
    try: results.append({"case": c["id"], **outcome_of(c["input"])})
    except Exception as e: results.append({"case": c["id"], "error": repr(e)})
try: commit = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
except (OSError, subprocess.CalledProcessError): commit = ""  # not a git checkout: commit is optional
header = {"protocol": 1, "site": SITE, "casesHash": cases_hash, "ranAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
if commit: header["commit"] = commit
with open(out_file, "w", encoding="utf-8") as f: json.dump({**header, "results": results}, f, ensure_ascii=False)
```

`json.dump` writes `value` numbers Python's way; only the case file's hash needs JavaScript's number format, values are
compared after parsing. The example's `canonical` does not handle integers beyond 2^53, `-0.0`, lone surrogates or
non-finite numbers (`NaN`, `Infinity`); lemmata never writes them in a case set.

## Sequences

A case set with `stepOutcomes` holds sequences: what counts is a history, not one call
([Sequences](config.md#sequences)). The input of each case is `{ "start": ..., "steps": [{ "do": "...", ... }, ...] }`. The
harness brings the real code into the state `start`, runs all steps in order against it, and answers with one line per case
as always:

```json
{ "case": "late-edit", "outcome": "value", "value": { "steps": ["accept", "accept", "reject:closed"], "end": { "open": false, "qty": 1 } } }
```

- `steps` has exactly one text per step, each one of `stepOutcomes`. A site that only knows `reject` says that and has an
  `outcomeMap`, which is applied to every step's text.
- `end` is the state after the last step, in the form the case set uses. It is compared as a value and never mapped.
- Start from nothing for every case: state left over from the case before makes results depend on their order.
- A refusal the rule knows is a text; anything else the code throws makes the case an `error`. Say at which step.
- Do not leave a step out because the code cannot do it: that is an `error` too, or an example with `notApplicable`.
  A site that cannot do what most generated sequences do goes into `probes.notApplicable` and gets none of them.

Only `outcomeOf` differs from the harnesses above. In TypeScript:

```ts
import { Order, OrderError } from '../src/order.js'; // the real implementation

type Step = { do: 'edit'; qty: number } | { do: 'cancel' };

function outcomeOf(input: { start: { open: boolean; qty: number }; steps: Step[] }): Answer {
  const order = new Order(input.start); // a fresh one for every case
  const steps: string[] = [];
  for (const [i, s] of input.steps.entries()) {
    try {
      if (s.do === 'edit') order.edit(s.qty);
      else order.cancel();
      steps.push('accept');
    } catch (e) {
      if (!(e instanceof OrderError)) return { error: `step ${i + 1}: ${e}` };
      steps.push(`reject:${e.code}`);
    }
  }
  return { outcome: 'value', value: { steps, end: { open: order.open, qty: order.qty } } };
}
```

In Python:

```python
from order import Order, OrderError  # the real implementation

def outcome_of(inp):
    order, steps = Order(**inp["start"]), []  # a fresh one for every case
    for i, s in enumerate(inp["steps"]):
        try:
            order.edit(s["qty"]) if s["do"] == "edit" else order.cancel()
            steps.append("accept")
        except OrderError as e: steps.append(f"reject:{e.code}")
        except Exception as e: return {"error": f"step {i + 1}: {e!r}"}
    return {"outcome": "value", "value": {"steps": steps, "end": {"open": order.open, "qty": order.qty}}}
```

All four examples are run by lemmata's own tests (`test/conformance/e2e.test.ts`) against a real case set, so they stay
in step with this page.
