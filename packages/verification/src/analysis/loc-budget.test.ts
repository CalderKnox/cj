import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ANALYSIS = path.resolve(
  import.meta.dirname,
  "../../../../packages/analysis/src"
);
// 15,110 pre-Cut-0 + IR-0a (+<=120) + IR-0b (+<=180) + IR-1 (+<=140)
// + IR-3 (+<=120), approved 2026-12-05.
// CPG cut (2026-12-06): cdg.js + cpg.js + cpg-graph.js + dug.js +
// cpg-query.js + cpg-verify.js, approved as a new capability increment.
// Insight engine cut (2026-12-06): cfa.js + constraints.js + type-system.js +
// probe-plan.js + insight-taxonomy.js + insight.js; src/analysis renamed to
// packages/analysis/src. Approved as the requested capability increment.
// Restore integration cut (2026-12-06): restore-evidence.js +
// program-analysis.js.
// Static/dynamic coverage cut (2026-12-06): patterns.js + trace.js + fuzz.js.
// Runtime trace correctness cut (2026-12-06): probe chunks, taint ordering,
// source-call instrumentation, fuzz target args.
// Audit correctness cut (2026-12-07): class/static-block references, closure
// classification, unknown-observation tracking, trace binding identity.
// Insight completeness cut (2026-12-08): constraint collection-completeness
// threading through solving/capabilities/judgement, validated dynamic evidence
// reused by the type layer, O(V) dominators + O(1) dominance queries, and the
// public investigate entry contract. Intentional +300-line maintenance budget.
// CJIR v2 V2-1 cut (2026-12-09): ir-core.js + ir-ops.js + ir-lower.js +
// ir-lift.js; ir-verify.js keeps the v1 verifier until V2-4b and gains the v2
// verifier; ir.js adds the lazy buildModuleIR entry; references.js hardens the
// binding table against scope.crawl(). Measured +1,887 over the previous
// baseline (plan estimate +1,300 assumed deleting the v1 verifier in V2-1,
// which V2-4b needs). Approved as part of the CJIR v2 implementation goal.
// CJIR v2 V2-2 cut (2026-12-09): full core node coverage in the op table;
// measured +460 over V2-1 (plan estimate +1,050).
// CJIR v2 V2-3 cut (2026-12-09): ir-cfg.js + ir-dataflow.js; measured +836
// over V2-2 (plan estimate +700).
// CJIR v2 V2-4/V2-5 cut (2026-12-09): ir-print.js, ModuleIR attached to
// ProgramIR, call ops carry v2OpId; measured +177.
// TypeScript boundary migration (2026-12-10): explicit effect/access/call
// resolution and insight-capability contracts add 163 lines without behavior changes.
// Typed analysis boundary migration (2026-12-10): IR rendering, concolic inputs,
// symbolic path branches and cross-validation evidence shapes add 122 measured
// lines without changing analysis behavior.
// Program analysis facade migration (2026-12-10): explicit CFG/facade maps and
// program-IR result types add 52 measured lines without behavior changes.
// CJIR / fuzz TypeScript migration (2026-12-10): IR core objects, CPG MLIR
// rendering and fuzz campaign seeds/results add 109 measured lines without
// changing analysis behavior.
// CJIR lifting migration (2026-12-10): typed layout fields and lifted IR values
// add 54 measured lines while preserving non-Statement constructs such as
// CatchClause, Directive and SwitchCase.
// CPG graph primitive migration (2026-12-10): typed node / edge allocator,
// bucket maps and budget state add 45 measured lines without behavior changes.
// Taint analysis TypeScript migration (2026-12-10): the shared TaintInfo /
// finding / CFG / reference / call-graph contracts and strict flow / interprocedural
// signatures add 530 measured lines; the abstract-state migration adds 59 more.
// The symbolic shared-value / context contract adds a further 89 measured lines.
// The CPG verifier graph / diagnostic contract adds 29 measured lines.
// The dataflow definition / state / finding contract adds 71 measured lines.
// The analysis report serialization / summary contract adds 141 measured lines.
// The restore evidence projection contract adds 131 measured lines.
// The symbolic feasibility verdict / fact-store contract adds 101 measured lines.
// The call op / callgraph projection contract adds 166 measured lines.
// The callgraph function / call / edge / summary contract adds 73 measured lines.
// The op-level CFG node / edge / successor contract adds 39 measured lines.
// The IR dataflow state / value / transfer contract adds 121 measured lines.
// The post-dominator / control-dependence result contract adds 42 measured lines.
// The DUG nodes / ref candidates / dataflow buckets contract adds 23 measured lines.
// The abstract-value expression / numeric-range contract adds 85 measured lines.
// The abstract-refine augmented CFG / refinement / feasibility contract adds 100 measured lines.
// The abstract-interpretation state / finding / limitation contract adds 127 measured lines.
// The pattern scanning result / finding / site-index contract adds 10 measured lines.
// The runtime trace normalization / cross-validation contract adds 276 measured lines.
// The probe / seed / concolic prediction / fuzz-plan contract adds 174 measured lines.
// The CPG index / neighbor / reachability / slice / PDG query contract adds 106 measured lines.
// The structural CFG, CFG edge/node and JSON-safe CPG value contract adds 294 measured lines.
// The CPG assembler / stats / diagnostic result and call-op optional fields add 18 measured lines.
// The lattice / monotone solver and type-system result contracts add 133 measured lines.
// The dataflow-support migration plus shared dataflow definitions reduce 62 measured lines.
// The effect-model effect-set / purity-path contract adds 60 measured lines.
// The CJIR op-layout / role-map / coverage contract adds 59 measured lines.
// The CJIR lowering / slot-map / span contract and mutability correction add 123 measured lines.
// The v1 call verifier and v2 module verifier contracts add 102 measured lines.
// The symbolic evaluator / structural path / symbolic operator contract adds 168 measured lines.
// The bounded symbolic executor / path / constraint / concolic contract adds 300 measured lines.
// Shared symbolic path accessors add 6 measured lines while removing duplicated traversals.
// The dynamic observation / coverage / taint / concolic validation contract adds 217 measured lines.
// The CFA dominance / loop / SCC / call-reachability result contract adds 122 measured lines.
// The constraint collection / fact domain / contradiction / deduction contract adds 181 measured lines.
// Splitting the constraint public/fact types keeps the engine under the hard file-size limit; net +40 lines.
// The references boundary migration adds explicit reference / binding / tagged-template
// contracts, a shared Babel path adapter, and a separate closure-access helper. This adds
// 353 measured lines while preserving reference extraction behavior and keeping every
// module below the 1,300-line hard limit.
// The orchestration boundary migration adds public run options, resolved program context,
// per-layer summaries, fail-closed report stubs and completeness inputs. This adds 491
// further measured lines without changing layer selection, execution order or report shape.
// Final formatting and declaration-boundary pinning account for the remaining measured growth.
// The insight boundary migration adds typed evidence / judgement contracts and splits the
// judgement classifier from the read-only investigation orchestrator. This adds 373 measured
// lines while preserving insight codes, ordering, deduplication and fail-closed judgement.
// All remaining growth is explicit type-contract growth without analysis behavior changes.
// Lint compliance pass (2026-12-10): documented exported analysis contracts and replaced broad
// parameter types with named domain types across 19 modules; measured +61 lines, no behavior change.
// Soundness hardening batch (2026-12-17): finally completion-aware CFG routing, CJIR v2 op CFG
// completion/short-circuit edges and dataflow pruning, IR verifier region/key diagnostics, NaN /
// signed-zero / effect-ordering abstract interpretation fixes, and call-resolution escape/mutation
// guards; measured +826 lines (34,402 before batch, 35,970 after, including buildOpCFG helper
// extraction) with acceptance/refusal tests.
// Parallel hardening round 2 (2026-12-17): CFG/CJIR completion, class static evaluation ordering,
// dynamic-scope/escape call-resolution guards, symbolic NaN/-0 feasibility, taint destructuring /
// computed-key / dynamic-code coverage, abstract-pattern/class/iterator effects, constraint
// completeness and strict-bound deductions, references in static blocks/with, effect-model
// destructuring writes; measured +1,437 lines (35,970 before round, 37,407 after) with
// acceptance/refusal tests.
// V&V hard file-size split (2026-12-17): moved constraint helpers to constraint-helpers.ts and
// reference write-target guard to reference-patterns.ts to keep every analysis source file under
// the 1,300-line hard limit; measured +168 lines (37,407 before split, 37,575 after) from module
// headers, imports and JSDoc on exported helpers.
// Hardening round 3 (2026-12-17): static-block/with function+class reference definitions, callgraph
// function-constructor limitation, structural symbolic fingerprints + budget fallbacks +
// destructuring assignment order, taint branch-state join + destructured sink writes +
// interprocedural convergence flags, constraint collection/solver completeness + cross-category
// bound consistency, CPG/CDG/MLIR truncation and circular-payload verification, locale-independent
// report sorting; measured +410 lines (37,575 before round, 37,985 after) with acceptance/refusal
// tests and all files under 1,300 lines.
// Hardening round 4 (2026-12-17): dynamic/trace/dataflow budget & aliasing fixes, symbolic cache
// option keying, restore-evidence slicing completeness, CPG forward slice statement promotion,
// abstract coercion invalidation, op-dataflow missing-key joins + for-in/of invalidation, catch
// parameter default nested function registration, declaration/statement/reference guards; measured
// +321 lines (37,985 before round, 38,306 after) with acceptance/refusal tests.
// Hardening round 5 (2026-12-17): probe/fuzz completeness limitations, AST-based type
// parameter mapping, symbolic unknown-feasibility/malformed input, trace malformed fail-closed
// and deduped event budget, CPG/query/verifier canonical ordering + bounded JSON safety, full
// IR user-code boundary handling, class extends getter/Proxy invalidation, shared coercion
// may-run-user-code lattice helper, cross-validate/effect-model updates; measured +846 lines
// (38,306 before round, 39,152 after) with acceptance/refusal tests.
// Hardening round 6 (2026-12-17): V&V config/evidence/sandbox/accept integrity, engine runtime
// and shim/probe hardening, core shared/fs/scope fixes, restore facts/model/bundler/expression/
// inline/control-flow/class/async hardening, analysis call/reference/CFG/IR/dataflow/taint/effect/
// abstract/symbolic/constraints/CPG/insight/evidence fail-closed guards; measured +3,948 lines
// (39,152 before round, 43,100 after) plus +284 lines extracted helpers to satisfy the
// complexity hard gates, measured 43,384, with acceptance/refusal tests.
// Hardening round 7 (2026-12-17): taint/callgraph pattern normalization, edge/target
// validation and entry-state hardening, IR lift/print/digest validation, lattice neighbor
// validation, DUG binding flow identity, op-ast conservative object classification and
// effect-model category updates; measured +2,412 lines (43,384 before round, 45,796 after)
// with acceptance/refusal tests.
// Parallel hardening round 8 (2026-12-17): fail-closed input/completeness validation, risk
// escalation and helper extraction for the cognitive-complexity gate; measured net +28 lines
// (45,796 before round, 45,824 after) with acceptance/refusal tests.
// Parallel hardening round 9 (2026-12-17): fail-closed abstract CFG node handling, recursive
// symbolic constraint validation, own-property symbolic pattern reads and stricter
// cross-validation/dynamic/probe-plan/fuzz result guards; measured +182 lines (45,824 before
// round, 46,006 after) with acceptance/refusal tests.
// Branch synthesis (2026-12-17): opt-in probe evidence, shared dynamic
// location matching and typed output; measured +192 (46,006 to 46,198).
// Understanding (2026-12-17): definition lineage, shared origins and
// falsifiable branch hypotheses; measured +219 (46,198 to 46,417).
// WP05 constraint collection completeness (2026-12-18): solver stops global
// deductions when collectionTruncated and documents output-cap semantics;
// measured +11 lines (46,417 to 46,428).
// Improvement plan 1 P1-E (2026-12-19): unified complete/degraded/contradictory
// analysis state and provenance, conservative call/jump reason codes, reduction
// effect matrix wiring and opt-in parse-cache metrics; measured 47,436
// (46,428 to 47,436) with acceptance/refusal tests and no relaxed analysis gate.
// Improvement plan 1 gate split (2026-12-19): moved dynamic-scope, constraint
// collection and concolic orchestration helpers to dedicated helper modules to
// satisfy the 1,300-line file gate; measured +40 (47,436 to 47,476) with
// identical behavior and hashes.
// Improvement plan 1 adversarial review (2026-12-19): fail-closed trace binding
// (non-empty expected/matching hash, forged pre-normalized rejection), analysis
// library schemaVersion validation for dynamic/trace, unbound dynamic
// contradiction suppression and trace capability gating; measured +97
// (47,476 to 47,573) with accept/reject tests and no relaxed analysis gate.
// Parallel refinement batch (2026-12-20): provenance empty/conflicting hash
// binding, unbound dynamic evidence isolation, effect-model decorator calls,
// empty-finalizer CFG completion, IR coverage validation, normalized dynamic
// type evidence and CFA callee:null handling; measured +141 (47,573 to 47,714)
// with acceptance/refusal tests and no relaxed analysis gate.
// Soundness fix batch (2026-12-20): fail-closed run provenance aggregation,
// polarity-aware typeof branch constraints, conservative symbolic coercion
// lattice parity, and test-less for-loop CFG routing without re-running init
// or synthetic exits; measured +1 (47,714 to 47,715) with acceptance/refusal
// tests and no relaxed analysis gate.
// Analysis IR defect batch (2026-12-20): adjacency coercion boundary for
// computed keys and template interpolations, initializer/right-before-pattern
// lowering order, pattern target key collection, and abrupt for-in/of
// iterator-close boundary invalidation; measured +253 lines (47,715 before
// batch, 47,974 after, including +6 concurrent taint-flow changes) with
// acceptance/refusal tests and no relaxed analysis gate.
// Fourth refinement batch (2026-12-20): for-in/of target/right order, export
// declaration regions, destructuring default target order, member-target
// iterator invalidation, probe-plan destructured slots, symbolic per-iteration
// for-of bindings, dynamic completeness/malformed verdict validation, and
// taint logical-assignment/optional-chain/exported-class effects; measured
// +139 lines (47,974 to 48,113) with acceptance/refusal tests and no relaxed
// analysis gate. Cross-validation helper typing added 1 line (48,114).
// Fifth refinement batch (2026-12-20): IR compound/logical assignment result,
// member getter order, throw edges and logical short-circuit CFG/dataflow;
// abstract logical refinement purity, in/instanceof effects, mixed symbolic
// prune disagreement, parenthesized optional chain; taint destructuring
// defaults and static-block control-flow joins; measured +28 lines
// (48,114 to 48,142) with acceptance/refusal tests and no relaxed gate.
// Taint flow (2026-12-20): track source paths through destructuring, carry
// thrown taint into catch bindings and report named writes on unresolved
// receivers. Sharing static key resolution across reads, writes and patterns
// leaves a measured +37 lines (48,142 to 48,179), with no spare allowance.
// Taint AST extraction (2026-12-20): isolate Babel path handling and static
// key resolution in taint-ast.ts to keep taint-flow.ts below 1,300 lines.
// Imports, spacing and JSDoc for four exported helpers add 12 measured
// lines (48,179 to 48,191).
const BASELINE = 48191;

function analysisFiles() {
  return fs.readdirSync(ANALYSIS).filter((file) => /\.(?:js|ts)$/.test(file));
}

function sourcePath(file: string) {
  const exact = path.join(ANALYSIS, file);

  if (fs.existsSync(exact)) {
    return exact;
  }

  const stem = file.replace(/\.(?:js|ts)$/, "");

  for (const extension of [".ts", ".js"]) {
    const candidate = path.join(ANALYSIS, `${stem}${extension}`);

    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(`missing analysis source: ${file}`);
}

function lineCount(file: string) {
  const source = fs.readFileSync(sourcePath(file), "utf8");

  return source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

describe("analysis LOC budget", () => {
  it("keeps the analysis module within the approved budget", () => {
    const total = analysisFiles().reduce(
      (sum, file) => sum + lineCount(file),
      0
    );

    expect(total).toBeLessThanOrEqual(BASELINE);
  });

  it("removes the replaced split-authority bodies from their old owners", () => {
    const removed = {
      "effect-model.js": [
        "function isMetaCallee",
        "function isEnvCallee",
        "const ENV_CALLEES",
      ],
      "references.js": [
        "export function accessPathOf",
        "function rootBindingOf",
        "function staticPropertyName",
      ],
      "callgraph.js": [
        "function resolveCallee",
        "function resolveMethodCallee",
        "function hasMemberMutation",
        "function staticPropertyName",
        "function staticPropertyKey",
      ],
      "symbolic-evaluate.js": [
        "function staticCalleeName",
        "function accessNameOf",
        "function staticKeyName",
      ],
    };

    for (const [file, symbols] of Object.entries(removed)) {
      const source = fs.readFileSync(sourcePath(file), "utf8");

      for (const symbol of symbols) {
        expect(source, `${file} still defines ${symbol}`).not.toContain(symbol);
      }
    }
  });

  it("does not import execution or IO modules", () => {
    const forbidden = [
      "node:vm",
      "node:fs",
      "node:child_process",
      "node:worker_threads",
    ];

    for (const file of analysisFiles()) {
      const source = fs.readFileSync(sourcePath(file), "utf8");

      for (const name of forbidden) {
        expect(source, `${file} imports ${name}`).not.toContain(`"${name}"`);
      }

      expect(source, `${file} constructs code`).not.toMatch(
        /\bnew\s+Function\s*\(/
      );
      expect(source, `${file} uses require`).not.toMatch(/\brequire\s*\(/);
    }
  });

  it("uses one binding table in the analyzeProgram path", () => {
    const ir = fs.readFileSync(sourcePath("ir.js"), "utf8");
    const index = fs.readFileSync(sourcePath("index.js"), "utf8");

    expect(ir.match(/createBindingTable\(\)/g) ?? []).toHaveLength(1);
    expect(index).toContain("buildProgramIR");
    expect(index).toContain("referencesById");
  });
});
