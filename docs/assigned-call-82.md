# Immediate calls through assignment: two precise targets in 106 bundles

`cj --analyze` now identifies the function in `(f = function hit(){})()` if the call executes. Plain assignment returns its right-hand value. Logical assignment can short-circuit, so `(f ||= function hit(){})()` still has no proven target. Neither case establishes that execution reaches the function.

The gain appeared in abortcontroller-polyfill and held-out validator. The other 104 analysis reports were byte-identical, including one matched timeout retry. This change adds no rewrite and makes no claim of overall analysis completeness.

## Results and limits

106 inputs: 105 exits zero on each side, 103 byte-identical reports and two changes confined to callgraph and summary. CodeMirror timed out on both; 30s replay returned identical reports (14.838 vs 15.076 s, 765.9 vs 770.2 MiB). Thus 104 unchanged, two gains, no other observed differences. Initial sweep totals 93.874 vs 95.071 s, median RSS 256.45 vs 260.65 MiB, max 917.2 vs 917.0 MiB.

Artifact excerpts (`callgraph.calls`): both start `resolution: unresolved, reasonCode: call/unsupported, resolved: []` and end `resolution: iife, reasonCode: null`:

- abortcontroller-polyfill c42 → fn24 (34 → 35 resolved).
- Held-out validator c201 → fn5, `_getRequireWildcardCache` (98 → 99 resolved).

Both still degraded. date-fns and json5 remain blocked by function-constructor. The focused run passed 894 tests in 57 files. On `c3c9ea1`, `pnpm vv` passed detect, test, verify, evaluate, confirm and accept under `2027-01-01T18-50-52-946Z`: 5,547/5,547 tests across 271 files, 230 verification checks passed and two skipped, 16/16 acceptance checks passed without waivers. This local result is separate from the hosted checks on PR #88.

## Supporting evidence

### Selection and prediction

Baseline `9c15061fdfd18b44469be77e6626854c7c79d2fe`, Node 24.24.0, macOS. In the first 90 names from Node `fs.readdirSync('corpus/real/bundles')`, group Babel CallExpression nodes by callee type, counting a package once per family. Conditional identifier pairs (17/90) require branch and binding evidence; sequence ending in a member (7/90) loses the receiver and can involve getters. Assignment (6/90) has a smaller but exact subset: literal function RHS in abortcontroller-polyfill, date-fns and json5. Ramda and sortablejs choose between values; repeated sql.js assignments from properties do not prove identity. Prefer an exact single edge without alias traversal over speculative multi-target edges. These are syntactic opportunities, not guaranteed gains. Keep the last 16 bundles out of development; do not prototype on date-fns or json5 either.

Before changing resolution: predict one additional registered target for `(_isNativeReflectConstruct = function () { return !!t; })()` in abortcontroller-polyfill and `let f; (f = function hit(){})();`. Reject a different target, or a new conclusion on `||=`. No evaluation, inferred reachability or rewrite. Baseline reports show unsupported-callee, not a missing function CFG. Across 105 first-pass reports, unsupported-callee occurred 238 times in 32 bundles; non-literal-object 16,707 in 70 and function-constructor 35,555 in 32. The latter is a scope barrier, not thousands of independent opportunities.

### Experiment and independent oracle

After the optional/dynamic guards, compare unchanged, ordinary calls with `=` and function/arrow RHS restricted to identifier LHS, and the same without the LHS restriction. Run each on the two inputs above, `const o={}; (o.f = ()=>1)();` and `let f; (f ||= function hit(){})();` with the same CLI settings below. Resolved counts in that order: `34/0/0/0`, `35/1/0/0`, `35/1/1/0`. Summed seconds / highest RSS MiB: 0.714/166.8, 0.719/168.2, 0.713/150.9. One run each, not evidence of speedup. Choose the last: fewer checks, includes property writes, constant additional work. New built test failed on baseline after passing all four non-plain operator controls; six prior tests passed. Raise only its file inventory floor from six to seven, not the analysis LOC limit.

ECMA-262 Assignment Operators, runtime evaluation `LeftHandSideExpression = AssignmentExpression`: after successful PutValue the result is the RHS value, not a reference to the property. EvaluateCall therefore gets the literal function even if the setter discards it. Independent Node check (trusted snippets only):

```js
for (const fail of [true, false]) {
  const events = [];
  const o = {
    set f(v) {
      events.push("set");
      if (fail) throw Error("stop");
    },
  };
  try {
    (o.f = function hit(x) {
      events.push("hit");
    })(events.push("arg"));
  } catch (e) {
    events.push(e.message);
  }
  require("node:assert/strict").deepEqual(
    events,
    fail ? ["set", "stop"] : ["set", "arg", "hit"]
  );
}
let f = () => 1;
require("node:assert/strict").equal((f ||= () => 2)(), 1);
```

`ontology/facts/cj-facts.ttl` → `cj:jsCallOp` resolution/targets → `cj:callgraphLayer`. `resolveCallWithinBudget` uses the existing `resolvedAs` CFG lookup; absent registration remains unsupported. NodePath guards also handle missing kind metadata without casts. No new traversal, no change to scope, truncation or optional-call policy. The edge says which function **if called**, not that the write succeeds, arguments complete or the body executes. No conclusions for nested assignments, conditional RHS or constructors. No changes to emitted programs, restore or clean; their equivalence and failure paths are not established by this analysis replay.

### Replay

In separate baseline and candidate checkouts run `pnpm build`, then from each root:

```sh
out=$(mktemp -d "$TMPDIR/cj82.XXXXXXXX")
for f in corpus/real/bundles/*.js; do
  p="$out/${f##*/}"; mkdir "$p"
  node --max-old-space-size=1024 packages/cj/dist/cli.js "$f" --analyze -o "$p/result" >"$p/stdout" 2>"$p/stderr"
  printf '%s\n' "$?" >"$p/exit"
done
pnpm exec vitest run packages/verification/src/analysis/ packages/verification/src/built-cli.test.ts packages/verification/src/wave7-analysis-taint-call.test.ts
```

Measurement wrapper: Python Popen with stdin closed, monotonic wall seconds, Darwin wait4 ru_maxrss / 2²⁰, one process per file, external kill after 5 seconds; retry both sides separately at 30 seconds. Compare entire result files, then inspect changed call IDs, function tables, summary and limitations. Default analysis budgets. Single local samples with overlapping work, not a benchmark guarantee.
