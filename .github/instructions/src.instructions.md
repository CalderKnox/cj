---
applyTo: "src/**/*.js"
---

# Source rules (`src/**`)

- Pure ESM, Node runtime, no build step, no TypeScript. Import Node builtins with the `node:` prefix.
- Keep dependency direction one-way: `cli/utils/restore → engine`. Never introduce a cycle or import a transformer pass from `src/engine/`.
- Prefer small, explicit functions over broad `try/catch`. Errors must propagate or be converted into a documented fail-closed fallback.
- Never return a partially transformed program when a guard fails. Return the original input and set a status/reason.
- Determinism matters: do not use `Date.now()`, `Math.random()` or unstable iteration in transform paths unless the surrounding code already injects a seeded clock/RNG.
- Do not add runtime dependencies. Use existing analysis/engine helpers instead of ad-hoc parsing or execution.
- Public exports follow `src/index.js`; changing them requires a baseline update and ontology sync.
- Commands, CLI options and directory ownership are documented in `README.md`; do not restate them in JSDoc.

Before editing engine, transforms, analysis or rebuild/restore/clean, read `AGENTS.md` and query the ontology.
