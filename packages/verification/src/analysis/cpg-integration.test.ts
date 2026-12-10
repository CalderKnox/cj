import { analyzeProgram } from "@cj/analysis";
import { describe, expect, it } from "vitest";

const CODE = `
  function f(a) {
    let b = a + 1;
    if (b) { g(b); }
    return b;
  }
  function g(x) { return x; }
`;

/** 取显式请求的 CPG；这些用例都传入 `cpg: true`。 */
function requireCpg(report: ReturnType<typeof analyzeProgram>) {
  if (!report.cpg) {
    throw new Error("expected a CPG in the report");
  }

  return report.cpg;
}

/** 取报告摘要中的 CPG 统计；请求 CPG 时必定存在。 */
function requireSummaryCpg(report: ReturnType<typeof analyzeProgram>) {
  if (!report.summary.cpg) {
    throw new Error("expected CPG summary statistics");
  }

  return report.summary.cpg;
}

describe("analyzeProgram CPG integration", () => {
  it("does not add a cpg key to the default report", () => {
    const report = analyzeProgram(CODE);

    expect(Object.hasOwn(report, "cpg")).toBe(false);
    expect(Object.hasOwn(report.summary, "cpg")).toBe(false);
    expect(report.analyses).not.toContain("cpg");
  });

  it("adds the graph only when requested", () => {
    const report = analyzeProgram(CODE, { cpg: true });
    const cpg = requireCpg(report);
    const summaryCpg = requireSummaryCpg(report);

    expect(report.cpg).not.toBeNull();
    expect(cpg.engine).toBe("cj-cpg");
    expect(cpg.schemaVersion).toBe(1);
    expect(cpg.nodes.length).toBeGreaterThan(0);
    expect(cpg.edges.length).toBeGreaterThan(0);
    expect(summaryCpg.nodes).toBe(cpg.nodes.length);
    expect(summaryCpg.edges).toBe(cpg.edges.length);
    expect(cpg.limitations.every((entry) => typeof entry === "string")).toBe(
      true
    );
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
    const cpg = requireCpg(report);

    expect(report.callgraph).not.toBeNull();
    expect(cpg.stats.calls).toBeGreaterThan(0);
    expect(cpg.edges.some((edge) => edge.kind === "CALL")).toBe(true);
  });

  it("forces the dataflow input when only callgraph is selected", () => {
    const report = analyzeProgram(CODE, {
      analyses: ["callgraph"],
      cpg: true,
    });
    const cpg = requireCpg(report);

    expect(report.dataflow).not.toBeNull();
    expect(cpg.stats.definitions).toBeGreaterThan(0);
    expect(cpg.stats.uses).toBeGreaterThan(0);
  });

  it("ties top-level completeness to the graph when requested", () => {
    const report = analyzeProgram(CODE, { cpg: true });
    const cpg = requireCpg(report);

    expect(cpg.complete).toBe(false);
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
