---
applyTo: "tests/**/*.js"
---

# Testing rules (`tests/**`)

- Mirror `src/` structure under `tests/`. Keep unit, module, interface, acceptance, analysis, differential, metamorphic, combinatorial, fuzz, property, boundary and compilation lanes intact.
- Execution tests must use the real `quickjs-wasi` runtime. Never mock the VM, closed runtime, snapshots or fingerprints.
- Tests must be deterministic: no network, no wall-clock assertions, fixed seeds and bounded timers. Property tests use `fast-check`; formal claims use `z3-solver` where the existing suites already do.
- Every new guard needs a positive case and a refusal case. A test that cannot fail is not evidence.
- Do not weaken V&V: `tests/vv/config.json` pins minimum tests (1750), 13 checks, 12 test lanes and 10 validate lanes, with fail-closed evidence binding.
- Refresh baselines (`tests/vv/baselines/`) only for intentional output changes, in a dedicated commit, with an explanation in the PR.
- `tests/reconstruction/` is a benchmark, not library API; changing its corpus, thresholds or proof boundary requires a config and ontology update.
- Public API shape is baselined in `tests/vv/baselines/api.json`; export changes require an intentional baseline update.
