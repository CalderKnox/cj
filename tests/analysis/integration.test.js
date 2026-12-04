import generateModule from "@babel/generator";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

import {
  ANALYSIS_IDS,
  ANALYSIS_LAYERS,
  analyzeProgram,
  validateAnalysisLayers,
} from "../../src/analysis/index.js";

const generate = generateModule.default ?? generateModule;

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
    expect(report.summary.effects.total).toBe(report.effects.program.length);
    expect(report.summary.engine).toBe("cj-analysis");
    expect(report.summary.findings.total).toBe(report.findings.length);
  });

  it("reports a source-to-sink taint flow", () => {
    const report = analyzeProgram(FIXTURE);

    const flow = report.taint.findings.find(
      (finding) => finding.code === "tainted-flow"
    );

    expect(flow).toBeTruthy();
    expect(flow.sink.name).toBe("eval");
    expect(flow.source.accessPath).toContain("document.cookie");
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

    expect(report.abstract.complete).toBe(false);
    expect(report.abstract.limitations).toContain("unresolved-calls");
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
    ]) {
      expect(report[layer], layer).not.toBeNull();
    }

    expect(ANALYSIS_IDS).toEqual(
      expect.arrayContaining(["dataflow", "taint", "symbolic"])
    );
  });

  it("cross-validates abstract and symbolic branch evidence", () => {
    const report = analyzeProgram(FIXTURE);

    expect(report.hybrid).not.toBeNull();
    expect(report.hybrid.compared).toBeGreaterThan(0);
    expect(report.hybrid.corroborated).toBeGreaterThan(0);
    expect(report.hybrid.disagreements).toEqual([]);
    expect(report.hybrid.complete).toBe(true);
    expect(report.summary.hybrid).toMatchObject({
      compared: report.hybrid.compared,
      corroborated: report.hybrid.corroborated,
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
    expect(report.taint.complete).toBe(false);
  });

  it("accepts parsed AST input and does not mutate it", () => {
    const ast = parse(FIXTURE, { sourceType: "script" });
    const before = generate(ast).code;
    const report = analyzeProgram(ast);

    expect(report.sourceType).toBe("script");
    expect(generate(ast).code).toBe(before);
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
    expect(() => analyzeProgram(42)).toThrow(TypeError);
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
      taint: { spec: {} },
    });

    expect(report.taint.complete).toBe(false);
    expect(report.complete).toBe(false);
  });

  it("turns call-graph truncation into an explicit incomplete report", () => {
    const report = analyzeProgram("function f() { return 1; } f(); f();", {
      analyses: ["callgraph"],
      budgets: { maxCalls: 1 },
    });

    expect(report.callgraph.calls).toHaveLength(1);
    expect(report.callgraph.limitations).toContain("call-budget");
    expect(report.callgraph.complete).toBe(false);
    expect(report.complete).toBe(false);
  });

  it("propagates call-graph truncation into taint completeness", () => {
    const report = analyzeProgram("var v = document.cookie; f(v); eval(v);", {
      analyses: ["taint"],
      budgets: { maxCalls: 1 },
    });

    expect(report.taint.limitations).toContain("call-budget");
    expect(report.taint.complete).toBe(false);
    expect(report.complete).toBe(false);
  });
});
