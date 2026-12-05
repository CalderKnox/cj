# [AGENTS.md](https://agents.md/)

## What this repository is

`cj` is a pure-ESM JavaScript (Node, Babel 8) deobfuscator with one fast unverified path and three fail-closed modes of increasing strictness:

1. **deobfuscate** (`--deobfuscate`) — fast, unverified Babel passes that simplify expressions, literals, lookup tables, inlining, statement sugar and switch dispatchers;
2. **rebuild** (`--rebuild`) — side-effect-free whole-program fixed-point rebuild with structural deletions, static contracts, proofs and fail-closed audit;
3. **restore** (`--restore`) — rebuild plus closed-runtime behavioral equivalence verification;
4. **clean** (default) — rebuild + closed-runtime equivalence (quickjs, fixed seed/clock, replay + state fingerprints) + output lint, fail-closed.

`--analyze` is a read-only JSON analysis mode, not a transformation mode.

There is no build step and no TypeScript. `src/cli.js` is the executable (`cj`); the library entry is `src/index.js`.

This file is the agent/developer operating manual: workflow, architecture, invariants and V&V. User-facing capabilities, the CLI and **command reference**, **directory layout** and pass-by-pass safety boundaries are owned by [README.md](README.md) (see [开发命令](README.md#开发命令) and [目录结构](README.md#目录结构)); do not duplicate them here. The code-verified semantic model lives in [ontology/README.md](ontology/README.md).

### Documentation ownership

| Area | Canonical document | Owns | Does not own |
| --- | --- | --- | --- |
| Product capabilities, CLI usage, pass safety boundaries, known limitations | [README.md](README.md) | user-facing behavior and examples | agent workflow, ontology |
| Commands, CLI option reference, directory layout | [README.md](README.md) | commands, options and repo structure | architecture and invariants |
| Agent workflow, architecture, layering, invariants, V&V, definition of done | this file | how to change and verify the repo | commands, directory layout, pass examples |
| Code-verified semantic facts and constraints | [ontology/README.md](ontology/README.md) | modules, passes, guards, lanes, invariants | tutorials, full source |
| Specs and proof obligations | [docs/](docs/) | SDD contracts and threat models | quick start |

### Where to look

| Task | Read first |
| --- | --- |
| Understand CLI behavior or pass safety | [README.md](README.md) |
| Find a command or the directory layout | [README.md → 开发命令](README.md#开发命令), [README.md → 目录结构](README.md#目录结构) |
| Change/add a transform pass | Architecture, Layering rules, then query the ontology |
| Touch engine/runtime | [src/engine/README.md](src/engine/README.md), [docs/engine-verification.md](docs/engine-verification.md) |
| Change rebuild/restore/clean | [docs/bundle-rebuild.md](docs/bundle-rebuild.md), [docs/restore-spec.md](docs/restore-spec.md), [docs/clean-spec.md](docs/clean-spec.md) |
| Add/change an analysis layer | [docs/program-analysis.md](docs/program-analysis.md), [src/analysis/README.md](src/analysis/README.md) |
| Upgrade the analysis IR (MLIR-shaped) | [docs/analysis-ir.md](docs/analysis-ir.md) |
| Work on reconstruction fidelity, paired ground truth or proof-carrying rewrites | [docs/reconstruction-inverse-problem.md](docs/reconstruction-inverse-problem.md), `tests/reconstruction/` |
| Add/change a V&V lane | [docs/verification-validation.md](docs/verification-validation.md), `tests/vv/config.json` |
| Ask what depends on what | Query the ontology first (below) |

## Semantic knowledge base (ontology)

`ontology/` is the project's code-verified semantic model. Treat it as the first stop for architecture questions, not as generated documentation to ignore.

- `ontology/schema/cj-ontology.ttl` — OWL classes/properties for modules, layers, interfaces, transform passes, guards, analysis layers, effect categories, runtimes, V&V stages/lanes, invariants and status values.
- `ontology/facts/cj-facts.ttl` — individuals verified against source files; every fact carries `cj:sourceFile` (repo-relative) and at least one `rdfs:label` / `rdfs:comment`.
- `ontology/shapes/cj-shapes.ttl` — SHACL constraints for evidence binding, module/interface shape, structural-pass guards, stage ordering and layering rules.
- `ontology/shapes/cj-invariants.sparql` — ASK invariants that SHACL Core cannot express (effect-rank uniqueness, only `none` deletable, forbidden dependency edges, V&V chain, source binding, lane counts).

Before implementing or reviewing a change that touches architecture, transform passes, analysis layers, public interfaces, engine/runtime or V&V, query the ontology first:

1. Load the combined graph because `onto_load` replaces the active store: `cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl > "$TMPDIR/cj-ontology-all.ttl"`, then `onto_load` that file.
2. Use `onto_query` for module dependencies, pass → guard → effect, V&V lane counts, invariant evidence and public API arity.
3. Use `onto_shacl` with `ontology/shapes/cj-shapes.ttl`, and run the ASK queries in `ontology/shapes/cj-invariants.sparql`; both must pass (`conforms: true`, each ASK `true`).
4. Do not copy full source into the graph. Add only facts you verified, each bound to a repo-relative `cj:sourceFile`; do not infer or invent business rules.
5. After a code change that adds/removes a module, pass, guard, analysis layer, V&V lane, status, invariant or public export, update `ontology/facts/cj-facts.ttl` (and schema/shapes if the vocabulary changed) in the same change. Re-run `onto_validate`, `onto_lint`, `onto_shacl` and the ASK invariants.

## Commands

The command reference lives in [README.md → 开发命令](README.md#开发命令) (install, tests, V&V, engine verification, formatting/lint) and [README.md → 使用](README.md#使用) (CLI modes). Keep it there and update README whenever a `package.json` script changes; do not duplicate command lists in this file.

`pnpm vv` is the repository-level definition of done. It runs the detection stage (12 static checks: format/lint/output-lint/types/syntax/static/dead-code/duplicate/complexity/ code-smell/api-compat/documentation), the Vitest suite, 10 validate lanes, evaluation, confirmation and acceptance. Evidence is written under `.vv/reports/<run-id>/`; `accept` fails if an upstream stage is missing or evidence was tampered with.

A code change is not complete until `pnpm vv` passes and any ontology facts affected by the change are updated and re-validated (see below). Refresh V&V baselines only for intentional output changes.

### Layering rules

- All AST transforms live under `src/restore/transformer/<category>/`. Each category contains pass entries and helpers owned by those passes; do not add runtime, analysis, model or verification modules there. A pass that needs execution receives an engine-provided executor as an option — it never creates a VM.
- `src/engine/` owns all execution/runtime concerns: VM drivers, shims, closed runtime, snapshots, fingerprints, replay/equivalence and the restricted QuickJS decoder sandbox. It must not depend on Babel passes.
- `src/restore/{analysis,model}` are shared cross-pass layers. `rebuild.js` and `restore.js` orchestrate; they should not accumulate pass logic.
- Dependency direction is one-way: `cli/utils/restore → engine`; transformer passes use engine only through injected executors.

### Deobfuscation pipeline

`src/utils/deobfuscate.js#buildPlugins` fixes pass order. Expression/literal normalization, JSON stringify/parse projection, pure numeric builtin folding, Object.keys/values/entries endpoint projection, string split endpoint projection and inline array flat/concat projection come first to create constant keys; table/lookup and inlining follow; `Program.exit` passes (switch dispatcher, checksum `sum(states)` array dispatcher, sandbox decoder execution with JSFuck-style native-source character folding, declaration merge, single-binding/comma normalization, unused-catch-binding removal, directive protection) run last, and directive protection must stay last. A `splitSequences` pass runs just before directive protection and hoists the leading element of two-element comma expressions out of `return` / `if` / `throw` / `for` initializers / single-declarator initializers only when the target is in a statement list inside a function, the leading expression is lint-safe, and neither unreachable-code nor directive-prologue shape is involved. The sandbox decoder pass runs after dispatcher unrolling so arguments that only become literals after unrolling can still be decoded. `runPipeline` re-parses and regenerates each round until output is stable or `maxRounds` is reached.

The sync API cannot run the QuickJS sandbox because `quickjs-wasi` VM creation is async. `deobfuscateAsync()` uses a two-phase loop: a read-only pre-scan collects candidate decoder sources, `sandbox.prepare()` executes them asynchronously, then the synchronous Babel pass reads cached results. New candidates discovered in one round are picked up in the next, so the sandbox path allows more rounds. The pre-scan runs the same pass order and `Program.exit` position as the real transform (with a non-replacing collector executor), so cache keys match exactly. Self-contained decoder calls use `prepare()`; calls whose string table is rotated by a deterministic prelude use `prepareReplays()`, which runs each replay source twice in fresh VMs and requires `Object.is` agreement plus replay budgets. The same pass also folds JSFuck-style native-source character reads (for example `([].fill + [])[3]` → `"c"`); the candidate grammar is literal-only and any prototype write or deletion, or dynamic code (`eval` / `Function`) / `with`, disables the whole class. Candidate discovery may consult the analysis engine (`hybrid-analysis.js`) to prove variable arguments, constant aliases, constant-pool decoder functions and read-only table members; direct literals and direct function bindings never build a CFG. The same evidence drives `fold-hybrid-constants.js`, which folds proven-constant reads and known global decoder calls in the synchronous fast path (disable with `hybridFold: false`; `rebuildBundle()` does not enable it).

### Rebuild / restore invariants

- `rebuildBundle()` never executes input and rejects semantics-changing options (`decodeStrings`, `sandbox`). It iterates to a fixed point, then checks the static contract, convergence and idempotence. In `strict` mode (default) any failure returns the original input (`status: "reverted"`); `strict: false` returns the candidate as `unverified`.
- Structural deletions are limited to MECE effect `none` under explicit guards: pure expression statements inside functions, constant dead branches containing no `var`/function hoisting, unreferenced function-local bindings with pure initializers, and unreferenced catch bindings (zero references / writes, no same-name `var`/function declaration in the catch body). `read`, `call`, `env`, `write`, `async`, `control` and `meta` are never deleted or reordered. Direct `eval` or `with` disables all structural transforms.
- Effects are classified by `analysis/effect-model.js` with severity `none < read < bind < module < call < env < write < async < control < meta`; the reported category is the maximum severity.
- `analysis/` is a layered hybrid engine (CFG, effects, references, dataflow, abstract interpretation, symbolic execution, call graph, taint, dynamic evidence). When `abstract` and `symbolic` both run, `cross-validate.js` compares their branch proofs into `report.hybrid`; contradictory proofs are reported as `layer-disagreement` and force `complete=false`. `dynamic.js` cross-validates caller-injected runtime observations (branches, sinks, concrete inputs) against the static proofs and runs concolic execution via `symbolic-concolic.js`; it never executes input or creates a VM, and unobserved branches/sinks are never treated as refutations.
- Cross-pass hazards are real: declaration merging can move `var` into a dead branch, so the dead-branch guard must inspect the branch root itself, not only descendants. Destructuring declarations are refused because destructuring can trigger getters.
- `cleanBundle` / `--clean` is the one-stop fail-closed path: it forces `strict: true`, `verify: true` and `replays >= 2`, and applies a differential oxlint output gate (`-D correctness --deny-warnings`, only `no-unused-vars` residue allowed). Lint failure reverts to the input and writes no output; see `audit.clean.lint`.
- `restoreProgram()` is fail-closed. `verified` requires the rebuild contract plus stable, equal replay fingerprints. Truncated observations or `vm`/module configurations never count as equivalent; statuses are `equivalent | different | unstable | inconclusive`, with `inconclusive` treated as failure under `strict`. Source-text introspection (function `toString`, stack line/column) is explicitly not preserved.
- `restoreProgram({ reduce: true })` / `clean --reduce` runs `verified-reduction.js`: deterministic delete / stub candidates (including no-arg and parameterized IIFE unwrapping with `let` parameters, top-level `var` → block `let`, single-return IIFE call inlining, discarded trailing-return lowering, and multi-statement IIFE initializer/assignment hoisting), each compared against the **original input** in the quickjs closed runtime (`replays >= 2`); only `equivalent` is accepted. Budgets are counts, not wall-clock; verification limits scale with input size but never fall below the engine defaults. `rebuildBundle()` rejects `reduce` and remains non-executing. Evidence is written to `audit.reduction`; at least one accepted candidate adds the `verified-reduction` guarantee.

### Testing and V&V

- Tests mirror modules under `tests/`; `tests/engine/`, `tests/rebuild/` and `tests/restore/` add adversarial matrices, z3 formal proofs, fast-check property tests and semantic differential tests. The engine tests execute the real quickjs-wasi runtime — do not mock it.
- `tests/reconstruction/` is the inverse-problem benchmark, not library API: paired `(original, obfuscated, config)` corpora, normalized AST/token/CFG fidelity, independent V8 / QuickJS / reference oracles, and Z3-checked proof-carrying rewrites. It is wired into the six-stage evidence chain as `validate/reconstruction`; changing its corpus, thresholds or proof boundary requires a matching config and ontology update.
- `tests/vv/` is the repo-level V&V framework, not library API. Its config is strict: 13 checks, 12 test lanes, 10 validate lanes, a pinned minimum test count (1750) and fail-closed evidence binding (`configHash` + `corpusHash` + `contentHash`). `check/ontology` requires the `open-ontologies` binary (v2.1.0; CI installs it) and fails closed when it is missing. Baselines live in `tests/vv/baselines/`; refresh them only when an output change is intentional.
- Public API shape is baselined in `tests/vv/baselines/api.json`; changing exports from `src/index.js` requires an intentional baseline update.
- Formatting uses oxfmt defaults and linting uses oxlint with zero tolerated errors/warnings in V&V. Complexity and file-size thresholds are enforced by `tests/vv/checks/`.

## Further reading

Canonical ownership is defined in [Documentation ownership](#documentation-ownership); this list is only a routing table.

- [README.md](README.md) — user-facing capabilities, CLI options, pass safety boundaries.
- [ontology/README.md](ontology/README.md) — semantic model layout, validation and query workflow.
- `src/engine/README.md` — isolation model, shim architecture, detection gaps.
- `src/analysis/README.md` — MECE analysis layers, conventions and boundaries.
- `docs/bundle-rebuild.md` — effect taxonomy, guards, z3 laws, audit schema.
- `docs/restore-spec.md` — SDD spec and acceptance criteria for closed-runtime restore.
- `docs/clean-spec.md` — one-stop clean requirements, BDD scenarios and failure semantics.
- `docs/program-analysis.md` — analysis report contract and budgets.
- `docs/reconstruction-inverse-problem.md` — paired ground truth, proof-carrying rewrites, independent oracles, fidelity metrics and explicit proof boundaries.
- `docs/verification-validation.md` — six-stage V&V contract and evidence format.
- `docs/engine-verification.md` — engine proof obligations and threat model.

# Ultracite Code Standards

This project uses **Ultracite**, a zero-config preset that enforces strict code quality standards through automated formatting and linting.

## Quick Reference

Formatting, lint and Ultracite commands live in [README.md → 开发命令](README.md#开发命令). Oxlint + Oxfmt (the underlying engine) provides robust linting and formatting. Most issues are automatically fixable.

---

## Core Principles

Write code that is **accessible, performant, type-safe, and maintainable**. Focus on clarity and explicit intent over brevity.

### Type Safety & Explicitness

- Use explicit types for function parameters and return values when they enhance clarity
- Prefer `unknown` over `any` when the type is genuinely unknown
- Use const assertions (`as const`) for immutable values and literal types
- Leverage TypeScript's type narrowing instead of type assertions
- Use meaningful variable names instead of magic numbers - extract constants with descriptive names

### Modern JavaScript/TypeScript

- Write functions as arrow functions assigned to `const`, and define them above where they're used
- Prefer `for...of` loops over `.forEach()` and indexed `for` loops
- Use optional chaining (`?.`) and nullish coalescing (`??`) for safer property access
- Prefer template literals over string concatenation
- Use destructuring for object and array assignments
- Use `const` by default, `let` only when reassignment is needed, never `var`

### Async & Promises

- Always `await` promises in async functions - don't forget to use the return value
- Use `async/await` syntax instead of promise chains for better readability
- Handle errors appropriately in async code with try-catch blocks
- Don't use async functions as Promise executors

### React & JSX

- Use function components over class components
- Call hooks at the top level only, never conditionally
- When a hook dependency rule fires, first check whether the effect is needed, and whether adding the dependency changes when it runs
- Use the `key` prop for elements in iterables (prefer unique IDs over array indices)
- Nest children between opening and closing tags instead of passing as props
- Don't define components inside other components
- In JSX, work out a multi-way condition in a variable or helper above the `return`, not in a chain of ternaries

### Accessibility

- Use semantic HTML first; add ARIA only when no native element fits
- Provide meaningful alt text for images
- Use proper heading hierarchy
- Add labels for form inputs
- Make anything clickable a `<button>` or a link, so it works from the keyboard; don't add key handlers to a `<div>`
- Use semantic elements (`<button>`, `<nav>`, etc.) instead of divs with roles

### Error Handling & Debugging

- Remove `console.log`, `debugger`, and `alert` statements from production code
- Throw `Error` objects with descriptive messages, not strings or other values
- Use `try-catch` blocks meaningfully - don't catch errors just to rethrow them
- Prefer early returns over nested conditionals for error cases

### Code Organization

- Keep functions focused and under reasonable cognitive complexity limits
- Extract complex conditions into well-named boolean variables
- Use early returns to reduce nesting, and put braces around every `if` body, including a one-line guard
- Use a single ternary for a choice between two values. For three or more outcomes, use early returns or a lookup; never nest ternaries
- Group related code together and separate concerns
- Avoid import cycles; move shared code into a module both sides import
- Don't leave TODO or FIXME comments in new code. For an existing one, do the task, delete it if it's done, or leave it; never reword it to get past the linter

### Security

- Add `rel="noopener noreferrer"` when using `target="_blank"` on links
- Avoid `dangerouslySetInnerHTML` unless absolutely necessary
- Don't use `eval()` or assign directly to `document.cookie`
- Validate and sanitize user input

### Performance

- Avoid spread syntax in accumulators within loops
- Use top-level regex literals instead of creating them in loops, unless the regex has the `g` or `y` flag (a shared one keeps its position between calls)
- Avoid barrel files (index files that only re-export other modules) inside an app; a package's entry point is fine
- Use proper image components (e.g., Next.js `<Image>`) over `<img>` tags

### Framework-Specific Guidance

**Next.js:**

- Use Next.js `<Image>` component for images
- Use `next/head` or App Router metadata API for head elements
- Use Server Components for async data fetching instead of async Client Components

**React 19+:**

- Use ref as a prop instead of `React.forwardRef`

**Solid/Svelte/Vue/Qwik:**

- Use `class` and `for` attributes (not `className` or `htmlFor`)

---

## Testing

- Write assertions inside `it()` or `test()` blocks
- Avoid done callbacks in async tests - use async/await instead
- Don't use `.only` or `.skip` in committed code
- Keep test suites reasonably flat - avoid excessive `describe` nesting

## When Oxlint + Oxfmt Can't Help

Oxlint + Oxfmt will catch most mechanical issues automatically. Focus your attention on:

1. **Business logic correctness** - Oxlint + Oxfmt can't validate your algorithms
2. **Meaningful naming** - Use descriptive names for functions, variables, and types
3. **Architecture decisions** - Component structure, data flow, and API design
4. **Edge cases** - Handle boundary conditions and error states
5. **User experience** - Accessibility, performance, and usability considerations
6. **Documentation** - Add comments for complex logic, but prefer self-documenting code

---

Most formatting and common issues are automatically fixed by Oxlint + Oxfmt. Run the format and lint commands in [README.md → 开发命令](README.md#开发命令) before committing to ensure compliance.
