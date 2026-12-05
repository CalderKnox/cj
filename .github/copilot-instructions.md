# GitHub Copilot instructions for `cj`

`cj` is a pure-ESM JavaScript (Node, Babel 8) deobfuscator and fail-closed bundle cleaner. There is **no build step and no TypeScript**: `src/cli.js` runs directly, and the library entry is `src/index.js`.

## Read before changing code

| Need | Source of truth |
| --- | --- |
| CLI, commands, directory layout, pass safety boundaries | `README.md` |
| Architecture, layering, invariants, V&V workflow | `AGENTS.md` |
| Verified modules / passes / guards / lanes / invariants | `ontology/` |
| V&V lane counts and thresholds | `tests/vv/config.json` |
| Attack model and security policy | `.github/SECURITY.md` |

Do not duplicate these facts in code comments or new docs; link to them.

## Definition of done

A change is complete only when `pnpm vv` passes **and** affected ontology facts and docs are updated in the same change. `pnpm vv` runs the check, test, validate, evaluate, confirm and accept stages; lane counts and thresholds come from `tests/vv/config.json`. Evidence lands in `.vv/reports/<run-id>/`. It requires `open-ontologies` v2.1.0 on `PATH`.

## Hard rules

- **Fail closed.** `clean`, `restore` and `rebuild` must return the original input when verification fails. Never treat `inconclusive` as equivalent, never swallow an error to keep output.
- **Delete only effect `none`.** Structural deletion is limited to the explicit MECE `none` guards; `read`, `bind`, `module`, `call`, `env`, `write`, `async`, `control`, `meta` are never deleted or reordered.
- **Respect layering.** `src/engine/` owns all execution/runtime concerns and must not import Babel passes. AST transforms live under `src/restore/transformer/<category>/` and use the engine only through injected executors. Dependency direction is one-way: `cli/utils/restore → engine`.
- **Never change pass order casually.** Pass order is fixed in `src/utils/deobfuscate.js#buildPlugins`; directive protection must stay last. The sandbox decoder runs after dispatcher unrolling.
- **Do not weaken gates.** Do not edit thresholds, skip lanes, mock `quickjs-wasi`, or refresh baselines unless the output change is intentional and explained.
- **Do not add dependencies** without an explicit request; the dependency surface is part of the supply-chain and V&V contract.
- **Public API is baselined.** Changing exports from `src/index.js` requires updating `tests/vv/baselines/api.json` intentionally.
- **Ontology is part of the change.** Adding/removing a module, pass, guard, analysis layer, V&V lane, status, invariant or public export requires updating `ontology/facts/cj-facts.ttl` and re-running validate/lint/SHACL/ASK.
- **Docs ownership:** commands and directory layout belong to `README.md`; architecture and invariants belong to `AGENTS.md`; semantic facts belong to `ontology/`. Do not create a competing source.

## Commands

```bash
pnpm install
pnpm test          # full Vitest suite
pnpm vv            # repository definition of done
pnpm check         # Ultracite check
pnpm fix           # Ultracite fix
actionlint         # after editing .github/workflows
```

Use `node src/cli.js <file>` for the default fail-closed clean path. Prefer existing scripts over ad-hoc commands.

## Style

Follow Ultracite: arrow functions assigned to `const`, `const` by default, never `var`, `for...of`, optional chaining / nullish coalescing, template literals, explicit error types. Match the surrounding file's comment language; user-facing docs in this repo are Chinese.

## Anti-patterns

- Wrapping a transform in a broad `try/catch` that returns a partially transformed AST.
- Assuming a binding, prototype or global is untouched without the corresponding guard.
- Treating unobserved branches, truncated observations or `vm`/module configurations as proof.
- Reimplementing an existing guard, effect classification or V&V check.
- Editing `.github/` workflows to bypass a failing stage instead of fixing the code.
