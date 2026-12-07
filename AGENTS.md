# AGENTS.md

## What this repository is

`cj` is a pure-ESM JavaScript (Node, Babel 8) deobfuscator with four modes:

1. **deobfuscate** (`--deobfuscate`) — fast, unverified Babel passes;
2. **rebuild** (`--rebuild`) — side-effect-free fixed-point rebuild + static contracts + fail-closed audit;
3. **restore** (`--restore`) — rebuild + closed-runtime behavioral equivalence;
4. **clean** (default, `--clean`) — rebuild + equivalence (quickjs, fixed seed/clock, replay + state fingerprints) + differential output lint.

`--analyze` is read-only JSON analysis, never a transform. No build step, no TypeScript. CLI: `src/cli.js`; library: `src/index.js`.

## Ownership

| Area | Canonical document |
| --- | --- |
| Capabilities, CLI, pass safety, directory layout | [README.md](README.md) |
| Agent workflow, architecture, invariants, V&V | this file |
| Code-verified modules / lanes / invariants | [ontology/README.md](ontology/README.md) |
| Specs and proof obligations | [docs/](docs/) |

Routing: engine/runtime → `src/engine/README.md`, `docs/engine-verification.md`; rebuild/restore/clean → `docs/bundle-rebuild.md`, `docs/restore-spec.md`, `docs/clean-spec.md`; analysis layers → `docs/program-analysis.md`, `src/insights/README.md`; CPG/slicing → `docs/cpg.md`; insight engine → `docs/insight-engine.md`; MLIR-shaped IR → `docs/analysis-ir.md`; reconstruction → `docs/reconstruction-inverse-problem.md`; V&V → `docs/verification-validation.md`, `tests/vv/config.json`.

## Ontology first

`ontology/` is the code-verified semantic model. Before touching architecture, passes, analysis layers, public interfaces, engine/runtime or V&V:

1. Load the combined graph: `cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl > "$TMPDIR/cj-ontology-all.ttl"`, then `onto_load` it.
2. Query module dependencies, pass → guard → effect, lane counts, invariant evidence and API arity.
3. `onto_shacl` with `ontology/shapes/cj-shapes.ttl` must return `conforms: true`; every ASK in `ontology/shapes/cj-invariants.sparql` must be `true`.
4. Add only verified facts, each bound to `cj:sourceFile` and at least one `rdfs:label` / `rdfs:comment`; never paste implementation or infer rules.
5. Any module / pass / guard / layer / lane / invariant / export change updates `ontology/facts/cj-facts.ttl` in the same commit and re-runs validate/lint/SHACL/ASK.

## Definition of done

`pnpm vv` is the repository definition of done: detection (13 checks: format, lint, output-lint, types, syntax, static, dead-code, duplicate, complexity, code-smell, api-compat, documentation, ontology), Vitest (12 test lanes), 10 validate lanes, evaluation, confirmation and acceptance. Evidence lands under `.vv/reports/<run-id>/`; `accept` fails on missing/tampered upstream evidence. Refresh baselines only for intentional output changes. Commands live in [README.md → 开发命令](README.md#开发命令).

## Layering

- AST transforms live only under `src/restore/transformer/<category>/`; pass helpers stay with their pass. No runtime/analysis/model/verification modules there.
- `src/engine/` owns execution: VM drivers, shims, closed runtime, snapshots, fingerprints, replay/equivalence, QuickJS decoder sandbox. It must not depend on Babel passes.
- `src/insights/` is the top-level read-only analysis/insight package; `src/restore/model/` owns contracts/stats. `rebuild.js` / `restore.js` orchestrate, not accumulate pass logic.
- Dependency direction is one-way: `cli/utils/restore → engine`; transformer passes receive executors, never create VMs. `restore → insights` is also one-way; insights never imports restore.
- `ANALYSIS_IDS` / `ANALYSIS_LAYERS` are frozen: CPG, insight kernels and facades are infrastructure, not new MECE layers.

## Pipeline

`src/utils/deobfuscate.js#buildPlugins` fixes order: expression/literal normalization, JSON/numeric/object/split/array projections, table/lookup/inlining, then `Program.exit` passes (switch/checksum dispatcher, sandbox decoder, single-binding/comma normalization, declaration merge, unused-catch removal, directive protection last). `splitSequences` runs before directive protection. Sandbox decoding runs after dispatcher unrolling; the same `Program.exit` also evaluates closed pure expressions (string decode chains, deterministic builtins) when `sandbox` is enabled, disabled by `dynamicEval:false`. All pipelines share `src/shared/fixpoint.js`: state is the generated code string, convergence is `previous === current`, non-adjacent repeats are cycles, and `maxRounds` stops with the last output. Round budgets are one policy in `src/shared/budgets.js` (sync 4; sandbox / rebuild / reduction 8). `deobfuscate()` is best-effort: it returns the last state and reports `stopReason` (`converged | cycle | max-rounds`); `rebuildBundle()` maps non-convergence to `not-converged` and reverts. `rebuildBundle()` still rejects `dynamicEval` and never executes input.

Sync API cannot run the async QuickJS sandbox. `deobfuscateAsync()` pre-scans decoder candidates, `sandbox.prepare()` executes them, then a sync pass reads cached results. Replay sources run twice in fresh VMs with `Object.is` agreement and budgets. Prototype writes/deletions, `eval` / `Function` / `with` disable candidate classes. Candidate discovery and `fold-hybrid-constants.js` consume the shared hybrid-analysis evidence; direct literals/function bindings never build a CFG.

## Rebuild / restore invariants

- `rebuildBundle()` never executes input; it rejects `decodeStrings`, `sandbox`, `reduce` / `reduction`. It iterates to a fixed point, then checks static contract and convergence; for deterministic passes convergence implies idempotence (`rebuild(rebuild(x)) === rebuild(x)`), which the property tests assert. `strict` returns the original input on failure; `strict:false` returns `unverified`.
- Structural deletion is limited to MECE effect `none` under explicit guards: pure expression statements, constant dead branches without `var`/function hoisting, unreferenced function-local bindings with pure initializers, unreferenced catch bindings. Severity order: `none < read < bind < module < call < env < write < async < control < meta`. Direct `eval`/`with` disables structural transforms.
- Effects are owned by `src/insights/effect-model.js`; deletion guards remain the final authority. Cross-pass hazards (declaration merge into dead branches, destructuring getters) are real and must be inspected at the branch root.
- `cleanBundle` forces `strict:true`, `verify:true`, `replays>=2`, and a differential oxlint gate (`-D correctness --deny-warnings`; only `no-unused-vars` residue). Lint failure or missing oxlint reverts to input and writes no output.
- `restoreProgram` is fail-closed: `verified` needs the rebuild contract plus stable, equal replay fingerprints. Truncated observations, `vm` and module configs never count as equivalent; statuses are `equivalent | different | unstable | inconclusive`. Source-text introspection is explicitly not preserved.
- `restoreProgram({reduce:true})` / `clean --reduce` runs `verified-reduction.js`; every delete/stub/IIFE candidate is compared against the **original input** in quickjs with `replays>=2`; only `equivalent` is accepted. Budgets are counts, not wall-clock. `rebuildBundle()` remains non-executing.
- `src/insights/` is read-only: CFG/effects/references/dataflow/abstract/symbolic/callgraph/taint/dynamic evidence. `investigate()` adds CFA, constraints, types/effects, static AST patterns (`patterns.js`), runtime trace validation (`trace.js`), probe/fuzz/concolic plans (`probe-plan.js` / `fuzz.js`) and a judgement with evidence/explanation/confidence/verdict. `restore-evidence.js` is the restore-facing facade (`audit.insight`, optional `--insight`), and `program-analysis.js` is the shared CFG/binding-table/lazy-layer facade used by `hybrid-analysis.js`. Evidence-aware reduction only reorders candidate attempts; quickjs replay equivalence remains the acceptance gate. Insight evidence never changes delete/rebuild/equivalence decisions.
- `runtime-instrument.js` (restore) provides real dynamic analysis: it instruments an in-memory copy with `__cj_*` probes, executes it in the quickjs closed runtime, and records calls/branches/parameter values/value-flow taint plus fuzz crashes/coverage. Probes always include the preamble; method-style sources are evaluated once; taint matches ordered source→sink events only (string substring, non-string equality); events are read in 900-item chunks and timers are drained. Fuzz applies target arguments and uses an uninstrumented control run to separate program errors, instrumentation failures and timeouts; `complete` is false on any truncation, instrumentation failure, timeout or unapplied arguments. `--runtime-trace` / `--fuzz` are restore/clean only; the disk file is never modified and dynamic taint is a documented value-flow heuristic.
- Dynamic evidence for `--analyze` is injected pure data (`sourceHash` + `complete`); the analyzer never executes input. `--restore/--clean --runtime-trace/--fuzz` are the execution path. Unobserved branches/sinks are not refutations; contradictions set `complete=false`.

## Testing and V&V

- Tests mirror modules under `tests/`; `tests/engine/`, `tests/rebuild/`, `tests/restore/` add adversarial matrices, z3 proofs, fast-check properties and differential tests. Engine tests use the real quickjs-wasi runtime — do not mock it.
- `tests/reconstruction/` is a paired inverse-problem benchmark wired as `validate/reconstruction`; changing corpus/thresholds/proof boundary needs matching config and ontology updates.
- `tests/vv/` is repo tooling, not library API: 13 checks, 12 test lanes, 10 validate lanes, minimum 2080 tests, fail-closed `configHash` + `corpusHash` + `contentHash` binding. `check/ontology` requires the `open-ontologies` CLI and fails closed when missing (CI pins v2.1.0). `strict` zero-tolerates _semantic_ detect warnings and lint warnings; `check/static` / `check/dead-code` advisories are budgeted by their configured `maxWarnings` (100), not forced to zero.
- Public API shape is baselined in `tests/vv/baselines/api.json`; changing `src/index.js` exports requires an intentional baseline update.
- Formatting is oxfmt defaults; lint is oxlint with zero tolerated errors/warnings. Complexity/file-size thresholds live in `tests/vv/checks/`.

## Code standards

Follow the Ultracite preset (oxlint + oxfmt): pure ESM, `const` over `let`, `for...of`, optional chaining, early returns, braces on every `if`, no nested ternaries, no import cycles, no `console`/`debugger`/`TODO` in new code, JSDoc on exported functions. Run `pnpm check` / `pnpm fix` before committing.

## Further reading

- [README.md](README.md) — capabilities, CLI, layout.
- [ontology/README.md](ontology/README.md) — semantic model and validation.
- `src/engine/README.md` — isolation, shims, detection gaps.
- `src/insights/README.md` — analysis layers, CPG/insight contracts.
- `docs/program-analysis.md` — report contract and budgets.
- `docs/insight-engine.md` — insight verbs, capability taxonomy, judgement model.
- `docs/cpg.md` — CPG schema, CDG/DUG, slicing, Joern mapping.
- `docs/analysis-ir.md` — MLIR-shaped CJIR.
- `docs/reconstruction-inverse-problem.md` — paired ground truth and proof boundaries.
- `docs/verification-validation.md` — six-stage V&V contract.
- `docs/engine-verification.md` — engine proof obligations.
