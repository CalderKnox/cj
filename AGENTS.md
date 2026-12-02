# [AGENTS.md](https://agents.md/)

## What this repository is

`cj` is a pure-ESM JavaScript (Node, Babel 8) deobfuscator with three increasingly strict modes:

1. **deobfuscate** (default) — iterative Babel passes that simplify expressions, literals,
   lookup tables, inlining, statement sugar and switch dispatchers;
2. **rebuild** (`--rebuild`) — side-effect-free whole-program fixed-point rebuild with
   structural deletions, static contracts, proofs and fail-closed audit;
3. **restore** (`--restore`) — rebuild plus closed-runtime behavioral equivalence
   verification (quickjs, fixed seed/clock, replay + state fingerprints).

There is no build step and no TypeScript. `src/cli.js` is the executable (`cj`); the library
entry is `src/index.js`.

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

`pnpm vv` is the repository-level definition of done. It runs the 11 static checks
(format/lint/types/syntax/static/dead-code/duplicate/complexity/code-smell/api-compat/
documentation), the Vitest suite, 8 verification lanes, evaluation, confirmation and
acceptance. Evidence is written under `.vv/reports/<run-id>/`; `accept` fails if an upstream
stage is missing or evidence was tampered with.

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

## Architecture

```
src/
  cli.js                    # argument parsing + IO; no transform logic
  index.js                  # public barrel
  utils/                    # shared layer
    deobfuscate.js          # buildPlugins / runPipeline / sync + async APIs
    babel.js                # transform/generate wrappers
    globals.js              # global taint, direct eval / with detection
    quickjs-wasi.js         # WASM loader + low-level QuickJS VM
  engine/                   # execution runtime (no Babel passes)
    sandbox.js              # createSandbox(): driver + shim environment
    runtime/                # quickjs (strong isolation, default) and vm (weak isolation)
    shim/                   # browser-shaped environment injected into the guest
    closed.js               # closed runtime: fixed seed + virtual clock + fingerprint
    snapshot.js             # post-execution observable state
    describe.js             # stable value serialization for fingerprints
    equivalence.js          # replayProgram / verifyEquivalence
    quickjs-sandbox.js      # restricted decoder executor (async prepare + sync evaluate)
    verify/                 # adversarial probes
  restore/                  # restore platform
    analysis/effect-model.js # MECE effect classification + purity
    model/contract.js        # directives / module linkage / program bindings contract
    transformer/             # ONLY transform categories and their pass-internal helpers
      expression/ statement/ declaration/ control-flow/ inline/ reference/
    rebuild.js               # fixed-point rebuild + audit
    restore.js               # rebuild + closed-runtime equivalence orchestrator
    clean.js                 # one-stop fail-closed cleaner (strict + verify + replays >= 2 enforced)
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
sandbox path allows more rounds.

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
  interpretation, symbolic execution, call graph, taint). When `abstract` and `symbolic` both
  run, `cross-validate.js` compares their branch proofs into `report.hybrid`; contradictory
  proofs are reported as `layer-disagreement` and force `complete=false`.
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

- `README.md` — capabilities, CLI options, pass safety boundaries.
- `src/engine/README.md` — isolation model, shim architecture, detection gaps.
- `docs/bundle-rebuild.md` — effect taxonomy, guards, z3 laws, audit schema.
- `docs/restore-spec.md` — SDD spec and acceptance criteria for closed-runtime restore.
- `docs/verification-validation.md` — six-stage V&V contract and evidence format.
- `docs/engine-verification.md` — engine proof obligations and threat model.
