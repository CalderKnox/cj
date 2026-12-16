import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { normalizeTrace, crossValidateTrace } from "@cj/analysis/trace.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

describe(normalizeTrace, () => {
  it("binds the trace to its source and dedupes events", () => {
    const trace = normalizeTrace(
      {
        sourceHash: "abc",
        complete: true,
        calls: [
          { name: "g", line: 2 },
          { name: "g", line: 2 },
        ],
        values: [{ name: "x", type: "number", line: 3 }],
      },
      { sourceHash: "abc" }
    );

    expect(trace.bound).toBe(true);
    expect(trace.calls).toHaveLength(1);
    expect(trace.values).toHaveLength(1);
    expect(trace.complete).toBe(true);
  });

  it("fails closed when the source hash does not match", () => {
    const trace = normalizeTrace(
      { sourceHash: "other", complete: true },
      { sourceHash: "abc" }
    );

    expect(trace.bound).toBe(false);
    expect(trace.complete).toBe(false);
    expect(trace.limitations).toContain("trace-unbound");
  });

  it("applies one shared event budget across calls, values and taint", () => {
    const trace = normalizeTrace(
      {
        complete: true,
        calls: [
          { name: "a", line: 1 },
          { name: "b", line: 2 },
        ],
        values: [{ name: "x", type: "number", line: 3 }],
        taint: [{ sink: { name: "eval", line: 4 } }],
      },
      { maxEvents: 2 }
    );

    expect(trace.calls).toHaveLength(2);
    expect(trace.values).toHaveLength(0);
    expect(trace.taint).toHaveLength(0);
    expect(trace.stats).toEqual({
      calls: 2,
      values: 0,
      taint: 0,
      truncated: true,
    });
    expect(trace.truncated).toBe(true);
    expect(trace.complete).toBe(false);
    expect(trace.limitations).toContain("trace-budget");
  });

  it("does not truncate when the shared budget is exactly exhausted", () => {
    const trace = normalizeTrace(
      {
        complete: true,
        calls: [{ name: "a", line: 1 }],
        values: [{ name: "x", type: "number", line: 2 }],
        taint: [{ sink: { name: "eval", line: 3 } }],
      },
      { maxEvents: 3 }
    );

    expect(trace.calls).toHaveLength(1);
    expect(trace.values).toHaveLength(1);
    expect(trace.taint).toHaveLength(1);
    expect(trace.truncated).toBe(false);
    expect(trace.complete).toBe(true);
  });
});

describe(crossValidateTrace, () => {
  it("matches runtime calls to static call sites", () => {
    const fixture = buildFixture(`
      function g() { return 1; }
      function f() { return g(); }
      f();
    `);
    const callgraph = buildCallGraph(fixture);
    const call = callgraph.calls.find((entry) => entry.name === "g");

    if (!call) {
      throw new Error("fixture has no call to g");
    }

    const trace = normalizeTrace({
      complete: true,
      calls: [{ name: "g", nodeId: call.nodeId, line: call.loc?.start?.line }],
    });
    const report = crossValidateTrace({ trace, callgraph });

    expect(report.calls.matched).toBe(1);
    expect(report.calls.unmatched).toBe(0);
    expect(report.complete).toBe(true);
  });

  it("flags unmatched calls and type contradictions", () => {
    const trace = normalizeTrace({
      complete: true,
      calls: [{ name: "notStatic", line: 9 }],
      values: [{ name: "x", type: "string", line: 3 }],
    });
    const report = crossValidateTrace({
      trace,
      callgraph: { calls: [] },
      types: {
        functions: [
          { bindings: [{ key: "b1", name: "x", types: ["number"] }] },
        ],
      },
    });

    expect(report.calls.unmatched).toBe(1);
    expect(report.values.contradicted).toBe(1);
    expect(report.complete).toBe(false);
    expect(
      report.findings.some((entry) => entry.code === "trace/call-unmatched")
    ).toBe(true);
    expect(
      report.findings.some(
        (entry) => entry.code === "trace/value-contradiction"
      )
    ).toBe(true);
  });

  it("corroborates runtime taint against static findings", () => {
    const trace = normalizeTrace({
      complete: true,
      taint: [{ sink: { name: "eval", line: 4 } }],
    });
    const report = crossValidateTrace({
      trace,
      taintFindings: [{ sink: { name: "eval", loc: { start: { line: 4 } } } }],
    });

    expect(report.taint.corroborated).toBe(1);
    expect(report.complete).toBe(true);
  });

  it("fails closed when a pre-normalized trace is not source-bound", () => {
    const bound = normalizeTrace(
      { sourceHash: "abc", complete: true },
      { sourceHash: "abc" }
    );
    const report = crossValidateTrace({
      trace: {
        ...bound,
        bound: false,
        complete: true,
        limitations: [],
      },
    });

    expect(report.bound).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("trace-unbound");
  });

  it("counts unobserved static sinks by finding, not by event", () => {
    const trace = normalizeTrace({
      complete: true,
      taint: [
        { sink: { name: "eval", line: 4 } },
        { sink: { name: "eval", line: 5 } },
      ],
    });
    const first = { sink: { name: "eval", loc: { start: { line: 4 } } } };
    const second = {
      sink: { name: "innerHTML", loc: { start: { line: 9 } } },
    };
    const report = crossValidateTrace({
      trace,
      taintFindings: [first, second],
    });

    expect(report.taint.corroborated).toBe(2);
    expect(report.taint.unobservedStatic).toBe(1);
  });
});
