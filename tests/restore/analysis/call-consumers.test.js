import { describe, expect, it } from "vitest";

import { analyzeProgram } from "../../../src/restore/analysis/index.js";

describe("call consumers share one authority", () => {
  it("keeps the abstract and callgraph views of o.m() distinct", () => {
    const report = analyzeProgram("const o = { m() {} }; o.m();", {
      analyses: ["callgraph", "abstract"],
    });
    const programAbstract = report.abstract.functions.find(
      (entry) => entry.kind === "program"
    );

    expect(report.callgraph.calls[0]).toMatchObject({
      name: "m",
      resolution: "method",
    });
    expect(report.callgraph.unresolvedCalls).toEqual([]);
    expect(programAbstract.complete).toBe(false);
    expect(
      programAbstract.limitations.map((limitation) => limitation.code)
    ).toContain("unresolved-calls");
  });

  it("shares the call record between references and callgraph", () => {
    const report = analyzeProgram("const o = { m() {} }; o.m(x);", {
      analyses: ["callgraph"],
    });

    expect(report.callgraph.calls[0]).toMatchObject({
      name: "m",
      accessPath: "o#b0.m",
    });
  });

  it("uses the same callee identity for taint", () => {
    const report = analyzeProgram(
      "const value = document.cookie; document.write(value);",
      { analyses: ["taint"] }
    );

    expect(report.taint.findings[0].source.accessPath).toBe(
      "global:document.cookie"
    );
    expect(report.taint.findings[0].sink.name).toBe("document.write");
  });
});
