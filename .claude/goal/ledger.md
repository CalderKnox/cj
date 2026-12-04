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
