import { analyzeProgram } from "@cj/analysis";
import { describe, expect, it } from "vitest";

/** limitation 可能是稳定 code 字符串或带 `code` 的对象。 */
type Limitation = string | { readonly code?: string };

/** 读取 limitation 的稳定 code；字符串形式的 limitation 原样返回。 */
function limitationCode(limitation: Limitation) {
  return typeof limitation === "string" ? limitation : limitation.code;
}

describe("call consumers share one authority", () => {
  it("keeps the abstract and callgraph views of o.m() distinct", () => {
    const report = analyzeProgram("const o = { m() {} }; o.m();", {
      analyses: ["callgraph", "abstract"],
    });

    if (!report.abstract || !report.callgraph) {
      throw new Error("expected abstract and callgraph analyses");
    }

    const programAbstract = report.abstract.functions.find(
      (entry) => entry.kind === "program"
    );

    if (!programAbstract) {
      throw new Error("expected a program abstract result");
    }

    expect(report.callgraph.calls[0]).toMatchObject({
      name: "m",
      resolution: "method",
    });
    expect(report.callgraph.unresolvedCalls).toEqual([]);
    expect(programAbstract.complete).toBe(false);
    expect(programAbstract.limitations.map(limitationCode)).toContain(
      "unresolved-calls"
    );
  });

  it("shares the call record between references and callgraph", () => {
    const report = analyzeProgram("const o = { m() {} }; o.m(x);", {
      analyses: ["callgraph"],
    });

    if (!report.callgraph) {
      throw new Error("expected a callgraph analysis");
    }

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

    if (!report.taint) {
      throw new Error("expected a taint analysis");
    }

    const finding = report.taint.findings[0];

    if (!finding) {
      throw new Error("expected a taint finding");
    }

    if (!finding.source || !finding.sink) {
      throw new Error("expected source and sink on the taint finding");
    }

    expect(finding.source.accessPath).toBe("global:document.cookie");
    expect(finding.sink.name).toBe("document.write");
  });
});
