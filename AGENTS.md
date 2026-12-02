# [AGENTS.md](https://agents.md/)

## What this repository is

`cj` is a pure-ESM JavaScript (Node, Babel 8) deobfuscator with one fast unverified path and
three fail-closed modes of increasing strictness:

1. **deobfuscate** (`--deobfuscate`) — fast, unverified Babel passes that simplify expressions,
   literals, lookup tables, inlining, statement sugar and switch dispatchers;
2. **rebuild** (`--rebuild`) — side-effect-free whole-program fixed-point rebuild with
   structural deletions, static contracts, proofs and fail-closed audit;
3. **restore** (`--restore`) — rebuild plus closed-runtime behavioral equivalence
   verification;
4. **clean** (default) — rebuild + closed-runtime equivalence (quickjs, fixed seed/clock,
   replay + state fingerprints) + output lint, fail-closed.

`--analyze` is a read-only JSON analysis mode, not a transformation mode.

There is no build step and no TypeScript. `src/cli.js` is the executable (`cj`); the library
entry is `src/index.js`.

This file is the agent/developer operating manual. User-facing capabilities, the CLI option
reference and pass-by-pass safety boundaries live in [README.md](README.md); do not duplicate
them here. The code-verified semantic model lives in [ontology/README.md](ontology/README.md).

### Documentation ownership

| Area                                                                        | Canonical document                       | Owns                                       | Does not own                                |
| --------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------ | ------------------------------------------- |
| Product capabilities, CLI usage, pass safety boundaries, known limitations  | [README.md](README.md)                   | user-facing behavior and examples          | agent workflow, ontology                    |
| Agent workflow, architecture, layering, invariants, V&V, definition of done | this file                                | how to change and verify the repo          | CLI option reference, pass-by-pass examples |
| Code-verified semantic facts and constraints                                | [ontology/README.md](ontology/README.md) | modules, passes, guards, lanes, invariants | tutorials, full source                      |
| Specs and proof obligations                                                 | [docs/](docs/)                           | SDD contracts and threat models            | quick start                                 |

### Where to look

| Task                                   | Read first                                                                                                                               |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Understand CLI behavior or pass safety | [README.md](README.md)                                                                                                                   |
| Change/add a transform pass            | Architecture, Layering rules, then query the ontology                                                                                    |
| Touch engine/runtime                   | [src/engine/README.md](src/engine/README.md), [docs/engine-verification.md](docs/engine-verification.md)                                 |
| Change rebuild/restore/clean           | [docs/bundle-rebuild.md](docs/bundle-rebuild.md), [docs/restore-spec.md](docs/restore-spec.md), [docs/clean-spec.md](docs/clean-spec.md) |
| Add/change an analysis layer           | [docs/program-analysis.md](docs/program-analysis.md), [src/restore/analysis/README.md](src/restore/analysis/README.md)                   |
| Add/change a V&V lane                  | [docs/verification-validation.md](docs/verification-validation.md), `tests/vv/config.json`                                               |
| Ask what depends on what               | Query the ontology first (below)                                                                                                         |

## Semantic knowledge base (ontology)

`ontology/` is the project's code-verified semantic model. Treat it as the first stop for
architecture questions, not as generated documentation to ignore.

- `ontology/schema/cj-ontology.ttl` — OWL classes/properties for modules, layers, interfaces,
  transform passes, guards, analysis layers, effect categories, runtimes, V&V stages/lanes,
  invariants and status values.
- `ontology/facts/cj-facts.ttl` — individuals verified against source files; every fact carries
  `cj:sourceFile` (repo-relative) and at least one `rdfs:label` / `rdfs:comment`.
- `ontology/shapes/cj-shapes.ttl` — SHACL constraints for evidence binding, module/interface
  shape, structural-pass guards, stage ordering and layering rules.
- `ontology/shapes/cj-invariants.sparql` — ASK invariants that SHACL Core cannot express
  (effect-rank uniqueness, only `none` deletable, forbidden dependency edges, V&V chain,
  source binding, lane counts).

Before implementing or reviewing a change that touches architecture, transform passes,
analysis layers, public interfaces, engine/runtime or V&V, query the ontology first:

1. Load the combined graph because `onto_load` replaces the active store:
   `cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl > "$TMPDIR/cj-ontology-all.ttl"`,
   then `onto_load` that file.
2. Use `onto_query` for module dependencies, pass → guard → effect, V&V lane counts,
   invariant evidence and public API arity.
3. Use `onto_shacl` with `ontology/shapes/cj-shapes.ttl`, and run the ASK queries in
   `ontology/shapes/cj-invariants.sparql`; both must pass (`conforms: true`, each ASK `true`).
4. Do not copy full source into the graph. Add only facts you verified, each bound to a
   repo-relative `cj:sourceFile`; do not infer or invent business rules.
5. After a code change that adds/removes a module, pass, guard, analysis layer, V&V lane,
   status, invariant or public export, update `ontology/facts/cj-facts.ttl` (and schema/shapes
   if the vocabulary changed) in the same change. Re-run `onto_validate`, `onto_lint`,
   `onto_shacl` and the ASK invariants.

## Commands

Package manager is pnpm (`pnpm-lock.yaml`).

```bash
pnpm install

pnpm test                                  # full Vitest suite
pnpm vitest run tests/expression.test.js   # one test file
pnpm vitest run tests/expression.test.js -t "folds"  # one test by name
pnpm test:watch
pnpm test:rebuild
pnpm test:restore

pnpm vv                                    # full six-stage V&V gate
pnpm vv:detect                             # a single stage (also :test/:verify/:evaluate/:confirm/:accept)
pnpm vv:baseline                           # regenerate detection baseline (intentional output changes only)
pnpm engine:verify                         # engine probes + determinism report

pnpm oxfmt src tests README.md docs package.json   # format (no config, defaults)
pnpm oxlint -f agent src tests                    # lint
```

`pnpm vv` is the repository-level definition of done. It runs the detection stage (12 static
checks: format/lint/output-lint/types/syntax/static/dead-code/duplicate/complexity/
code-smell/api-compat/documentation), the Vitest suite, 8 validate lanes, evaluation,
confirmation and acceptance. Evidence is written under `.vv/reports/<run-id>/`; `accept` fails if an upstream
stage is missing or evidence was tampered with.

A code change is not complete until `pnpm vv` passes and any ontology facts affected by the
change are updated and re-validated (see below). Refresh V&V baselines only for intentional
output changes.

CLI modes:

```bash
node src/cli.js input.js [-o out.js]                        # default: clean (strict + verify + lint)
node src/cli.js input.js --deobfuscate [--compact]          # fast, unverified path
node src/cli.js input.js --sandbox --sandbox-timeout 500    # implies --deobfuscate
node src/cli.js input.js --rebuild --audit rebuild.audit.json
node src/cli.js input.js --restore --replays 2 --audit restore.audit.json
node src/cli.js input.js --clean --audit clean.audit.json   # strict + verify + replays >= 2, enforced
node src/cli.js input.js --analyze [--analyses dataflow,taint]  # read-only JSON model report
```

### Layering rules

- All AST transforms live under `src/restore/transformer/<category>/`. Each category contains
  pass entries and helpers owned by those passes; do not add runtime, analysis, model or
  verification modules there. A pass that needs execution receives an engine-provided executor
  as an option — it never creates a VM.
- `src/engine/` owns all execution/runtime concerns: VM drivers, shims, closed runtime,
  snapshots, fingerprints, replay/equivalence and the restricted QuickJS decoder sandbox.
  It must not depend on Babel passes.
- `src/restore/{analysis,model}` are shared cross-pass layers. `rebuild.js` and `restore.js`
  orchestrate; they should not accumulate pass logic.
- Dependency direction is one-way: `cli/utils/restore → engine`; transformer passes use
  engine only through injected executors.

### Deobfuscation pipeline

`src/utils/deobfuscate.js#buildPlugins` fixes pass order. Expression/literal normalization
comes first to create constant keys; table/lookup and inlining follow; `Program.exit` passes
(switch dispatcher, declaration merge, directive protection) run last, and directive
protection must stay last. `runPipeline` re-parses and regenerates each round until output is
stable or `maxRounds` is reached.

The sync API cannot run the QuickJS sandbox because `quickjs-wasi` VM creation is async.
`deobfuscateAsync()` uses a two-phase loop: a read-only pre-scan collects candidate decoder
sources, `sandbox.prepare()` executes them asynchronously, then the synchronous Babel pass
reads cached results. New candidates discovered in one round are picked up in the next, so the
sandbox path allows more rounds. Candidate discovery may consult the analysis engine
(`hybrid-analysis.js`) to prove variable arguments, constant aliases and constant-pool decoder
functions; direct literals and direct function bindings never build a CFG. The same evidence
drives `fold-hybrid-constants.js`, which folds proven-constant reads and known global decoder
calls in the synchronous fast path (disable with `hybridFold: false`; `rebuildBundle()` does not
enable it).

### Rebuild / restore invariants

- `rebuildBundle()` never executes input and rejects semantics-changing options
  (`decodeStrings`, `sandbox`). It iterates to a fixed point, then checks the static contract,
  convergence and idempotence. In `strict` mode (default) any failure returns the original
  input (`status: "reverted"`); `strict: false` returns the candidate as `unverified`.
- Structural deletions are limited to MECE effect `none` under explicit guards: pure
  expression statements inside functions, constant dead branches containing no `var`/function
  hoisting, and unreferenced function-local bindings with pure initializers. `read`, `call`,
  `env`, `write`, `async`, `control` and `meta` are never deleted or reordered. Direct `eval`
  or `with` disables all structural transforms.
- Effects are classified by `analysis/effect-model.js` with severity
  `none < read < bind < module < call < env < write < async < control < meta`; the reported
  category is the maximum severity.
- `analysis/` is a layered hybrid engine (CFG, effects, references, dataflow, abstract
  interpretation, symbolic execution, call graph, taint, dynamic evidence). When `abstract`
  and `symbolic` both run, `cross-validate.js` compares their branch proofs into
  `report.hybrid`; contradictory proofs are reported as `layer-disagreement` and force
  `complete=false`. `dynamic.js` cross-validates caller-injected runtime observations
  (branches, sinks, concrete inputs) against the static proofs and runs concolic
  execution via `symbolic-concolic.js`; it never executes input or creates a VM, and
  unobserved branches/sinks are never treated as refutations.
- Cross-pass hazards are real: declaration merging can move `var` into a dead branch, so the
  dead-branch guard must inspect the branch root itself, not only descendants. Destructuring
  declarations are refused because destructuring can trigger getters.
- `cleanBundle` / `--clean` is the one-stop fail-closed path: it forces `strict: true`,
  `verify: true` and `replays >= 2`, and applies a differential oxlint output gate
  (`-D correctness --deny-warnings`, only `no-unused-vars` residue allowed). Lint failure
  reverts to the input and writes no output; see `audit.clean.lint`.
- `restoreProgram()` is fail-closed. `verified` requires the rebuild contract plus stable,
  equal replay fingerprints. Truncated observations or `vm`/module configurations never count
  as equivalent; statuses are `equivalent | different | unstable | inconclusive`, with
  `inconclusive` treated as failure under `strict`. Source-text introspection (function
  `toString`, stack line/column) is explicitly not preserved.

### Testing and V&V

- Tests mirror modules under `tests/`; `tests/engine/`, `tests/rebuild/` and `tests/restore/`
  add adversarial matrices, z3 formal proofs, fast-check property tests and semantic
  differential tests. The engine tests execute the real quickjs-wasi runtime — do not mock it.
- `tests/vv/` is the repo-level V&V framework, not library API. Its config is strict:
  12 checks, 11 test lanes, 8 validate lanes, minimum test count and fail-closed evidence
  binding (`configHash` + `corpusHash`). Baselines live in `tests/vv/baselines/`; refresh them
  only when an output change is intentional.
- Public API shape is baselined in `tests/vv/baselines/api.json`; changing exports from
  `src/index.js` requires an intentional baseline update.
- Formatting uses oxfmt defaults and linting uses oxlint with zero tolerated errors/warnings
  in V&V. Complexity and file-size thresholds are enforced by `tests/vv/checks/`.

## Further reading

Canonical ownership is defined in [Documentation ownership](#documentation-ownership);
this list is only a routing table.

- [README.md](README.md) — user-facing capabilities, CLI options, pass safety boundaries.
- [ontology/README.md](ontology/README.md) — semantic model layout, validation and query workflow.
- `src/engine/README.md` — isolation model, shim architecture, detection gaps.
- `src/restore/analysis/README.md` — MECE analysis layers, conventions and boundaries.
- `docs/bundle-rebuild.md` — effect taxonomy, guards, z3 laws, audit schema.
- `docs/restore-spec.md` — SDD spec and acceptance criteria for closed-runtime restore.
- `docs/clean-spec.md` — one-stop clean requirements, BDD scenarios and failure semantics.
- `docs/program-analysis.md` — analysis report contract and budgets.
- `docs/verification-validation.md` — six-stage V&V contract and evidence format.
- `docs/engine-verification.md` — engine proof obligations and threat model.
