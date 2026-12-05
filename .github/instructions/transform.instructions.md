---
applyTo: "src/restore/transformer/**/*.js,src/utils/deobfuscate.js"
---

# Transform rules (`src/restore/transformer/**`, `src/utils/deobfuscate.js`)

- Pass order is owned by `buildPlugins` in `src/utils/deobfuscate.js`. Do not reorder passes without a spec/ontology update. `Program.exit` passes run last, and directive protection must remain last.
- A pass receives an engine-provided executor as an option. It must never create a VM, run code, or import `src/engine/` internals directly.
- Every transform needs a guard that proves its precondition: scope and Binding identity, directive prologue shape, property descriptors, prototype writes, `eval` / `with` absence, escape analysis, or constant provenance.
- Structural deletion is limited to effect `none` and the explicit guards. Never delete or reorder `read`, `bind`, `module`, `call`, `env`, `write`, `async`, `control` or `meta`.
- Classify effects with `src/analysis/effect-model.js`; the reported category is the maximum severity. Do not invent a parallel taxonomy.
- Cross-pass hazards are real: declaration merging can move `var` into a dead branch, so guards must inspect the branch root, not only descendants. Destructuring declarations are refused because they can trigger getters.
- Add positive and negative tests for every new guard; the negative case must show the pass refuses and the original semantics survive.
- Update `ontology/facts/cj-facts.ttl` when adding/removing a pass, guard or effect rule.
