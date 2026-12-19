# Testing, corpus, and benchmark investigation plan

## Scope

- Inventory test organization, fixtures, generated and real corpora, reconstruction benchmarks, property tests, oracles, metrics, and CI scripts.
- Map covered and absent behavior classes, with emphasis on adversarial JavaScript semantics.
- Stress conclusions through adversarial review of oracle soundness, corpus representativeness, mutation/metamorphic opportunities, and benchmark reproducibility.
- Produce a parallelizable improvement plan with dependencies, verification, and measurable gates.

## Investigation passes

1. Repository instructions, package scripts, Vitest configuration, CI and benchmark entry points.
2. Test taxonomy and fixture/corpus generation, including real bundles and provenance.
3. Oracle/equivalence design, property/fuzz/metamorphic tests, and negative/refusal cases.
4. Coverage, mutation, reproducibility, metrics, baselines, and CI enforcement.
5. Adversarial challenge of apparent evidence and synthesis of independent workstreams.

## Deliverable shape

- Architecture and critical flows.
- Evidence-backed strengths and gaps with absolute paths and line references.
- Risks and unknowns, including unverified assumptions.
- Parallel improvement opportunities with dependencies, impact, verification, and safe sequencing.
