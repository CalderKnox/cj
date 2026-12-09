Review architecture, pass, analysis, API, engine and V&V changes against the [ontology](ontology/README.md). Update affected [facts](ontology/facts/cj-facts.ttl) with source evidence.

Use the [architecture and engineering guide](README.md#架构与工程实践) to identify the ownership boundary and verification workflow for each change.

Put new passes and their helpers under `src/restore/transformer/`. Exercise both acceptance and refusal for a new guard. Review runtime changes against the [proof boundaries](docs/engine-verification.md). Explain intentional baseline or threshold changes.
