import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ANALYSIS = path.resolve(import.meta.dirname, "../../src/insights");
// 15,110 pre-Cut-0 + IR-0a (+<=120) + IR-0b (+<=180) + IR-1 (+<=140)
// + IR-3 (+<=120), approved 2026-12-05.
// CPG cut (2026-12-06): cdg.js + cpg.js + cpg-graph.js + dug.js +
// cpg-query.js + cpg-verify.js, approved as a new capability increment.
// Insight engine cut (2026-12-06): cfa.js + constraints.js + type-system.js +
// probe-plan.js + insight-taxonomy.js + insight.js; src/analysis renamed to
// src/insights. Approved as the requested capability increment.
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
const BASELINE = 28993;

function analysisFiles() {
  return fs.readdirSync(ANALYSIS).filter((file) => file.endsWith(".js"));
}

function lineCount(file) {
  const source = fs.readFileSync(path.join(ANALYSIS, file), "utf8");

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
      const source = fs.readFileSync(path.join(ANALYSIS, file), "utf8");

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
      const source = fs.readFileSync(path.join(ANALYSIS, file), "utf8");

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
    const ir = fs.readFileSync(path.join(ANALYSIS, "ir.js"), "utf8");
    const index = fs.readFileSync(path.join(ANALYSIS, "index.js"), "utf8");

    expect(ir.match(/createBindingTable\(\)/g) ?? []).toHaveLength(1);
    expect(index).toContain("buildProgramIR");
    expect(index).toContain("referencesById");
  });
});
