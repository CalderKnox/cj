---
applyTo: "src/insights/**/*.js,src/restore/model/**/*.js"
---

# Analysis rules (`src/insights/**`, `src/restore/model/**`)

`src/insights/` is a read-only, layered hybrid engine: CFG, effects, references, dataflow, abstract interpretation, symbolic execution, call graph, taint and dynamic evidence. `src/restore/model/` holds shared cross-pass models.

- Analysis is **read-only**: it never executes input, creates a VM, or mutates the AST.
- Keep layers MECE. A new layer must have a distinct question, a documented report field, and a boundary that does not overlap an existing layer.
- Set `complete = false` whenever a budget, unsupported construct or contradictory proof prevents a sound answer. Never turn an unknown into a negative proof.
- When `abstract` and `symbolic` both run, disagreements are `layer-disagreement` and must force `complete = false`.
- `dynamic` evidence is caller-injected observations. Unobserved branches or sinks are never refutations; concolic execution must not execute the input.
- Use the shared `ProgramIR` / op stream and verifier rules. New production ops require `verifyOps` coverage, a stable diagnostic code, and ontology updates.
- Respect budgets: counts and configured limits, never unbounded wall-clock loops.
- Add tests for precision, conservatism and diagnostics; include a case that must refuse.
