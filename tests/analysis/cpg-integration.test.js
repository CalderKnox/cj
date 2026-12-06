import { describe, expect, it } from "vitest";

import { analyzeProgram } from "../../src/insights/index.js";

const CODE = `
  function f(a) {
    let b = a + 1;
    if (b) { g(b); }
    return b;
  }
  function g(x) { return x; }
`;

describe("analyzeProgram CPG integration", () => {
  it("does not add a cpg key to the default report", () => {
    const report = analyzeProgram(CODE);

    expect(Object.hasOwn(report, "cpg")).toBe(false);
    expect(Object.hasOwn(report.summary, "cpg")).toBe(false);
    expect(report.analyses).not.toContain("cpg");
  });

  it("adds the graph only when requested", () => {
    const report = analyzeProgram(CODE, { cpg: true });

    expect(report.cpg).not.toBeNull();
    expect(report.cpg.engine).toBe("cj-cpg");
    expect(report.cpg.schemaVersion).toBe(1);
    expect(report.cpg.nodes.length).toBeGreaterThan(0);
    expect(report.cpg.edges.length).toBeGreaterThan(0);
    expect(report.summary.cpg.nodes).toBe(report.cpg.nodes.length);
    expect(report.summary.cpg.edges).toBe(report.cpg.edges.length);
    expect(
      report.cpg.limitations.every((entry) => typeof entry === "string")
    ).toBe(true);
  });

  it("treats cpg:false as absent", () => {
    const plain = analyzeProgram(CODE);
    const disabled = analyzeProgram(CODE, { cpg: false });

    expect(JSON.stringify(disabled)).toBe(JSON.stringify(plain));
  });

  it("keeps IR call ops when only dataflow is selected", () => {
    const report = analyzeProgram(CODE, {
      analyses: ["dataflow"],
      cpg: true,
    });

    expect(report.callgraph).not.toBeNull();
    expect(report.cpg.stats.calls).toBeGreaterThan(0);
    expect(report.cpg.edges.some((edge) => edge.kind === "CALL")).toBe(true);
  });

  it("forces the dataflow input when only callgraph is selected", () => {
    const report = analyzeProgram(CODE, {
      analyses: ["callgraph"],
      cpg: true,
    });

    expect(report.dataflow).not.toBeNull();
    expect(report.cpg.stats.definitions).toBeGreaterThan(0);
    expect(report.cpg.stats.uses).toBeGreaterThan(0);
  });

  it("ties top-level completeness to the graph when requested", () => {
    const report = analyzeProgram(CODE, { cpg: true });

    expect(report.cpg.complete).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("cpg-closure-cross-function");
  });

  it("is deterministic and JSON-safe", () => {
    const first = analyzeProgram(CODE, { cpg: true });
    const second = analyzeProgram(CODE, { cpg: true });

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(() => JSON.parse(JSON.stringify(first))).not.toThrow();
  });
});
