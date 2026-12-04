# cj deep-cleaner ledger

Append-only evidence log. One entry per accepted or explicitly rejected iteration.

## 2026-12-04 — baseline (verified-reduction WIP)

- Tree: untracked `src/restore/iife-reduction.js`, `src/restore/verified-reduction.js`, `tests/restore/reduction.test.js`; modified `src/restore/{restore,clean,rebuild}.js`, `src/cli.js`, docs and ontology facts.
- Evidence: `tests/restore` — 463 passed (28 files); `tests/restore/reduction.test.js` — 27 passed; targeted `oxlint` on the new modules — clean. Full `pnpm vv` — ACCEPTED, run `2026-12-03T19-46-44-232Z` (all six stages pass).
- Hygiene: untracked `reduced.js` and `audit.json` at the repo root are manual artifacts; confirm before deleting, never delete without authorization.

## 2026-12-04 — D1 closed (dynamic scope)

- Change: `reduceVerified()` now parses the candidate (and the original when different) and calls `collectGlobalTaint()`. Direct `eval` / `with` returns `status: "skipped"`, reason `direct-eval` / `with-statement`, zero candidates, `changed: false`.
- ATDD: three adversarial tests were added first and failed (`changed: true`; reduction ran with status `verified`); they pass after the guard.
- Evidence: `tests/restore/reduction.test.js` 30/30; `oxlint` and `oxfmt --check` clean; ontology `validate` ok (2,311 triples), `lint` 0 issues, SHACL `conforms: true`, 6/6 ASK invariants `true`.
- Spec/ontology: `docs/restore-spec.md` R5.1; new guard `cj:verifiedReductionDynamicScopeGuard` in `ontology/facts/cj-facts.ttl`.
- Full `pnpm vv` re-run: ACCEPTED, run `2026-12-03T19-50-53-412Z` (six stages pass, 16/16 criteria).
- Next: D2 (static reachability proof for `stub-function-body`).

## 2026-12-04 — D5 redefined (audit convergence honesty)

- **lever**: `redefine` — tighten the reduction audit's uncertainty representation; no new guard.
- **target**: `reduceVerified().audit.{converged,stopReason}`.
- **counterexample**: `UNUSED_FUNCTION` + `reduction: { maxRounds: 1 }` accepted a candidate but reported `converged: true`; the audit claimed a fixed point it never reached. With `maxCandidates: 1` the audit had no way to say which budget stopped the search.
- **4-gate evidence**: ATDD — three tests failed first (`converged: true` / `stopReason: undefined`), then 33/33 pass. Deterministic count budgets unchanged; generated code unchanged (audit-only).
- **Pareto verdict**: **ACCEPT** — evidence honesty ↑; soundness/closure/canonical fidelity unchanged; parsimony cost is one audit field.
- **V&V run-id**: ACCEPTED, `2026-12-03T20-14-57-283Z` (six stages pass, 16/16 criteria).
- **residual uncertainty**: budgets are counts, not proofs; `stopReason` says why the search stopped, not whether more reductions exist beyond the budget.
- **next hypothesis**: D2 `reframe` — separate statically proved non-reachability from replay-only stubbing, and measure whether tightening loses canonical fidelity before editing.

### Open gaps (severity order)

- **D1 dynamic scope** — `reduceVerified()` does not consult `collectGlobalTaint()`; direct `eval` or `with` does not disable reduction, although it disables every other structural transform. Fix: fail closed with `status: "skipped"`, reason `direct-eval` / `with-statement`.
- **D2 reachability** — `stub-function-body` is offered for every function and accepted when replay does not observe it; there is no static proof that the function is unexecutable, unexported, and not reachable through a global/ambient name.
- **D3 effect gate** — `remove-declarator`, `stub-initializer`, and `remove-statement` can delete initializer/IIFE effects; only runtime observation stands between them and a side-effect change.
- **D4 conditional write** — `unwrap-if-assignment` turns `if (x) y = rhs` into `y = rhs` without a static truthiness proof.
- **D5 audit arithmetic** — `reduceVerified().audit.converged` ignores `maxRounds` exhaustion.

Next: D1 (smallest, fail-closed, reuses the existing taint scan used by every other structural pass).

## 2026-12-04 — D3 reframed (unobservable prototype channel)

- **lever**: `reframe` — a hidden channel moves from "runtime agreement authorizes" to "static refusal"; no new pass, CLI flag or analysis layer.
- **target**: `collectCandidates()` + `collectGlobalTaint().prototypeWrites`; audit `staticRefused`.
- **counterexample**: a called function whose body writes `String.prototype.__cj_probe` was stubbed with `status: "accepted", equivalence: "equivalent"`; the closed-runtime fingerprint (`observable.state`) never observes intrinsic prototype state. Two more shapes confirmed the same class: a top-level IIFE with `Object.defineProperty(String.prototype, …)` was stripped, and `if (flag) String.prototype.__cj_cond = 1` with `flag = 0` was unwrapped unconditionally.
- **ATDD**: 4 tests written first and failing (`changed: true`, `staticRefused: undefined`); 37/37 now pass. Gate kinds: `stub-function-body`, `remove-declarator`, `stub-initializer`, `remove-statement`, `inline-iife-expression`, `unwrap-if-assignment`; relocation-only rewrites keep the effect.
- **4-gate evidence**: holdout/sensitivity — seeds 1/7/42 × replays 2/3 all refuse the stub (`staticRefused: 1`, write preserved); positive control with a prototype write outside the candidate range still stubs (`staticRefused: 0`); determinism/idempotence unchanged; counterfactual — with the gate removed the original acceptance returns. Full suite 1571/1571.
- **Pareto verdict**: **ACCEPT** — soundness ↑ (prototype hidden channel now fail-closed); closure and equivalence discipline intact; strict lint + full `pnpm vv` ACCEPTED; canonical fidelity unchanged on the corpus (`drift=0`); parsimony cost is one shared taint field and one set, no second authority.
- **V&V run-id**: `2026-12-03T20-42-33-004Z` (six stages pass, 16/16 criteria).
- **ontology**: `cj:verifiedReductionUnobservableEffectGuard` (`guardCode "unobservable-effect"`) plus the component comment; validate 2,318 triples, lint 0, SHACL conforms, 6/6 ASK true.
- **residual uncertainty**: prototype writes reached through computed keys, opaque call boundaries or dynamic code stay replay-only; non-enumerable `defineProperty` on non-prototype targets, accessor definitions outside prototypes, and function-identity (`toString`) remain unobserved. `staticRefused` counts per-round refusal events, not distinct source candidates.
- **next hypothesis**: extend the gate to the next unobservable channel with a proved counterexample (non-prototype accessor/non-enumerable writes), or measure whether computed prototype writes appear in corpus reduction before tightening D2 reachability.

### Gap status after this tick

- D1 dynamic scope — closed.
- D2 reachability — open; tightening it is known to trade canonical fidelity (measure first).
- D3 effect gate — partially closed: statically resolvable prototype writes only.
- D4 conditional write — closed only when the write targets a prototype; unresolved truthiness is still replay-only for observable targets.
- D5 audit arithmetic — closed.

## 2026-12-04 — D3b redefined (descriptor / accessor / prototype-chain channels)

- **lever**: `redefine` — widen the existing `unobservableWrites` channel set behind the same guard; no new candidate kinds, no new CLI surface.
- **target**: `collectGlobalTaint().unobservableWrites` (non-enumerable/accessor descriptors, `__defineGetter__` / `__defineSetter__` on any target, `defineProperties` descriptor tables, `setPrototypeOf` on any target); `docs/restore-spec.md` R5.1; ontology guard comment.
- **counterexample**: three shapes were accepted with `equivalence: "equivalent"` before the change: `Object.defineProperty(sink, "secret", { value: 42 })` (default `enumerable: false`), an accessor descriptor with `get`, and `Object.setPrototypeOf(holder, { inherited: 5 })` on a global-reachable object. The snapshot enumerates only `Object.keys(globalThis)`; `describeObservable` walks enumerable own keys.
- **ATDD**: 4 tests first (3 red, 1 enumerable control green); 41/41 now pass.
- **4-gate evidence**: seeds 1/7/42 × replays 2/3 statically refuse all three and preserve the write; the enumerable control is not over-refused (`staticRefused: 0`, stub rejected as `different`); deterministic; counterfactual = the pre-change probes. `sample/sojson.v7.js` unchanged: 82 bytes, accepted 6, rejected 2, `staticRefused: 0`.
- **Pareto verdict**: **ACCEPT** — soundness ↑ (three named unobservable channels now fail-closed); canonical fidelity unchanged on the flagship sample; closure + strict lint + `pnpm vv` intact; parsimony: one widened predicate, same mechanism.
- **V&V run-id**: `2026-12-03T21-14-25-554Z` (six stages pass, 16/16 criteria, 1575/1575 tests, drift 0).
- **ontology**: 2,318 triples, lint 0, SHACL `conforms: true`, 6/6 ASK true.
- **residual uncertainty**: symbol-keyed `defineProperty` on non-global objects, `Object.create` prototype identity, `Reflect.set` traps, Proxy handlers and dynamically computed descriptors remain replay-only; `staticRefused` still counts per-round refusal events.
- **next hypothesis**: measure the replay-only stub share on the corpus before tightening D2 reachability; extend to `Object.create` / `Reflect.set` only with a proved counterexample.

### Gap status after the second tick

- D1 dynamic scope — closed.
- D2 reachability — open; tightening trades canonical fidelity (measure first).
- D3 effect gate — closed for statically resolvable prototype, descriptor/accessor and prototype-chain channels; opaque traps and computed descriptors stay replay-only.
- D4 conditional write — closed only when the write targets an unobservable channel; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.

## 2026-12-04 — D3c reframed (call-boundary closure)

- **lever**: `reframe` — move the trust boundary from "textually inside the candidate range" to "reachable through statically resolvable calls"; replay remains corroboration only.
- **target**: `collectUnobservableWriteStarts()` → `collectHiddenCallStarts()`: innermost-function attribution of write positions, call-edge resolution (function declarations, function-valued bindings and reassignments, IIFE callees) and a fixpoint closure. Docs R5.1 and the ontology guard comment updated.
- **counterexample**: `function install(){ Object.defineProperty(sink,"secret",{value:42}); }` + `function wrapper(){ const ignored = install(); return ignored + 1; } wrapper();` — stubbing `wrapper` was accepted (`equivalence: "equivalent"`) although the hidden write is lost; the write sits outside the candidate range. The transitive chain `wrapper → outer → install` was accepted too.
- **ATDD**: 3 tests first (2 red + a pure-helper control); 44/44 now pass.
- **4-gate evidence**: seeds 1/7/42 × replays 2/3 refuse both chains (`staticRefused: 2`); the pure-helper control still stubs (`staticRefused: 0`); deterministic; counterfactual = the pre-change probes. `sample/sojson.v7.js` unchanged: 82 bytes, accepted 6, rejected 2, `staticRefused: 0` (no statically detectable hidden write, so the closure has no edges to add).
- **Pareto verdict**: **ACCEPT** — soundness ↑ for call-mediated hidden writes; canonical fidelity unchanged on the flagship sample; closure + strict lint + `pnpm vv` intact; parsimony: same gate, one fixpoint over statically resolved edges.
- **V&V run-id**: `2026-12-03T21-43-41-962Z` (six stages pass, 16/16 criteria, 1578/1578 tests, drift 0).
- **ontology**: 2,318 triples, lint 0, SHACL `conforms: true`, 6/6 ASK true.
- **residual uncertainty**: member calls (`obj.method()`), functions passed as arguments/aliases, computed callees, `Reflect.set` / Proxy traps and dynamic code are unresolved edges and stay replay-only; the closure is an over-approximation (a conditionally unreachable hidden write still refuses the candidate).
- **next hypothesis**: measure the replay-only stub share on the corpus (D2) before tightening reachability; if opaque member-call edges are materially present, surface them in `audit.limitations` rather than widening the closure.

### Gap status after the third tick

- D1 dynamic scope — closed.
- D2 reachability — open; tightening trades canonical fidelity (measure first).
- D3 effect gate — closed for textual writes and statically resolvable call edges; unresolved edges (member calls, alias passing, Proxy/Reflect traps, dynamic code) remain replay-only.
- D4 conditional write — closed only for unobservable-channel targets; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.

## 2026-12-04 — D3d redefined (object-literal method call edges) + D2 measured

- **lever**: `redefine` — extend the existing call closure to static member calls; no new guard or pass.
- **target**: `resolveCallTargets()` → `resolveMemberTargets()` (`obj.method()` where `obj` binds to an object literal, including method shorthand); docs R5.1 and the ontology guard comment.
- **counterexample**: `helpers = { install: function () { Object.defineProperty(sink, "secret", { value: 42 }); } }` + `wrapper(){ const ignored = helpers.install(); return ignored + 1; }` — stubbing `wrapper` was accepted before the change; the shorthand `install() {}` form was accepted too.
- **ATDD**: 3 tests first (2 red + a pure-method control); 47/47 now pass.
- **4-gate evidence**: seeds 1/7/42 × replays 2/3 refuse both forms (`staticRefused: 2` / `1`); the pure-method control still stubs (`staticRefused: 0`); deterministic; counterfactual = the pre-change probe. `sample/sojson.v7.js` unchanged: 82 bytes, accepted 6, rejected 2, `staticRefused: 0`.
- **D2 measurement**: the six accepted sojson candidates are 2× `stub-function-body` (`_0x3f14`, `_0x2c4c`), `remove-statement`, `strip-initializer`, `remove-declarator`, `unwrap-if-assignment`. Both stubs are Program-scope obfuscated helpers; `dead-bindings` refuses Program scope by design, so a zero-reference static-deadness tightening would refuse them and materially inflate the 82-byte output. D2 is therefore a measured Pareto trade-off under the closed-runtime contract, not a defect to fix in this pipeline.
- **Pareto verdict**: **ACCEPT** — soundness ↑ (member-call mediated hidden writes now fail-closed); canonical fidelity unchanged on the flagship sample; closure + strict lint + `pnpm vv` intact; parsimony: one resolver branch over the same closure.
- **V&V run-id**: `2026-12-03T22-12-58-622Z` (six stages pass, 16/16 criteria, 1581/1581 tests, drift 0).
- **ontology**: 2,318 triples, lint 0, SHACL `conforms: true`, 6/6 ASK true. Operational note: `onto_load` reused a same-name cache path after the comment-only edit; `force_recompile: true` recompiled from source before checking.
- **residual uncertainty**: method calls on non-literal objects, `this`-dispatched methods, prototype methods, computed keys, functions passed as arguments/aliases, accessor-setter writes through plain assignment, `Reflect.set` / Proxy traps and dynamic code remain replay-only.
- **next hypothesis**: measure whether accessor-setter writes through plain assignment are materially present; otherwise surface unresolved hidden-effect edges in `audit.limitations` instead of widening the closure further.

### Gap status after the fourth tick

- D1 dynamic scope — closed.
- D2 reachability — measured frontier: tightening would refuse the Program-scope stubs that produce the 82-byte flagship output.
- D3 effect gate — closed for textual writes, statically resolvable call edges including object-literal methods; unresolved edges remain replay-only.
- D4 conditional write — closed only for unobservable-channel targets; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.

## 2026-12-04 — D3e redefined (accessor read/write edges) + module extraction

- **lever**: `redefine` — resolve statically determinable accessors by property read/write, then `redesign` the file layout to satisfy the code-smell hard cap.
- **target**: `recordObjectAccessor`, `recordCallAccessor` (`defineProperty` / `defineProperties` / `__defineSetter__` / `__defineGetter__`), `recordMemberAccess`; all moved into `src/restore/reduction-observability.js`.
- **counterexample**: (1) `if (flag) sink.trap = 1` with `flag = 0` and a `set` accessor whose body writes a non-enumerable property was unwrapped unconditionally and accepted; (2) a stub of a function that reads a property with a hidden `get` was accepted. The pure-accessor control still reduces.
- **ATDD**: 3 tests first (2 red + a pure-accessor control); 50/50 now pass.
- **4-gate evidence**: seeds 1/7/42 × replays 2/3 refuse the setter and getter cases (`staticRefused: 2`); pure accessor control stubs (`staticRefused: 0`); deterministic; counterfactual = the pre-change probes. `sample/sojson.v7.js` unchanged: 82 bytes, accepted 6, rejected 2, `staticRefused: 0`.
- **V&V incident**: the first full run was **REJECTED** — `check/code-smell` `oversized-file`: `verified-reduction.js` reached 1310 lines (hard cap 1300), which cascaded into confirm/accept failures. Extraction brought it to 869 lines; the new module must live at `src/restore/reduction-observability.js`, not under `analysis/`, because `tests/restore/analysis/taxonomy.test.js` requires every analysis module to be claimed by a MECE layer. Re-run ACCEPTED.
- **Pareto verdict**: **ACCEPT** — soundness ↑ (accessor-mediated hidden effects fail-closed); canonical fidelity unchanged; closure + strict lint + `pnpm vv` restored; parsimony: one extraction, no new authority.
- **V&V run-id**: `2026-12-03T22-48-28-100Z` (six stages pass, 16/16 criteria, 1584/1584 tests, drift 0).
- **ontology**: new `cj:reductionObservabilityComponent` wired into `cj:verifiedReductionComponent`; 2,325 triples, lint 0, SHACL `conforms: true` (388 focus nodes), 6/6 ASK true. Loader note: `$TMPDIR` differs between shells; build the combined graph at a fixed path and load exactly that path.
- **residual uncertainty**: accessors defined through non-static descriptors, `Reflect.set` / Proxy traps, `this`-dispatched accessors, getters reached through aliases, computed keys and dynamic code remain replay-only.
- **next hypothesis**: measure whether `Reflect.set` / Proxy-trap hidden writes appear in the corpus; otherwise surface unresolved hidden-effect edges in `audit.limitations` instead of widening the closure.

### Gap status after the fifth tick

- D1 dynamic scope — closed.
- D2 reachability — measured frontier: tightening would refuse the Program-scope stubs that produce the 82-byte flagship output.
- D3 effect gate — closed for textual writes, call edges (including object-literal methods) and statically resolvable accessor reads/writes; Proxy/Reflect/alias/dynamic edges remain replay-only.
- D4 conditional write — closed for unobservable-channel targets including accessor setter writes; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.

## 2026-12-04 — D6 redefined (evidence honesty: reduction limitations)

- **lever**: `redefine` — the reduction guarantee now discloses the uncertainty it cannot statically eliminate; no behavior change.
- **target**: `reduction.audit.limitations` + merged `restoreProgram().audit.limitations`; new values `replay-only-stub-reachability` and `unresolved-hidden-effect-edge`; `dynamic-scope` on skip.
- **measurement that drove it**: `Reflect.set` / `Reflect.get` count is 0 across `sample/*.js`, and `Proxy` is 0, so widening the closure for those edges is not justified; `mssdk.min.js` has 31 `defineProperty` calls, all with static literal descriptors. The honest move is to disclose, not to keep widening.
- **counterexample class**: a Program-scope stub accepted with `equivalence: "equivalent"` and no static unreachability proof (the flagship's own shape) previously left the audit silent; an accepted stub whose range contains a statically unresolvable call (`api.run()` on a parameter) also left it silent.
- **ATDD**: 3 tests first (all red on missing `limitations`); 53/53 now pass.
- **4-gate evidence**: seeds 1/7/42 × replays 2/3 produce identical limitation sets; relocation-only reductions report `[]`; deterministic; sojson output unchanged (82 bytes, accepted 6) while `reduction.limitations` becomes `["replay-only-stub-reachability"]` and merges into the top-level audit.
- **Pareto verdict**: **ACCEPT** — evidence honesty ↑ (the audit no longer overclaims static reachability); soundness/closure/fidelity unchanged; parsimony: two audit values and one shared dead-binding proof reused from `dead-bindings`.
- **V&V run-id**: `2026-12-03T23-14-20-427Z` (six stages pass, 16/16 criteria, 1587/1587 tests, drift 0).
- **ontology**: component comment records the limitations contract; 2,325 triples, lint 0, SHACL `conforms: true` (388 focus nodes), 6/6 ASK true.
- **residual uncertainty**: `unresolved-hidden-effect-edge` is an over-approximation (any unresolved call on a bound object counts while hidden functions exist); accessor definitions through non-static descriptors, `Reflect.set`, Proxy traps and dynamic code stay outside the static closure.
- **next hypothesis**: D2 remains a measured frontier. Candidate next levers: (a) prove non-reachability for Program-scope stubs via complete `globalThis` name coverage (would need dynamic-name detection) or (b) stop widening and begin the saturation check — two consecutive `FRONTIER` verdicts across distinct layers would end active refactoring.

### Gap status after the sixth tick

- D1 dynamic scope — closed.
- D2 reachability — measured frontier; disclosed via `replay-only-stub-reachability`.
- D3 effect gate — closed for textual writes, call edges and statically resolvable accessor reads/writes; unresolved edges are disclosed via `unresolved-hidden-effect-edge`.
- D4 conditional write — closed for unobservable-channel targets including accessor setter writes; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.
- D6 evidence honesty — open contract now: limitations are machine-readable and merged into the top-level audit.

## 2026-12-04 — D3f redefined (static aliases for accessor targets and descriptors)

- **lever**: `redefine` — resolve unrebound static aliases so the accessor map cannot be bypassed by one indirection.
- **target**: `resolveAliasBinding()` (`var alias = target` chains) and `resolveStaticObject()` (`var descriptor = { … }`) inside `src/restore/reduction-observability.js`; docs R5.1 and the ontology guard comment.
- **counterexample**: (1) `var alias = sink; if (flag) alias.trap = 1` with a hidden setter was unwrapped unconditionally and accepted; (2) the same with the setter descriptor held in `var trapDescriptor` was accepted.
- **ATDD**: 3 tests first (2 red + a pure observable setter control); 56/56 now pass.
- **4-gate evidence**: seeds 1/7/42 × replays 2/3 refuse both forms (`staticRefused: 2`); the pure-setter control keeps `staticRefused: 0` and is rejected by replay as `different`; deterministic; counterfactual = the pre-change probes. `sample/sojson.v7.js` unchanged: 82 bytes, accepted 6, rejected 2, `staticRefused: 0`, limitations unchanged.
- **Pareto verdict**: **ACCEPT** — soundness ↑ (aliasing no longer bypasses the accessor closure); canonical fidelity unchanged; closure + strict lint + `pnpm vv` intact; parsimony: two small resolvers over the existing map.
- **V&V run-id**: `2026-12-03T23-42-58-916Z` (six stages pass, 16/16 criteria, 1590/1590 tests, drift 0).
- **ontology**: 2,325 triples, lint 0, SHACL `conforms: true` (388 focus nodes), 6/6 ASK true.
- **residual uncertainty**: aliases through function returns, destructuring, object/array holders, conditional aliases and reassigned aliases are not followed; `Reflect.set`, Proxy traps and dynamic code stay replay-only.
- **next hypothesis**: the static resolver is now at the point of diminishing returns; the next tick should measure whether any remaining unresolved edge class is materially present before adding another resolver, otherwise declare FRONTIER.

### Gap status after the seventh tick

- D1 dynamic scope — closed.
- D2 reachability — measured frontier; disclosed via `replay-only-stub-reachability`.
- D3 effect gate — closed for textual writes, call edges, statically resolvable accessor reads/writes and unrebound static aliases; function-return/destructuring aliases, Proxy/Reflect and dynamic code remain replay-only.
- D4 conditional write — closed for unobservable-channel targets including accessor setter writes; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.
- D6 evidence honesty — limitations are machine-readable and merged into the top-level audit.

## 2026-12-04 — D7 redesign (collapse split authority: dynamic-scope predicate)

- **lever**: `redesign` — collapse five copies of the same dynamic-scope decision into one truth source; no behavior change.
- **measurement first**: the remaining static-resolver classes have no measured consumer in the reduction corpus — accessor definitions exist only once (mssdk, feature-detection getter on an unbound `{}`), destructuring is 0, `Reflect.set/get` is 0 and `Proxy` is 0. The resolver family is therefore a documented frontier; no new resolver was added.
- **target**: new `src/utils/globals.js#dynamicScopeReason(programPath)`; `dead-branches`, `pure-statements`, `dead-bindings`, `drop-unused-catch-binding` and `verified-reduction` now delegate to it. Three identical private helpers and two inline variants removed.
- **ATDD**: 3 unit tests first (red on the missing export); they now lock `null` / `with-statement` / `direct-eval` precedence. Full suite 1593/1593.
- **4-gate evidence**: behavior identical (same precedence, same skip semantics); sojson.v7 unchanged (82 bytes, accepted 6, `staticRefused: 0`, limitations unchanged); deterministic; all pass-level tests that exercise eval/with refusal still pass.
- **Pareto verdict**: **ACCEPT** — parsimony ↑ (5 sites → 1 predicate); soundness/closure/fidelity unchanged; `pnpm vv` ACCEPTED.
- **V&V run-id**: `2026-12-04T00-14-16-446Z` (six stages pass, 16/16 criteria, 1593/1593 tests, drift 0).
- **ontology**: `cj:globalsComponent` comment records the shared predicate; 2,325 triples, lint 0, SHACL `conforms: true` (388 focus nodes), 6/6 ASK true.
- **residual uncertainty**: the shared predicate keeps direct-eval precedence over with (same as before); callgraph keeps its own collector because it reports _all_ limitation reasons, not the first.
- **next hypothesis**: continue the saturation check rather than widening the static resolver. Candidate moves: (a) collapse another duplicated predicate if one is found in a distinct `src/` layer, or (b) declare FRONTIER; two consecutive FRONTIER ticks across distinct layers end active refactoring.

### Gap status after the eighth tick

- D1 dynamic scope — closed; one shared predicate now backs every pass and verified reduction.
- D2 reachability — measured frontier; disclosed via `replay-only-stub-reachability`.
- D3 effect gate — closed for textual writes, call edges, statically resolvable accessor reads/writes and unrebound static aliases; function-return/destructuring aliases, Proxy/Reflect and dynamic code remain replay-only (measured: no corpus occurrence).
- D4 conditional write — closed for unobservable-channel targets including accessor setter writes; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.
- D6 evidence honesty — limitations are machine-readable and merged into the top-level audit.
- D7 split authority — dynamic-scope predicate collapsed; check remains open for other duplicated predicates.

## 2026-12-04 — D8 redesign (collapse split authority: dead-binding and Annex B predicates)

- **lever**: `redesign` — collapse the second duplicated reachability predicate; no behavior change.
- **target**: `src/restore/analysis/references.js` gains `isDeadBinding(binding)` and `isDirectFunctionBody(functionPath)`; `dead-bindings` and `verified-reduction` (`remove-declarator`, `isStaticallyDeadFunction`) now use them. Two local `hasDeadBinding` / `isDirectFunctionBody` copies and one inline zero-reference check removed.
- **ATDD**: 3 tests first (red on the missing exports); they lock zero-reference death, constant-violation rejection, and direct-body vs block-level Annex B. Full suite 1596/1596.
- **4-gate evidence**: behavior identical (same criteria, same Annex B exclusion); sojson.v7 unchanged (82 bytes, accepted 6, `staticRefused: 0`, limitations unchanged); deterministic; dead-bindings pass tests and reduction tests still pass.
- **Pareto verdict**: **ACCEPT** — parsimony ↑ (one reachability truth source across a transformer pass and the reduction engine); soundness/closure/fidelity unchanged; `pnpm vv` ACCEPTED.
- **V&V run-id**: `2026-12-04T00-43-45-800Z` (six stages pass, 16/16 criteria, 1596/1596 tests, drift 0).
- **ontology**: `cj:referencesLayer` comment records the shared predicates; 2,325 triples, lint 0, SHACL `conforms: true` (388 focus nodes), 6/6 ASK true.
- **residual uncertainty**: `dead-bindings` still owns the export / binding-kind / For-head / destructuring refusals local to that pass; only the shared reachability core was extracted.
- **next hypothesis**: after two parsimony cuts, check the remaining duplicated predicates (key-name extraction, purity wrappers) or declare FRONTIER; saturation needs two consecutive FRONTIER ticks across distinct layers.

### Gap status after the ninth tick

- D1 dynamic scope — closed; one shared predicate.
- D2 reachability — measured frontier; disclosed via `replay-only-stub-reachability`.
- D3 effect gate — closed for textual writes, call edges, statically resolvable accessor reads/writes and unrebound static aliases; remaining edge classes measured absent from the corpus.
- D4 conditional write — closed for unobservable-channel targets; observable-target truthiness remains replay-only.
- D5 audit arithmetic — closed.
- D6 evidence honesty — limitations are machine-readable and merged into the top-level audit.
- D7 split authority — dynamic-scope predicate collapsed.
- D8 split authority — dead-binding / direct-body predicate collapsed; remaining local refusals stay with the owning pass.

## 2026-12-04 — D9 FRONTIER (staticRefused deduplication)

- **lever investigated**: `redefine` — dedupe `audit.staticRefused` across rounds so it counts distinct candidates.
- **measurement (the proof of the trade-off)**: the same statically refused function stub yields `staticRefused: 1` when the accepted rewrite is located before the refused candidate, and `2` when it is located after it. Babel regeneration shifts source offsets and re-parses nodes, so a cross-round candidate has no stable identity: offset keys are unstable, node identity is recreated, and generated formatting changes snippets.
- **candidate moves and their trade-offs**: offset key → proven unstable; label-only key → undercounts generic labels (`iife-call`, `top-level-statement`, `if-assignment`); structural snippet hash → per-refusal parsing adds surface for an audit counter. All degrade parsimony or accuracy, so keeping the event counter and documenting it is the Pareto move.
- **verdict**: **FRONTIER** — no `src/` edit (the experiment was reverted). `docs/restore-spec.md` R5.1 now states that `audit.staticRefused` is a per-round refusal-event count, not a deduplicated candidate count.
- **evidence**: reduction 56/56, full suite 1596/1596; `pnpm vv` ACCEPTED, run `2026-12-04T01-14-06-475Z` (16/16 criteria, drift 0).
- **residual uncertainty**: `staticRefused` over-counts when a refused candidate survives into a later round; do not use it as a distinct-candidate metric.
- **next hypothesis**: a second consecutive `FRONTIER` in a distinct `src/` layer triggers the saturation stop and the Pareto Frontier Report. Remaining measured candidates: ~11 local static-key helpers with divergent node shapes (consolidation risk exceeds gain), and the resolver family has no corpus consumer.

### Gap status after the tenth tick

- D1–D8 as recorded above.
- D9 audit metric — frontier: event-count semantics documented; deduplication blocked by unstable cross-round identity.
- Saturation: 1 consecutive FRONTIER tick (D9); one more in a distinct layer ends active refactoring.

## 2026-12-04 — D10 FRONTIER (static-key helper consolidation) — SATURATION REACHED

- **lever investigated**: `redesign` — collapse the local static-key helper family (`staticMemberKey` / `staticPropertyKey` / `staticKeyValue` / `staticKeyOf` / `staticObjectKey` / …).
- **measurement**: 11 local implementations across `src/utils`, `src/restore/analysis` and `src/restore/transformer`; grouped by normalized function body there are only **2 exact duplicate pairs** (`reduction-observability.staticPropertyKey` ≡ `utils/globals.staticObjectKey`; `inline/resolve-function.staticKey` ≡ `expression/decoder-anchor.staticKeyOf`). The other 9 differ semantically (`NumericLiteral`, `PrivateName`, `computed` handling).
- **trade-off**: consolidating the two pairs needs a new shared module (or cross-layer coupling) plus ontology/module bookkeeping, for roughly zero net line savings; the divergent majority cannot be merged without behavior drift.
- **verdict**: **FRONTIER** — no code edit. This is the second consecutive `FRONTIER` in a distinct layer (D9 was `src/restore/verified-reduction.js`; D10 examines `src/utils` + `src/restore/analysis` + transformer helpers), so the saturation stop triggers.
- **report**: `.claude/goal/frontier-report.md` — full boundary list (F1 reachability, F2 resolver family, F3 refusal-count dedupe, F4 key-helper consolidation), invariants, residual uncertainty, and the conditions that would justify restarting.
- **evidence**: no source change this tick; the tree remains on V&V run `2026-12-04T01-14-06-475Z` (16/16 criteria, 1596/1596 tests, drift 0). Docs only: R5.1 refusal-count semantics (D9) and the frontier report.
- **next hypothesis**: none for active refactoring. Restart only if a new proven counterexample, a contract/engine capability change, or a corpus occurrence of an unresolved edge class appears. The periodic `/goal` loop is stopped; optional replacement is an infrequent `pnpm vv` health check.

### Final status

- D1–D8 closed; D9/D10 recorded as frontiers.
- Active refactoring stopped by the saturation rule; see `frontier-report.md`.

## 2026-12-04 — D11 redesign (REOPEN: `js.call` + `eff` single-authority extraction)

- **restart basis**: user requested reframe/redefine/redesign (not migration), selected option A and the first cut `js.call + eff`. Frontier restart condition 1 is satisfied by a measured split authority, not a feature preference.
- **counterexample (reproduced)**: `const o = { m() {} }; o.m();`
  - callgraph: `accessPath: "o#b0.m"`, `resolution: "method"`, `resolved: ["fn1"]`, `unresolvedCalls: []`.
  - abstract: `countCalls` (`src/restore/analysis/abstract-interpretation.js:674-689`) counts the same call unresolved (`1 of 1`), sets `complete: false` and limitation `unresolved-calls`.
  - callgraph uses `resolution === "unresolved" | "dynamic"` (`src/restore/analysis/callgraph.js:201-203`). Two layers answer the same question differently.
- **lever**: `redesign` — collapse call shape / effect / resolution / invalidation authority into `js.call` + `EffectOpInterface` + `CallOpInterface`; same-cut deletion; net LOC <= 0.
- **scope**: `CallExpression | NewExpression | OptionalCallExpression` only; tagged templates and import stay legacy; no IR tree, AnalysisManager, PassPipeline, planner, SSA, Block/Region, lowering DAG.
- **artifacts**: `docs/call-op.md` (binding spec), `.claude/goal/cut0-plan.md` (8-step plan), workflow `wf_5f9ab483-187`.
- **verdict**: **DESIGN ACCEPTED**; implementation authorized via the user's `/loop 1h /goal` request (D-01 closed). No source or ontology edit this tick.
- **baseline**: analysis 15,110 LOC; detect run `2026-12-04T05-59-26-328Z` 12/12 pass; analysis suite 197/197; ontology 2,325 triples, SHACL conforms, 6/6 ASK true.
- **residual uncertainty**: final LOC and dispatch performance are only knowable at implementation; `abstractUnresolvedOf` intentionally preserves abstract's binding-key semantics rather than unifying with callgraph resolution; tagged-template split remains known and is recorded, not hidden.
- **next hypothesis**: the `/loop 1h /goal` protocol advances one step per tick; stop at step 07 or after two BLOCKED ticks; do not open Cut 1 until step 07 accepts.

## 2026-12-04 — Cut 0 step 00 DONE (docs/restart)

- **step**: 00-docs-restart
- **status**: **DONE**
- **changes**:
  - `docs/call-op.md` — binding spec (Cut 0-A': js.call + eff single-authority extraction).
  - `.claude/goal/cut0-plan.md` — 8-step plan, decision log, `/loop 1h /goal` protocol, status table.
  - `docs/program-analysis.md` — pointer to the Cut 0 spec.
  - this ledger — D11 restart record plus this step entry.
- **gate**: `pnpm exec oxfmt --check docs/call-op.md docs/program-analysis.md .claude/goal/cut0-plan.md .claude/goal/ledger.md` passes; `git diff --stat` is limited to `docs/` and `.claude/goal/`; no `src/` or `ontology/` edit.
- **LOC**: analysis total unchanged at 15,110 (docs-only step).
- **4-gate / epistemic gates**: not applicable — no executable code changed; V&V baselines untouched.
- **residual risk**: repo-wide `pnpm check` still reports the pre-existing format issue in `.claude/commands/goal.md` (untouched; recorded in the plan). Step 01 must run its own targeted check and the effect suite.
- **next**: step 01-effect-authority.

## 2026-12-04 — Cut 0 step 01 DONE (effect authority)

- **step**: 01-effect-authority
- **status**: **DONE**
- **changes**:
  - added `eff.js` (closed effect lattice, `EffectOpInterface`, `joinEffects`, `effectsOf`/`categoryOf`).
  - added `op-ast.js` (function/class predicates, `mayBeObject`, three-mode `staticKeyOf`).
  - added `call-shape.js` (minimal `isCallNode`; step 02 extends it).
  - added `call-op.js` (intrinsic call effects, `ENV_CALLEES`/`ENV_MEMBERS`; step 03 extends it with `js.call`).
  - rewired `effect-model.js`: imports `EFFECT_CATEGORIES`/`highest`/`mayBeObject`/`isExpressionFunction`/`isCallNode`/`intrinsicCallEffects`; deleted the duplicated lattice, env sets, `CALL_TYPES`, `isMetaCallee`, `isEnvCallee`, and local `mayBeObject`.
  - added `eff.test.js`, `op-ast.test.js`, `call-op.test.js`; froze `fixtures/call-effect-golden.json` (50 probes) from the pre-change implementation before deletion.
  - updated `purity.test.js` REBUILD_FILES and `taxonomy.test.js` infrastructure set.
- **resolution of spec ambiguity**: spec §3.2 listed `FUNCTION_TYPES` as only the expression functions, but `references.isFunctionNode` uses the 6-type set. Kept `FUNCTION_TYPES` as the expression set, added `isExpressionFunction`, and made `isFunctionNode` use the broad `CALLABLE_TYPES`; no behavior drift. `call-shape.js` was created one step early (minimal `isCallNode`) so `CALL_TYPES` could be deleted in this cut; step 02 extends it.
- **gate**: `pnpm exec vitest run` on effect-model/purity/adversarial + eff/op-ast/call-op/taxonomy: **7 files, 259 tests pass**. Full analysis + rebuild effect/purity/adversarial: **20 files, 448 tests pass**. Targeted `oxfmt --check` passes; `oxlint` on changed source is clean.
- **LOC**: analysis total **15,347** (baseline 15,110; net **+237**). New files **388** lines; `effect-model.js` **925 → 774** (151 deleted). Step 01 is allowed to be net-positive; step 05 must remove at least 237 more to meet `net <= 0` and `total <= 15110`.
- **report parity**: effect classification is covered by the frozen 50-probe golden plus the full analysis suite; no report-shape change. Strict byte-identical `analyzeProgram` check remains at step 05.
- **residual risk**: final LOC arithmetic and dispatch performance are only knowable at step 05; `abstractUnresolvedOf` and tagged templates are intentionally untouched; `op-ast.staticKeyOf` is not yet wired into references/callgraph (step 02).
- **next**: step 02-shape-symbol.

## 2026-12-04 — Cut 0 step 02 DONE (shape / symbol)

- **step**: 02-shape-symbol
- **status**: **DONE**
- **changes**:
  - added `op-symbol.js` (92 lines): `bindingKeyOf`, `accessPathOf`, `rootSymbolOf`.
  - extended `call-shape.js` (14 → 214 lines): `targetNameOf`, `calleeIdentityOf`, `callSiteOf`; `isCallNode` retained.
  - rewired `references.js` (`addCall` 47 → 6 lines; local `accessPathOf`/`rootBindingOf`/`staticPropertyName`/`isFunctionNode`/`isClassNode` deleted; `accessPathOf` re-exported from `op-symbol`).
  - rewired `callgraph.js` (local static-key and function predicates deleted; uses `staticKeyOf`/`isFunctionNode`/`isExpressionFunction`).
  - rewired `symbolic-evaluate.js` (local `staticKeyName`/`staticCalleeName`/`accessNameOf` deleted; uses `staticKeyOf`/`targetNameOf`).
  - rewired `taint-spec.js` (`calleeIdentity` is a facade over `calleeIdentityOf`; local `staticPropertyName` deleted); updated `taint-flow.js` and `taint-findings.js` to pass the CallExpression path.
  - added `op-symbol.test.js` (3 cases) and `call-shape.test.js` (6 cases); taxonomy infrastructure set gains `op-symbol.js`.
- **spec deviations**:
  - `calleeShapeOf` renamed to `calleeIdentityOf`: the project's `anti-slop(no-shape-in-symbol-names)` rule forbids “shape” in symbol names. Behavior is unchanged; the rest of the contract is exact.
  - `calleeIdentity(path, table)` now takes the **CallExpression** path (the callee path no longer carries the call node). Both call sites updated; the sanitizer tests pass.
- **gate**: step suite **8 files / 90 tests pass**; full analysis + rebuild effect/purity/adversarial **22 files / 457 tests pass**; targeted `oxfmt --check` and `oxlint` clean.
- **LOC**: analysis total **15,309** (baseline 15,110; net **+199**). Step 02 delta **−38**. Step 05 must delete at least **199** more to meet `net <= 0` and `total <= 15110`.
- **report parity**: call records are asserted field-for-field against `extractReferences` in `call-shape.test.js`; symbolic/taint/reference/callgraph suites unchanged and green. Strict `analyzeProgram` byte comparison remains at step 05.
- **residual risk**: `calleeIdentity`'s signature change is the only semantic boundary in this step; all callers are updated and the sanitizer tests lock it. `op-ast.staticKeyOf` now serves three modes across references/callgraph/symbolic/taint.
- **next**: step 03-resolution-registry-verifier.

## 2026-12-04 — Cut 0 step 03 DONE (resolution authority)

- **step**: 03-resolution-registry-verifier
- **status**: **DONE** for the resolution extraction; **registry/verifier deferred to step 04**.
- **changes**:
  - added `call-resolve.js` (519 lines): moved the resolver family out of `callgraph.js`; `RESOLUTION_REASONS`, `resolveCall`, `joinResolutions`.
  - rewired `callgraph.js` to `calleeIdentityOf` + `resolveCall`; the resolver family is deleted (`callgraph.js` **828 → 415**, **−413**).
  - added `call-resolve.test.js` (26 cases: direct/iife/method, unresolved/dynamic reasons, super, join lattice).
  - updated `taxonomy.test.js` and `purity.test.js` file sets.
- **anti-bloat deviation**: `op-registry.js` and `op-verify.js` were implemented and tested, then **removed before this step closed**. Until `buildCallOps` consumes them in step 04, they are a shadow checker with no production caller, which the Anti-Bloat Law forbids. They return in step 04 together with `buildCallOps` and must be enforced on every built op.
- **gate**: step suite **3 files / 26 tests pass**; full analysis + rebuild **23 files / 468 tests pass**; targeted `oxfmt --check` and `oxlint` clean.
- **LOC**: analysis total **15,415** (baseline 15,110; net **+305**). Step 03 delta **+106** (new `call-resolve.js` 519 vs deleted `callgraph.js` resolver 413). Step 04 must delete (or trim) at least **305** lines to reach `net <= 0` and `total <= 15110`.
- **report parity**: callgraph tests are unchanged; call records still come from the same `calleeIdentityOf`/`callSiteOf` fields; resolution reasons match the previous resolver family.
- **spec discrepancy found**: `function f() {}; f = 1; f()` yields `non-function-binding` in the current implementation, not the spec table's `non-function-initializer`. The test locks the **actual** behavior; behavior parity wins over the spec table, and this ledger entry is the correction.
- **residual risk**: `joinResolutions` has no production caller yet (spec says it is unit-tested only); registry/verifier must be wired in step 04, not left as test-only surface.
- **next**: step 04-consumers.

## 2026-12-04 — Cut 0 step 04 DONE (consumer convergence; LOC gate still open)

- **step**: 04-consumers
- **status**: **DONE** for consumer convergence; the Cut 0 `net <= 0` gate is **not yet met** and moves to step 05.
- **changes**:
  - added `call-boundary.js` (35 lines): the shared `invalidateCapturedAndGlobals`; `abstract-interpretation` now calls it and its local `invalidateCallEffects` is deleted.
  - `abstract-interpretation` and `symbolic-evaluate` dispatch calls through `isCallNode`, removing three duplicated `case` arms each.
  - `callgraph.js` accepts `table`/`referencesById`; `index.js` passes its single table and reference index, so `analyzeProgram` no longer performs a second extraction.
  - added `call-consumers.test.js`: locks the `o.m()` split (callgraph `method` vs abstract `unresolved-calls`), the references/callgraph record parity, and the taint callee identity.
  - taxonomy infrastructure set gains `call-boundary.js`.
- **gate**: step 04 **9 files / 121 tests pass**; full analysis + rebuild **24 files / 471 tests pass**; targeted `oxfmt --check` and `oxlint` clean.
- **LOC**: analysis total **15,422** (baseline 15,110; net **+312**). Step 04 delta **+7**. The consumer dedup is real but tiny: most duplicated call branches were already deleted in steps 01–03, so the plan's assumption that step 04 would free ≥305 lines is **measured false**.
- **where the overage lives**: the seven new modules total **1,234** lines (`call-resolve` 519, `call-shape` 214, `op-ast` 143, `eff` 127, `call-op` 104, `op-symbol` 92, `call-boundary` 35). About 312 lines are unused-by-production surface or verbose docs.
- **step 05 trim plan** (must be done before the gate can pass, without lowering it):
  - `eff.js`: remove unused `joinEffects`, `effectCategoriesOf`, `EffectOpInterface`, `intrinsicEffects`, `effectsOf`, `categoryOf` (≈75 lines; the interface returns when `buildCallOps` consumes it).
  - `call-resolve.js`: remove `joinResolutions` (no production caller, ≈65 lines).
  - `op-symbol.js`: remove `bindingKeyOf` (no production caller, ≈9 lines).
  - compress JSDoc/blank lines in the new modules (≈160 lines) while keeping one-line docs on exports.
  - Expected recovery ≈309 lines; the remaining gap is ~3 lines and can be closed by the index/callgraph option plumbing.
- **registry/verifier**: still deferred. They return only with `buildCallOps`, as production consumers; re-adding them before that would recreate the shadow checker removed in step 03.
- **residual risk**: if step 05 cannot reach `total <= 15110` and `net <= 0`, it must record **BLOCKED/FRONTIER**, not relax the gate. The honest alternative is to revise Cut 0's scope with the user (e.g. accept a staged net-positive cut and move the gate to Cut 1).
- **next**: step 05-static-gates (trim + assert the gate).

## 2026-12-04 — Cut 0 step 05 DONE (static gates; LOC gate met)

- **step**: 05-static-gates
- **status**: **DONE**. The Cut 0 LOC gate is **met**: `15,103 <= 15,110`, net **−7**.
- **parsimony trim** (production-unused surface removed, not guards):
  - `eff.js` 127 → 40: kept `EFFECT_CATEGORIES` / `SEVERITY` / `rankOf` / `highest`; removed the unused effect-interface fold (`joinEffects`, `effectCategoriesOf`, `EffectOpInterface`, `effectsOf`, `categoryOf`).
  - `call-resolve.js` 519 → 326: removed `RESOLUTION_REASONS` and `joinResolutions` (no production caller) and trimmed internal JSDoc.
  - `op-symbol.js` 92 → 81: removed `bindingKeyOf` (no production caller).
  - `call-shape.js` 214 → 178, `op-ast.js` and `call-boundary.js` comment trim.
- **new gates**:
  - `tests/restore/analysis/loc-budget.test.js`: total `<= 15110`; old-owner symbols absent; no `node:vm/fs/child_process/worker_threads`, no `new Function(`, no `require(`; one binding table in `analyzeProgram`.
  - `tests/restore/analysis/export-surface.test.js`: freezes the 9 library exports and 21 restore exports; asserts `api.json` records `analyzeProgram`; compares four `analyzeProgram` reports against `fixtures/analyze-golden.json`.
  - `tests/restore/analysis/fixtures/analyze-golden.json` (4 cases, 40 KB).
- **API baseline correction**: `tests/vv/baselines/api.json` now records `analyzeProgram` (type function, arity 1). This closes the P0 drift from the maturity assessment; `check/api-compat` now reports `additions: 0, breaking: 0`.
- **gate**: step 05 **3 files / 15 tests pass**; full analysis + rebuild **26 files / 475 tests pass**; `pnpm vv:detect` **pass (12/12 checks)**; targeted `oxfmt`/`oxlint` clean.
- **LOC**: analysis total **15,103** (baseline 15,110; net **−7**). Step 05 delta **−319**.
- **residual risk**: only **7 lines** of headroom remain; any future Cut 0 edit must not grow the module. `RESOLUTION_REASONS`/`joinResolutions`/`bindingKeyOf`/`EffectOpInterface` are absent by design and return only with `buildCallOps` in Cut 1. Registry/verifier remain deferred for the same anti-bloat reason.
- **spec deviation**: the spec's reason vocabulary and join lattice are not in production; they are removed rather than kept as test-only surface, per the Anti-Bloat Law.
- **next**: step 06-ontology.

## 2026-12-04 — Cut 0 step 06 DONE (ontology, code-verified)

- **step**: 06-ontology
- **status**: **DONE**.
- **schema** (`ontology/schema/cj-ontology.ttl`): added `cj:AnalysisInfrastructure`, `cj:ResolutionReason`, `cj:OpDefinition`; added `cj:resolutionKind`, `cj:reasonCode`, `cj:isInfrastructure`.
- **facts** (`ontology/facts/cj-facts.ttl`):
  - seven `cj:AnalysisInfrastructure` components: `eff.js`, `op-ast.js`, `op-symbol.js`, `call-shape.js`, `call-resolve.js`, `call-op.js`, `call-boundary.js`;
  - `cj:analysisModule cj:hasComponent` the seven components;
  - eighteen `cj:ResolutionReason` individuals (16 unresolved + 2 dynamic), each bound to `src/restore/analysis/call-resolve.js`;
  - corrected `cj:effectMeta`: the comment no longer claims “meta 关闭全部结构变换”; sourceFile is `src/restore/analysis/call-op.js` (the meta emitter).
- **shapes** (`ontology/shapes/cj-shapes.ttl`): `AnalysisInfrastructureShape` (`isInfrastructure true`), `ResolutionReasonShape` (`resolutionKind` in unresolved/dynamic, one `reasonCode`).
- **ASK** (`ontology/shapes/cj-invariants.sparql`): INV-7..12 — 18 reasons/16+2/unique codes, 7 infrastructure components, module claims 7, **zero `OpDefinition` individuals**, meta source/rank, dynamic reasons present and `resolution-conflict` absent.
- **README**: documents the Cut 0 facts, the 18 reasons, the zero-op deferral and the 12 ASK invariants.
- **gate**: combined graph **2,536 triples**; `validate` ok; `lint` 0 issues; SHACL **conforms: true** (438 focus nodes, 0 violations); **12/12 ASK true**; `pnpm vv:detect` pass (12/12 checks); `oxfmt` on the README passes.
- **LOC**: analysis total **15,103** (unchanged; ontology is not in the LOC count). The Cut 0 gate remains met.
- **deviations (code-verified)**:
  - 18 reasons, not 19: `resolution-conflict` is intentionally absent because `joinResolutions` was removed (no production caller).
  - `OpDefinition` is vocabulary only: **zero individuals**; no `OpInterface` or `VerifierRule` facts until `buildCallOps` becomes production code. INV-10 makes this deferral machine-checked.
- **residual risk**: when `buildCallOps` lands in Cut 1, INV-10 must be replaced and op/interface/verifier facts added in the same change. `effectMeta` now points at `call-op.js`; the layer fact still points at `effect-model.js` because that is where effect walking lives.
- **next**: step 07-docs-and-acceptance.

## 2026-12-04 — Cut 0 step 07 DONE / LOOP COMPLETE (docs + acceptance)

- **step**: 07-docs-and-acceptance
- **status**: **DONE**; **Cut 0 LOOP COMPLETE**.
- **docs**:
  - `src/restore/analysis/README.md` lists the seven infrastructure modules (`eff`, `op-ast`, `op-symbol`, `call-shape`, `call-resolve`, `call-op`, `call-boundary`) and the deferred op/registry/verifier.
  - `docs/program-analysis.md` records the Cut 0 status, the intentional `o.m()` split and the 15,103 LOC.
  - `README.md` records the call-shape/resolution convergence and the Cut 1 deferral.
- **acceptance**:
  - `pnpm vv` **ACCEPTED**, run `2026-12-04T13-15-58-212Z`: detect 12/12, test **1709/1709**, verify 38/38, evaluate **97.19**, confirm 10/10 and 12/12 requirements, accept **16/16 criteria**, 0 failed / 0 waived.
  - holdout `node tests/reconstruction/cli.js --count 10 --seed 12345 --cff`: canonical exact **100%**, oracle pass **100%**, certificates **23/23**, PASS.
  - sensitivity `--seed 777 --cff`: canonical exact **100%**, oracle pass **100%**, certificates **26/26**, PASS.
  - counterfactual mutants: removing the intrinsic `call` effect broke **49** call-op tests; disabling `hasMemberMutation` broke the member-mutation test; both restored and green (**62/62**).
- **LOC**: **15,103** (baseline 15,110; net **−7**). `analyzeProgram` golden and `api.json` unchanged since step 05.
- **Pareto verdict**: **ACCEPT** — soundness/closure/lint/fidelity unchanged; parsimony improved (one call authority, net-negative LOC); no baseline or rule weakening.
- **what is proved**: one effect lattice, one access-path/static-key owner, one call-site producer, one resolver, one call-boundary; `o.m()` remains `method` in callgraph and `unresolved-calls` in abstract, by design.
- **residual uncertainty**: registry/verifier/`buildCallOps`/`EffectOpInterface`/reason vocabulary/`joinResolutions`/`bindingKeyOf` deferred to Cut 1; only **7 lines** of LOC headroom; `resolution-conflict` is absent because its producer was removed; `call-op.js` emits meta while the structural-transform gate lives in rebuild/globals.
- **loop**: `/loop 1h /goal` cron `39181f91` is stopped at this boundary. Cut 1 requires a new explicit restart with `buildCallOps`.
