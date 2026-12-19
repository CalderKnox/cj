# Whole-repository improvement plan

## Context

The repository is a fail-closed JavaScript deobfuscation, analysis, reconstruction, and verification system. The requested outcome is a high-confidence, whole-repository improvement portfolio that can be executed by multiple engineers in parallel without crossing package ownership boundaries or weakening the evidence model. The plan must be grounded in the actual source, tests, ontology facts, documentation, build graph, and V&V pipeline—not only in the README's intended architecture.

The worktree already contains substantial in-progress changes across restore, verification, ontology, and documentation, plus several newly created planning documents. This planning pass will treat those changes as repository context, preserve them, and avoid modifying implementation files. The actionable plan will prioritize improvements by dependency and proof obligation, identify safe parallel workstreams, and require adversarial validation before any implementation is accepted.

Repository rules make three conditions non-negotiable for architecture, analysis, API, engine, transformation, or V&V work: changes must remain within the correct ownership boundary, affected ontology facts must carry source evidence, and every new guard or behavior claim must have both acceptance and refusal evidence. Runtime claims must remain within the documented closed-runtime proof boundaries, and all fail-closed behavior must be preserved.

## Planning objectives

- Reconstruct the real end-to-end flows and package dependency graph.
- Distinguish verified invariants from documentation claims, approximations, and unknowns.
- Locate high-leverage correctness, soundness, determinism, performance, observability, API, and developer-experience improvements.
- Partition the work into bounded tracks with explicit file ownership, prerequisites, merge contracts, and independent verification.
- Subject every proposed track and the final sequencing to repeated adversarial refutation and completeness checks before approval.
