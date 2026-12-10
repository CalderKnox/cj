Review architecture, pass, analysis, API, engine and V&V changes against the [ontology](ontology/README.md). Update affected [facts](ontology/facts/cj-facts.ttl) with source evidence.

Use the [architecture and engineering guide](README.md#架构与工程实践) to identify the ownership boundary and verification workflow for each change.

Put new passes and their helpers under `packages/restore/src/transformer`. Exercise both acceptance and refusal for a new guard. Review runtime changes against the [proof boundaries](docs/engine-verification.md). Explain intentional baseline or threshold changes.

Sources under `packages/*/src` are strict TypeScript; do not add `.js` files, `any`, `@ts-ignore`, or `@ts-nocheck`. Tests and the V&V harness live in the private `@cj/verification` workspace package and are strict TypeScript too; `scripts/` and the standalone `agent-text` probe remain directly runnable Node.js tooling.
