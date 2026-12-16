import generateModule from "@babel/generator";
import { parse } from "@babel/parser";
import {
  ANALYSIS_IDS,
  ANALYSIS_LAYERS,
  analyzeProgram,
  sortFindings,
  validateAnalysisLayers,
} from "@cj/analysis";
import { createProgramAnalysis } from "@cj/analysis/program-analysis.js";
import type { TaintSpec } from "@cj/analysis/taint-types.js";
import { describe, expect, it } from "vitest";

import { programOf } from "./fixtures.js";

const generate = generateModule;

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

const FIXTURE = `
  function handle(input) {
    var raw = document.cookie;
    if (input) {
      var value = raw;
      eval(value);
    }
    return raw;
  }
  function constantBranch() {
    var flag = true;
    if (flag) { return 1; }
    return 2;
  }
  function unreachableBranch(x) {
    if (x === 1) {
      if (x === 2) { return "both"; }
    }
    return "none";
  }
`;

describe(analyzeProgram, () => {
  it("returns a MECE-taxonomy report for every layer", () => {
    const report = analyzeProgram(FIXTURE);

    expect(report.engine).toBe("cj-analysis");
    expect(report.schemaVersion).toBe(1);
    expect(report.taxonomy).toHaveLength(ANALYSIS_LAYERS.length);
    expect(validateAnalysisLayers().ok).toBe(true);
    expect(report.functions.length).toBeGreaterThan(1);
    expect(report.callgraph).not.toBeNull();
    expect(report.dataflow).not.toBeNull();
    expect(report.abstract).not.toBeNull();
    expect(report.symbolic).not.toBeNull();
    expect(report.taint).not.toBeNull();
    expect(report.effects.counts).toBeTypeOf("object");
    expect(defined(report.summary.effects).total).toBe(
      report.effects.program.length
    );
    expect(report.summary.engine).toBe("cj-analysis");
    expect(report.summary.findings.total).toBe(report.findings.length);
  });

  it("reports a source-to-sink taint flow", () => {
    const report = analyzeProgram(FIXTURE);

    const flow = defined(
      defined(report.taint).findings.find(
        (finding) => finding.code === "tainted-flow"
      )
    );

    expect(flow).toBeTruthy();
    expect(defined(flow.sink).name).toBe("eval");
    expect(defined(flow.source).accessPath).toContain("document.cookie");
    expect(flow.layer).toBe("taint");
  });

  it("flags constant and infeasible branches as advisory evidence", () => {
    const report = analyzeProgram(FIXTURE);
    const codes = new Set(report.findings.map((finding) => finding.code));

    expect(codes.has("pruned-branch") || codes.has("infeasible-branch")).toBe(
      true
    );
  });

  it("marks direct eval as incomplete instead of claiming safety", () => {
    const report = analyzeProgram(`function f() { eval("x"); }`);

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("direct-eval");
  });

  it("preserves structured abstract limitation codes in the report", () => {
    const report = analyzeProgram(
      "function f() { let a = foo(); let b = obj.prop; return a + b; }"
    );

    expect(defined(report.abstract).complete).toBe(false);
    expect(defined(report.abstract).limitations).toContain("unresolved-calls");
    expect(report.limitations).toContain("unresolved-calls");
  });

  it("supports analysis subsets", () => {
    const report = analyzeProgram(FIXTURE, { analyses: ["dataflow"] });

    expect(report.dataflow).not.toBeNull();
    expect(report.abstract).toBeNull();
    expect(report.symbolic).toBeNull();
    expect(report.taint).toBeNull();
    expect(report.callgraph).toBeNull();
    expect(report.hybrid).toBeNull();
  });

  it("includes the required hybrid layers in the default report", () => {
    const report = analyzeProgram(FIXTURE);

    for (const layer of [
      "dataflow",
      "abstract",
      "symbolic",
      "callgraph",
      "taint",
    ] as const) {
      expect(report[layer], layer).not.toBeNull();
    }

    expect(ANALYSIS_IDS).toEqual(
      expect.arrayContaining(["dataflow", "taint", "symbolic"])
    );
  });

  it("cross-validates abstract and symbolic branch evidence", () => {
    const report = analyzeProgram(FIXTURE);

    expect(report.hybrid).not.toBeNull();
    expect(defined(report.hybrid).compared).toBeGreaterThan(0);
    expect(defined(report.hybrid).corroborated).toBeGreaterThan(0);
    expect(defined(report.hybrid).disagreements).toEqual([]);
    expect(defined(report.hybrid).complete).toBe(true);
    expect(report.summary.hybrid).toMatchObject({
      compared: defined(report.hybrid).compared,
      corroborated: defined(report.hybrid).corroborated,
      disagreements: 0,
      complete: true,
    });
  });

  it("only exposes hybrid evidence when both abstract and symbolic run", () => {
    for (const analyses of [
      ["abstract"],
      ["symbolic"],
      ["dataflow", "taint"],
    ]) {
      expect(analyzeProgram(FIXTURE, { analyses }).hybrid).toBeNull();
    }
  });

  it("builds a call graph when taint is requested without it", () => {
    const report = analyzeProgram(FIXTURE, { analyses: ["taint"] });

    expect(report.taint).not.toBeNull();
    expect(report.callgraph).toBeNull();
    expect(defined(report.taint).complete).toBe(false);
  });

  it("accepts parsed AST input and does not mutate it", () => {
    const ast = parse(FIXTURE, { sourceType: "script" });
    const before = generate(ast).code;
    const report = analyzeProgram(ast);

    expect(report.sourceType).toBe("script");
    expect(generate(ast).code).toBe(before);
  });

  it("sorts findings with locale-independent code-unit order", () => {
    const sorted = sortFindings([
      { cfgId: 0, code: "a", layer: "a", nodeId: 1 },
      { cfgId: 0, code: "B", layer: "a", nodeId: 1 },
    ]);

    expect(sorted.map((entry) => entry.code)).toEqual(["B", "a"]);
  });

  it("sorts summary finding counts deterministically", () => {
    const report = analyzeProgram(FIXTURE);
    const layers = Object.keys(report.summary.findings.byLayer);
    const codes = Object.keys(report.summary.findings.byCode);

    expect(layers).toEqual([...layers].sort());
    expect(codes).toEqual([...codes].sort());
  });

  it("is deterministic", () => {
    const first = JSON.stringify(analyzeProgram(FIXTURE));
    const second = JSON.stringify(analyzeProgram(FIXTURE));

    expect(first).toBe(second);
  });

  it("rejects unknown analyses and invalid budgets", () => {
    expect(() => analyzeProgram(FIXTURE, { analyses: ["nope"] })).toThrow(
      /unknown analysis/
    );
    expect(() => analyzeProgram(FIXTURE, { budgets: { maxPaths: 0 } })).toThrow(
      /maxPaths/
    );
    // SAFETY: intentionally invalid input to assert the runtime TypeError.
    expect(() => analyzeProgram(42 as never)).toThrow(TypeError);
  });

  it("exposes the selectable analysis ids without foundation layers", () => {
    expect(ANALYSIS_IDS).toEqual([
      "dataflow",
      "abstract",
      "symbolic",
      "callgraph",
      "taint",
      "dynamic",
    ]);
  });

  it("does not report a per-layer complete when the layer throws", () => {
    const report = analyzeProgram("const x = document.cookie; eval(x);", {
      analyses: ["taint"],
      // SAFETY: intentionally incomplete spec; the analysis must fail closed.
      taint: { spec: {} as TaintSpec },
    });

    expect(defined(report.taint).complete).toBe(false);
    expect(report.complete).toBe(false);
  });

  it("turns call-graph truncation into an explicit incomplete report", () => {
    const report = analyzeProgram("function f() { return 1; } f(); f();", {
      analyses: ["callgraph"],
      budgets: { maxCalls: 1 },
    });

    expect(defined(report.callgraph).calls).toHaveLength(1);
    expect(defined(report.callgraph).limitations).toContain("call-budget");
    expect(defined(report.callgraph).complete).toBe(false);
    expect(report.complete).toBe(false);
  });

  it("propagates call-graph truncation into taint completeness", () => {
    const report = analyzeProgram("var v = document.cookie; f(v); eval(v);", {
      analyses: ["taint"],
      budgets: { maxCalls: 1 },
    });

    expect(defined(report.taint).limitations).toContain("call-budget");
    expect(defined(report.taint).complete).toBe(false);
    expect(report.complete).toBe(false);
  });
});

describe(createProgramAnalysis, () => {
  it("keys the symbolic cache by effective options instead of only cfg id", () => {
    const analysis = createProgramAnalysis(
      programOf("function f(a) { if (a === 1) { return 1; } return 2; }")
    );
    const cfg = defined(
      analysis.program.functions.find((entry) => entry.name === "f")
    );
    const zero = defined(analysis.symbolicFor(cfg, { seed: { args: [0] } }));
    const one = defined(analysis.symbolicFor(cfg, { seed: { args: [1] } }));

    expect(zero).not.toBe(one);
    expect(zero.paths.map((path) => path.returnValue)).toEqual([
      { kind: "constant", value: 2 },
    ]);
    expect(one.paths.map((path) => path.returnValue)).toEqual([
      { kind: "constant", value: 1 },
    ]);
  });

  it("reuses cached symbolic results for equivalent options", () => {
    const analysis = createProgramAnalysis(
      programOf("function f(a) { if (a === 1) { return 1; } return 2; }")
    );
    const cfg = defined(
      analysis.program.functions.find((entry) => entry.name === "f")
    );
    const first = analysis.symbolicFor(cfg);
    const second = analysis.symbolicFor(cfg);

    expect(second).toBe(first);
    expect(analysis.symbolicFor(cfg, { seed: { args: [0] } })).toBe(
      analysis.symbolicFor(cfg, { seed: { args: [0] } })
    );
  });
});
