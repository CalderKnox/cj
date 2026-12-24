import { analyzeProgram, buildCallGraph, sourceHash } from "@cj/analysis";
import { analyzeControlFlow } from "@cj/analysis/cfa.js";
import { addEdge, addNode, createGraphState } from "@cj/analysis/cpg-graph.js";
import type { CpgValue } from "@cj/analysis/cpg-graph.js";
import { renderCPG } from "@cj/analysis/cpg-mlir.js";
import { cpgBackwardSlice, cpgCalleesOf } from "@cj/analysis/cpg-query.js";
import { verifyCPG } from "@cj/analysis/cpg-verify.js";
import { crossValidateBranches } from "@cj/analysis/cross-validate.js";
import {
  crossValidateDynamic,
  normalizeDynamicObservations,
} from "@cj/analysis/dynamic.js";
import { createFuzzCampaign } from "@cj/analysis/fuzz.js";
import { mergeInsights } from "@cj/analysis/insight-judgement.js";
import { summarizeCapabilities } from "@cj/analysis/insight-taxonomy.js";
import { investigate } from "@cj/analysis/insight.js";
import { scanPatterns } from "@cj/analysis/patterns.js";
import { createProbePlan } from "@cj/analysis/probe-plan.js";
import { createAnalysisSummary, toSerializable } from "@cj/analysis/report.js";
import { createRestoreEvidence } from "@cj/analysis/restore-evidence.js";
import { crossValidateTrace, normalizeTrace } from "@cj/analysis/trace.js";
import { inferTypes } from "@cj/analysis/type-system.js";
import { describe, expect, it } from "vitest";

import { requireValue, programOf } from "./fixtures.js";
import { buildFixture } from "./helpers.js";

describe("wave 6 analysis hardening", () => {
  it("serializes CPG nodes without collapsing them as Babel AST", () => {
    const cpgNode = {
      id: "n0",
      type: "Function",
      cfgId: 1,
      loc: {
        start: { line: 1, column: 0 },
        end: { line: 1, column: 1 },
        filename: null,
        identifierName: null,
      },
    };
    const serialized = toSerializable(cpgNode);

    expect(serialized).toMatchObject({ id: "n0", cfgId: 1 });

    expect(
      toSerializable({
        type: "Identifier",
        name: "x",
        loc: { start: { line: 2, column: 1 } },
      })
    ).toEqual({ type: "Identifier", line: 2 });
  });

  it("serializes and aggregates prototype-like keys safely", () => {
    const payload: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"safe":1}'
    );
    const serialized = toSerializable(payload);

    if (!serialized || typeof serialized !== "object") {
      throw new Error("expected serialized object");
    }

    expect(Object.hasOwn(serialized, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(serialized)).toBe(Object.prototype);
    expect(Reflect.get(serialized, "polluted")).toBeUndefined();

    const report = analyzeProgram("function f() { return 1; }");
    const summary = createAnalysisSummary({
      ...report,
      findings: [
        { cfgId: 0, nodeId: 1, layer: "__proto__", code: "constructor" },
      ],
    });

    expect(Object.hasOwn(summary.findings.byLayer, "__proto__")).toBe(true);
    expect(Object.hasOwn(summary.findings.byCode, "constructor")).toBe(true);
    expect(Object.getPrototypeOf(summary.findings.byLayer)).toBe(
      Object.prototype
    );
  });

  it("renders prototype-like CPG node types as unknown MLIR ops", () => {
    const text = renderCPG({
      complete: true,
      nodes: [
        { id: "n0", type: "constructor" },
        { id: "n1", type: "__proto__" },
        { id: "n2", type: "toString" },
      ],
      edges: [],
    });

    expect(text).toContain("cpg.unknown");
    expect(text).not.toContain("native code");
    expect(text).not.toContain("[object Object]");
  });

  it("fails closed on malformed CPG verifier inputs", () => {
    expect(verifyCPG(null).complete).toBe(false);

    const malformed = verifyCPG(JSON.parse('{"nodes":"bad","edges":{}}'));

    expect(malformed.complete).toBe(false);
    expect(malformed.diagnostics.length).toBeGreaterThan(0);

    const entries = verifyCPG(JSON.parse('{"nodes":[null],"edges":[null]}'));

    expect(entries.complete).toBe(false);

    const nonFinite = verifyCPG({
      nodes: [{ id: "n0", type: "Binding", value: Number.NaN }],
      edges: [],
    });

    expect(
      nonFinite.diagnostics.some((entry) => entry.code === "cpg/serializable")
    ).toBe(true);
  });

  it("does not treat differently bound edges as duplicates", () => {
    const verdict = verifyCPG({
      nodes: [
        { id: "u1", type: "Use", cfgId: 1, bindingKey: "b1" },
        { id: "d1", type: "Definition", cfgId: 1, bindingKey: "b1" },
      ],
      edges: [
        {
          id: "e1",
          kind: "FLOWS_TO",
          from: "u1",
          to: "d1",
          bindingKey: "b1",
        },
        {
          id: "e2",
          kind: "FLOWS_TO",
          from: "u1",
          to: "d1",
          bindingKey: "b2",
        },
      ],
    });

    expect(
      verdict.diagnostics.some((entry) => entry.code === "cpg/edge-duplicate")
    ).toBe(false);

    const cyclic: CpgValue[] = [];
    cyclic.push(cyclic);
    const malformedEdge = verifyCPG({
      nodes: [
        { id: "u1", type: "Use", cfgId: 1, bindingKey: "b1" },
        { id: "d1", type: "Definition", cfgId: 1, bindingKey: "b1" },
      ],
      edges: [
        {
          id: "e1",
          kind: "FLOWS_TO",
          from: "u1",
          to: "d1",
          role: cyclic,
        },
      ],
    });

    expect(malformedEdge.complete).toBe(false);
    expect(
      malformedEdge.diagnostics.some(
        (entry) => entry.code === "cpg/serializable"
      )
    ).toBe(true);
  });

  it("protects reserved identity fields in CPG nodes and edges", () => {
    const state = createGraphState({ maxEdges: 10 });
    const first = requireValue(
      addNode(state, { maxNodes: 10 }, "Binding", {
        id: "evil",
        type: "Evil",
        key: "k1",
        name: "a",
      }),
      "first node"
    );
    const second = requireValue(
      addNode(state, { maxNodes: 10 }, "Binding", {
        key: "k2",
        name: "b",
      }),
      "second node"
    );

    expect(first.id).toBe("n0");
    expect(first.type).toBe("Binding");

    expect(
      addEdge(state, "REF", first, second, {
        kind: "CFG",
        from: "bad",
        to: "bad",
        role: "def",
      })
    ).toBe(true);

    const edge = requireValue(state.edges[0], "edge");

    expect(edge.kind).toBe("REF");
    expect(edge.from).toBe(first.id);
    expect(edge.to).toBe(second.id);
  });

  it("fails closed on malformed query graphs and non-Function targets", () => {
    const slice = cpgBackwardSlice(
      JSON.parse('{"nodes":"bad","edges":[]}'),
      "n0"
    );

    expect(slice.complete).toBe(false);
    expect(slice.limitations).toContain("cpg-slice-malformed");

    const graph = {
      nodes: [
        { id: "fn-f", type: "Function", cfgId: 1 },
        { id: "call-1", type: "Call", cfgId: 1 },
        { id: "cfg-1", type: "CfgNode", cfgId: 1 },
      ],
      edges: [{ id: "e1", kind: "CALL", from: "call-1", to: "fn-f" }],
    };

    expect(cpgCalleesOf(graph, "cfg-1")).toEqual({
      calls: [],
      callees: [],
    });
  });

  it("propagates trace truncation and rejects malformed pre-normalized hashes", () => {
    const truncated = normalizeTrace(
      {
        sourceHash: "abc",
        complete: true,
        truncated: true,
        calls: [{ name: "g", line: 1 }],
      },
      { sourceHash: "abc" }
    );

    expect(truncated.truncated).toBe(true);
    expect(truncated.complete).toBe(false);
    expect(truncated.limitations).toContain("trace-truncated");

    const bound = normalizeTrace(
      { sourceHash: "abc", complete: true },
      { sourceHash: "abc" }
    );
    const malformedHash = { ...bound, complete: true, limitations: [] };
    Reflect.set(malformedHash, "sourceHash", 42);
    const report = crossValidateTrace({ trace: malformedHash });

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("trace-malformed");
  });

  it("matches trace calls by node identity conservatively and canonically", () => {
    const unknownNode = normalizeTrace({
      complete: true,
      calls: [{ name: "g", nodeId: 99, line: 2 }],
    });
    const unmatched = crossValidateTrace({
      trace: unknownNode,
      callgraph: {
        calls: [
          { id: "c1", name: "g", nodeId: 1, loc: { start: { line: 2 } } },
        ],
      },
    });

    expect(unmatched.calls.unmatched).toBe(1);
    expect(unmatched.calls.matched).toBe(0);

    const sharedNode = normalizeTrace({
      complete: true,
      calls: [{ name: "g", nodeId: 1, line: 2 }],
    });
    const disambiguated = crossValidateTrace({
      trace: sharedNode,
      callgraph: {
        calls: [
          { id: "call-g", name: "g", nodeId: 1, loc: { start: { line: 2 } } },
          { id: "call-h", name: "h", nodeId: 1, loc: { start: { line: 2 } } },
        ],
      },
    });

    expect(disambiguated.calls.matched).toBe(1);
    expect(disambiguated.calls.unmatched).toBe(0);

    const ordering = normalizeTrace({
      complete: true,
      calls: [
        { name: "a", line: 1, column: 0 },
        { name: "B", line: 1, column: 0 },
      ],
    });

    expect(ordering.calls.map((entry) => entry.name)).toEqual(["B", "a"]);
  });

  it("scans optional eval and Function calls", () => {
    const result = scanPatterns(
      programOf("eval?.('1');\nFunction?.('return 1');")
    );
    const dynamic = result.findings.filter(
      (entry) => entry.code === "pattern/dynamic-code"
    );

    expect(dynamic.length).toBeGreaterThanOrEqual(2);
  });

  it("suppresses proven deductions when constraint inputs are incomplete", () => {
    const result = investigate("function f() { const a = 1; return a; }", {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });

    expect(
      result.insights.some((entry) => entry.code.startsWith("proven-"))
    ).toBe(false);
    expect(
      result.insights.some((entry) => entry.code === "constraint-budget")
    ).toBe(true);
  });

  it("marks a missing cross-layer result as unavailable", () => {
    const capabilities = summarizeCapabilities({
      cfa: { complete: true },
      report: {},
      solved: { complete: true },
      types: { complete: true },
      patterns: { complete: true },
      probePlan: { complete: true },
      fuzz: { complete: true },
      cpg: null,
      trace: null,
    });
    const crossLayer = requireValue(
      capabilities.find((entry) => entry.id === "verify/cross-layer"),
      "cross-layer capability"
    );

    expect(crossLayer.available).toBe(false);
    expect(crossLayer.complete).toBeNull();
  });

  it("merges evidence collision-safely and deterministically", () => {
    const base = {
      code: "custom",
      verb: "mine",
      severity: "warning" as const,
      confidence: "high" as const,
      verdict: "probable" as const,
      title: "alpha",
      explanation: "alpha",
      location: {
        cfgId: 1,
        nodeId: 2,
        functionName: null,
        line: null,
      },
      subject: { bindingKey: "b1", accessPath: null },
      evidence: [],
      contradictory: false,
    };
    const first = {
      ...base,
      evidence: [{ kind: "a|b", ref: "c", detail: "d" }],
    };
    const second = {
      ...base,
      evidence: [{ kind: "a", ref: "b|c", detail: "d" }],
    };
    const merged = mergeInsights([first, second]);
    const left = { ...base, title: "left", explanation: "left" };
    const right = {
      ...base,
      title: "right",
      explanation: "right",
      confidence: "low" as const,
    };

    expect(merged).toHaveLength(1);
    expect(requiredEvidence(merged)).toHaveLength(2);
    expect(JSON.stringify(mergeInsights([left, right]))).toBe(
      JSON.stringify(mergeInsights([right, left]))
    );
    expect(mergeInsights([left, right])[0]?.confidence).toBe("low");
  });

  it("preserves malformed dynamic errors and normalized bindings", () => {
    const source = "function f() { return 1; }";
    const observation = JSON.parse(
      `{"sourceHash":"${sourceHash(source)}","complete":true,"branches":"nope"}`
    );
    const report = analyzeProgram(source, { dynamic: observation });
    const dynamic = requireValue(report.dynamic, "dynamic report");

    expect(dynamic.observations?.errors.map((entry) => entry.code)).toContain(
      "invalid-branch"
    );
    expect(dynamic.complete).toBe(false);

    const normalized = normalizeDynamicObservations(
      { sourceHash: "abc", complete: true, branches: [], taint: [] },
      {},
      { sourceHash: "abc" }
    );
    const direct = crossValidateDynamic({ observations: normalized });

    expect(direct.observations.unbound).toBe(false);
    expect(direct.complete).toBe(true);
  });

  it("fails closed on unknown branch nodeIds and taint key collisions", () => {
    const source = "function f(x) { if (x) { return 1; } return 2; }";
    const report = analyzeProgram(source, {
      dynamic: {
        sourceHash: sourceHash(source),
        complete: true,
        branches: [{ nodeId: 99999, line: 1, taken: true }],
      },
    });
    const dynamic = requireValue(report.dynamic, "dynamic report");

    expect(dynamic.unmatched).toBe(1);
    expect(dynamic.complete).toBe(false);

    const normalized = normalizeDynamicObservations(
      {
        sourceHash: "abc",
        complete: true,
        taint: [
          {
            sink: { nodeId: 1, line: 1, column: 1, name: "a|b" },
            source: { id: "c", accessPath: "d" },
          },
          {
            sink: { nodeId: 1, line: 1, column: 1, name: "a" },
            source: { id: "b|c", accessPath: "d" },
          },
        ],
      },
      {},
      { sourceHash: "abc" }
    );

    expect(normalized.taint).toHaveLength(2);
  });

  it("fails closed on malformed fuzz plans and inconsistent completion", () => {
    const malformed = createFuzzCampaign({
      probePlan: JSON.parse(
        '{"complete":true,"seeds":"nope","limitations":"bad"}'
      ),
    });

    expect(malformed.complete).toBe(false);
    expect(malformed.limitations).toContain("fuzz-plan-malformed");
    expect(malformed.cases).toEqual([]);

    const inconsistent = createFuzzCampaign({
      probePlan: {
        complete: true,
        limitations: ["probe-budget"],
        seeds: [
          {
            cfgId: 0,
            pathId: "p0",
            args: [1],
            prediction: {
              available: true,
              branches: [],
              feasiblePaths: 1,
              complete: true,
              truncated: false,
            },
          },
        ],
      },
    });

    expect(inconsistent.complete).toBe(false);
  });

  it("keeps probe seeds prototype-safe and tolerates malformed abstract maps", () => {
    const fixture = buildFixture("var value = 1;");
    const symbolicResults = new Map([
      [
        fixture.program.id,
        JSON.parse(
          JSON.stringify({
            complete: true,
            limitations: [],
            paths: [
              {
                id: "p0",
                feasibility: "feasible",
                constraints: [
                  {
                    kind: "eq",
                    left: {
                      kind: "symbol",
                      id: "s0",
                      name: "__proto__",
                      bindingKey: "global:__proto__",
                    },
                    right: { kind: "constant", value: 1 },
                  },
                ],
              },
            ],
          })
        ),
      ],
    ]);
    const plan = createProbePlan({
      programCFG: fixture,
      abstractResults: JSON.parse('{"bad":true}'),
      symbolicResults,
    });
    const seed = requireValue(
      plan.seeds.find((entry) => Object.hasOwn(entry.globals, "__proto__")),
      "seed"
    );

    expect(Reflect.get(seed.globals, "__proto__")).toBe(1);
    expect(Object.getPrototypeOf(seed.globals)).toBe(Object.prototype);
  });

  it("truncates dynamic observations deterministically regardless of order", () => {
    const branches = Array.from({ length: 20 }, (_, index) => ({
      line: index + 1,
      column: 0,
      taken: index % 2 === 0,
    }));
    const forward = normalizeDynamicObservations(
      { sourceHash: "abc", complete: true, branches },
      { maxDynamicEvents: 1 },
      { sourceHash: "abc" }
    );
    const reversed = normalizeDynamicObservations(
      { sourceHash: "abc", complete: true, branches: [...branches].reverse() },
      { maxDynamicEvents: 1 },
      { sourceHash: "abc" }
    );

    expect(reversed.branches).toEqual(forward.branches);
    expect(forward.truncated).toBe(true);
    expect(forward.complete).toBe(false);
  });

  it("rejects malformed public options for insight and restore evidence", () => {
    expect(() =>
      investigate(
        "function f() { return 1; }",
        JSON.parse('{"insight":{"mlir":"yes"}}')
      )
    ).toThrow(TypeError);
    expect(() =>
      createRestoreEvidence("var x = 1;", JSON.parse('"not-an-object"'))
    ).toThrow(TypeError);
  });

  it("fails closed on missing type-system program context", () => {
    const types = inferTypes({});

    expect(types.complete).toBe(false);
    expect(types.limitations).toContain("types-program-missing");
  });

  it("reports unreachable call limitations and loop budget truncation", () => {
    const fixture = buildFixture(
      "function used() { return 1; } function orphan() { return 2; } used();"
    );
    const cfa = analyzeControlFlow(fixture, {
      callgraph: buildCallGraph(fixture),
    });

    expect(cfa.calls.limitations).toContain("cfa-unreachable-static-only");

    const loop = analyzeControlFlow(
      buildFixture("function f(a) { while (a) { a--; } }"),
      { maxLoopNodes: 1 }
    );

    expect(loop.truncated).toBe(true);
    expect(loop.complete).toBe(false);
    expect(loop.limitations).toContain("cfa-loop-budget");
  });

  it("fails closed on malformed cross-validation inputs", () => {
    const cfg = { id: 1, kind: "function", name: "f" };
    const malformed = crossValidateBranches(
      [cfg],
      JSON.parse('{"bad":1}'),
      JSON.parse('{"bad":1}')
    );

    expect(malformed.complete).toBe(false);
    expect(malformed.limitations).toContain("cross-validation-malformed");

    const badPruned = crossValidateBranches(
      [cfg],
      new Map([[1, { branchFeasibility: new Map(), complete: true }]]),
      new Map([[1, JSON.parse('{"prunedBranches":"bad","complete":true}')]])
    );

    expect(badPruned.complete).toBe(false);
  });
});

function requiredEvidence(insights: ReturnType<typeof mergeInsights>) {
  return requireValue(insights[0], "merged insight").evidence;
}
