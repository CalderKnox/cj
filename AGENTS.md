# Working on cj

Use `pnpm`. The CLI runs from [src/cli.js](src/cli.js) and the public API starts at [src/index.js](src/index.js). Run `pnpm vv` before handing off changes. It requires the Open Ontologies CLI on PATH and writes acceptance evidence under `.vv/reports/`. Explain intentional changes to baselines or thresholds.

Before changing architecture, passes, analysis, APIs, engine or V&V, query the [ontology](ontology/README.md) for the affected dependencies, guards, effects and evidence. Update the corresponding [facts](ontology/facts/cj-facts.ttl) with source evidence in the same change.

Keep pass implementations and their helpers under `src/restore/transformer/`. Use the existing effect model and injected executors. Pair a new guard with an acceptance and a refusal test. Review runtime changes against the proof boundaries and exercise the real QuickJS runtime.

| Work | Open first |
| --- | --- |
| CLI usage and development commands | [README](README.md) |
| Engine isolation, replay and proof limits | [Engine verification](docs/engine-verification.md) |
| Rebuild, restore, clean | [Rebuild](docs/bundle-rebuild.md), [restore](docs/restore-spec.md), [clean](docs/clean-spec.md) |
| Analysis, CPG, IR and insights | [Analysis](docs/program-analysis.md), [CPG](docs/cpg.md), [IR](docs/analysis-ir.md), [insights](docs/insight-engine.md) |
| Paired benchmark and V&V | [Reconstruction](docs/reconstruction-inverse-problem.md), [V&V](docs/verification-validation.md) |
