---
applyTo: "src/engine/**/*.js"
---

# Engine rules (`src/engine/**`)

`src/engine/` owns every execution/runtime concern: VM drivers, shims, closed runtime, snapshots, fingerprints, replay/equivalence and the restricted QuickJS decoder sandbox.

- The engine must **not import Babel passes** or depend on transform-layer modules.
- Never access the host filesystem, network, environment, timers or process APIs from the closed runtime or sandbox. Shims must model the browser/JS surface explicitly.
- Make execution deterministic: fixed seed and clock, bounded timers, stable ordering, content-addressed fingerprints.
- Truncated observations, timeouts, module/`vm` configurations and missing fingerprints are **not** equivalence. Fail closed.
- The sandbox is a restricted decode environment, not a malware analysis sandbox; never widen its grammar or host surface without a spec update.
- Tests must execute the real `quickjs-wasi` runtime. Do not mock the VM, snapshots or fingerprints.
- Changes to snapshots, fingerprint format or equivalence rules require a matching update to `docs/engine-verification.md` and the ontology facts.
