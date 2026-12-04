---
description: One deep, Pareto-bounded insight iteration to reframe/redefine/redesign cj's closed-runtime bundle cleaner
argument-hint: "[focus | reframe | redefine | redesign | frontier]"
---

# cj `/goal` — Deep Periodic Iteration (更深，而不是更大)

**North Star.** Push `cj` (`cleanBundle → restoreProgram → rebuildBundle` + closed QuickJS runtime + strict oxlint) to the **Pareto optimum** of reconstruction and canonicalization — the point where any further change degrades soundness, fidelity, or parsimony.

**Anti-Bloat Law.** Depth beats size. Never add a mode, CLI flag, pass category, analysis layer, or shadow checker unless you first prove the existing abstraction cannot express the invariant. Prefer collapsing split authority in `src/` over stacking local guards.

## Non-Negotiable Floor (any violation => revert)

1. **Zero side-effect-changing rewrites.** Every destructive or structural rewrite must bind to `src/restore/analysis/effect-model.js` (`none < read < bind < module < call < env < write < async < control < meta`). Runtime agreement **never** authorizes removing an effect outside `verifyEquivalence().observable` (opaque functions/accessors, non-enumerable state, prototype identity, post-horizon timers). Direct `eval` or `with` fails closed everywhere, including verified reduction.
2. **Closed QuickJS equivalence against the original input.** Fixed `seed`, virtual `clock`, deterministic `random`/`crypto`, `replays >= 2`, `runtime: "quickjs"` only. `inconclusive`, `unstable`, truncated observations, and `module` sources are never equivalence.
3. **Strictest oxlint on both `src/` and cleaned output.** Zero errors, zero warnings, zero suppressions/downgrades, and never mutate target output with `--fix`.
4. **Determinism, idempotence, ontology sync, and `pnpm vv`.** Same input => byte-identical output; second run is a no-op; `ontology/facts/cj-facts.ttl` stays code-verified (`validate`, `lint`, SHACL `cj-shapes.ttl`, all ASK queries in `cj-invariants.sparql`); full `pnpm vv` ACCEPTED is the definition of done.

## One Periodic Tick: 7-Stage Insight Loop (SDD + ATDD)

Execute **exactly one** high-leverage atomic cycle per tick:

### 1. Acquire & Audit (来源 · 溯源 · 质量 · 偏差)
- Read `git status`, `.claude/goal/ledger.md`, latest `.vv/reports/<run-id>/`, and relevant `audit` JSONs.
- Audit **provenance & bias** before choosing work:
  - *Observability bias*: where can `verifyEquivalence` falsely say `equivalent` because the effect is unobservable?
  - *Overfitting bias*: are we optimizing for known fixtures instead of unseen seeds/shapes?
  - *Model-reality gap*: where do static/Z3 assumptions (e.g. integer bound, purity) diverge from JS runtime semantics (`-0`, `NaN`, getters, TDZ, hoisting, completion values)?

### 2. Explore (Structure + Semantic Graph)
- Call `codegraph_explore` first for candidate symbols, call paths, and blast radius in `src/`.
- Build & load the combined ontology (`cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl >| "$TMPDIR/cj-ontology-all.ttl"` → `onto_load`) and query `pass → guard → effect → limitation`.
- Look specifically for **split authority** (duplicate purity/scope/reachability heuristics across `deobfuscate`, `rebuild`, `analysis`, and `verified-reduction`).

### 3. Analyze → Pick ONE Lever: `{reframe | redefine | redesign}`
Select the single deepest root lever (never a surface patch), and declare its type explicitly:
- **`reframe`**: redraw a trust or proof boundary (e.g. separate statically proved core from replay-only heuristics; turn an unsound silent acceptance into explicit refusal + limitation).
- **`redefine`**: tighten or unify a semantic representation, predicate, effect/observability contract, or canonical form.
- **`redesign`**: collapse redundant mechanisms in `src/` into one smaller, composable truth source (net depth ↑, surface/complexity ≤ 0).

Skip any hypothesis already refuted in `.claude/goal/ledger.md` unless a new counterexample or abstraction invalidates the prior refutation.

### 4. Model (挖掘 · 抽象/表示 · SDD + ATDD)
- Abstract the mined failure class into a minimal spec delta (`docs/*.md` requirement ID + `ontology/facts/cj-facts.ttl`) and a concrete formal/algebraic invariant.
- **ATDD first**: write a failing adversarial / acceptance / property test *before* editing `src/`, stating the exact counterexample `(input, options, wrong behavior, required fail-closed/canonical behavior)`.

### 5. Implement (Smallest Deep Cut)
- Reuse `src/restore/analysis/`, `src/restore/model/contract.js`, and `src/engine/equivalence.js`. Never fork a second effect model, scope analyzer, or equivalence oracle.
- Keep `src/engine/` free of Babel/restore dependencies; keep `rebuildBundle()` strictly non-executing.

### 6. Verify (Four Epistemic Gates + Formal + V&V)
Run all applicable gates — a pass on only unit tests is insufficient:
- **Holdout (留出集)**: test on unseen seeds (`node tests/reconstruction/cli.js --count 10 --seed <unseen> --cff`), fresh `fast-check` seeds, or unseen obfuscation shapes not used during design.
- **Cross-validation (交叉验证)**: compare independent oracles (QuickJS vs V8 vs CJ-Core reference in `tests/reconstruction/`; `abstract` vs `symbolic` via `cross-validate.js` with zero `layer-disagreement`; static effect proof vs closed replay).
- **Sensitivity (敏感性)**: perturb `seed`, virtual clock origin, `replays >= 2`, environment bindings, and verification budgets — equivalence and stability must hold across perturbations, not one lucky seed.
- **Adversarial & Counterfactual (对抗 / 反事实)**:
  - Attack with `eval`/`with`, getters/Proxies, prototype/non-enumerable mutations, `-0`/`NaN`/overflow, hoisting into dead branches, completion values, `"use strict"` directive promotion, and uncalled-but-reachable closures/timers.
  - **Counterfactual mutant check**: verify that weakening the new guard or injecting a 1-step side-effect mutation *actually breaks* the test/oracle (rules out vacuous green tests).
- **Formal & Full Chain**: Z3 proof check where formalizable (with explicit assumption bounds), strictest `oxlint`, ontology `validate`/`lint`/SHACL/6 ASK, determinism + idempotence, and full `pnpm vv`.

### 7. Infer, Explain & Decide (结论 · 不确定性 · 行动)
- **Explain causally**: state *what is now proved*, *what is only differentially corroborated*, and *what remains uncertain/unobservable* (reflected in `audit.limitations`).
- **5-Axis Pareto Gate** ("再改动反而是劣化"):
  1. *Soundness*: strictly stronger or equal; zero unobservable-effect leaks.
  2. *Closure & Equivalence*: QuickJS closed-runtime discipline intact.
  3. *Lint & V&V*: strictest oxlint + `pnpm vv` ACCEPTED, zero baseline/rule weakening.
  4. *Reconstruction & Canonical Fidelity*: `canonicalExactRate`, AST/CFG recovery, idempotence, determinism, no gratuitous over-reverting of valid cleanable code.
  5. *Parsimony*: no unnecessary surface expansion; complexity/duplication not worse.
- **Verdict** (pick strictly one):
  - **`ACCEPT`**: improves ≥ 1 axis with zero regression on all 5 => keep, update ontology, append ledger.
  - **`REVERT`**: regresses any axis or fails any gate => revert `src/`, keep the counterexample test (if it exposes a real defect) and log the refuted hypothesis in ledger.
  - **`FRONTIER`**: top candidate moves all hit a proven Pareto trade-off (further edits degrade ≥ 1 axis) => make no code edit, document the exact boundary & residual uncertainty in ledger.

## Periodic Cadence & Stop Rules

- **Ledger**: append one structured entry to `.claude/goal/ledger.md` (`date | lever | target | counterexample | 4-gate evidence | Pareto verdict | V&V run-id | residual uncertainty | next hypothesis`).
- **Saturation stop**: 2 consecutive `FRONTIER` ticks across distinct `src/` layers => emit a concise **Pareto Frontier Report** and stop active refactoring (switch any periodic `/loop` to infrequent health checks or stop).
- **Safety hygiene**: never commit, push, open/comment on PRs, rewrite git history, or delete untracked user files without explicit authorization.
