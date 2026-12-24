import type { CpgNode, CpgValue } from "@cj/analysis/cpg-graph.js";
import { verifyCPG } from "@cj/analysis/cpg-verify.js";
import type { CPGResult } from "@cj/analysis/cpg.js";
import { CPG_EDGE_KINDS, CPG_NODE_TYPES, buildCPG } from "@cj/analysis/cpg.js";
import { describe, expect, it } from "vitest";

import { requireValue } from "./fixtures.js";
import { buildFixture } from "./helpers.js";

const CODE = `
  function f(a) {
    let b = a + 1;
    if (b) { g(b); }
    return b;
  }
  function g(x) { return x; }
`;

function build(code: string, options: Parameters<typeof buildCPG>[1] = {}) {
  const fixture = buildFixture(code);

  return { fixture, cpg: buildCPG(fixture, options) };
}

function nodesOfType(
  cpg: CPGResult,
  type: string,
  predicate: (node: CpgNode) => boolean = () => true
) {
  return cpg.nodes.filter((node) => node.type === type && predicate(node));
}

function edgesOfKind(cpg: CPGResult, kind: string) {
  return cpg.edges.filter((edge) => edge.kind === kind);
}

describe(buildCPG, () => {
  it("keeps the schema constants frozen and stable", () => {
    expect(CPG_NODE_TYPES).toEqual([
      "Function",
      "CfgNode",
      "Binding",
      "Definition",
      "Use",
      "Call",
    ]);
    expect(CPG_EDGE_KINDS).toContain("REACHING_DEF");
    expect(Object.isFrozen(CPG_NODE_TYPES)).toBe(true);
  });

  it("fuses functions, CFG nodes, bindings, definitions, uses and calls", () => {
    const { cpg } = build(CODE);
    const functions = nodesOfType(cpg, "Function");
    const call = nodesOfType(cpg, "Call", (node) => node.name === "g")[0];

    expect(functions.map((node) => node.name).filter(Boolean)).toEqual([
      "f",
      "g",
    ]);
    expect(functions.some((node) => node.kind === "program")).toBe(true);
    expect(nodesOfType(cpg, "CfgNode").length).toBeGreaterThan(0);
    expect(nodesOfType(cpg, "Binding").length).toBeGreaterThan(0);
    expect(nodesOfType(cpg, "Definition").length).toBeGreaterThan(0);
    expect(nodesOfType(cpg, "Use").length).toBeGreaterThan(0);
    expect(call).toBeTruthy();
    expect(cpg.stats.nodes).toBe(cpg.nodes.length);
    expect(cpg.stats.edges).toBe(cpg.edges.length);
  });

  it("emits CONTAINS, CFG, REF, REACHING_DEF, FLOWS_TO, CDG and CALL edges", () => {
    const { cpg } = build(CODE);
    const kinds = new Set(cpg.edges.map((edge) => edge.kind));

    for (const kind of [
      "CONTAINS",
      "CFG",
      "REF",
      "REACHING_DEF",
      "CDG",
      "CALL",
    ]) {
      expect(kinds.has(kind), kind).toBe(true);
    }

    const flowCpg = build("function h(x) { x = x + 1; return x; }").cpg;

    expect(
      edgesOfKind(flowCpg, "FLOWS_TO").length,
      "same-node binding flow"
    ).toBeGreaterThan(0);

    const defB = requireValue(
      nodesOfType(cpg, "Definition", (node) => node.name === "b")[0],
      "definition of b"
    );
    const usesB = nodesOfType(cpg, "Use", (node) => node.name === "b");

    expect(
      edgesOfKind(cpg, "REACHING_DEF").some(
        (edge) =>
          edge.from === defB.id && usesB.some((use) => use.id === edge.to)
      )
    ).toBe(true);
    expect(
      edgesOfKind(cpg, "REF").filter((edge) => edge.role === "def").length
    ).toBeGreaterThan(0);
  });

  it("contains every CFG node under its owning function", () => {
    const { cpg } = build(CODE);
    const typeOf = new Map(cpg.nodes.map((node) => [node.id, node.type]));
    const contained = new Set(
      cpg.edges
        .filter(
          (edge) =>
            edge.kind === "CONTAINS" &&
            typeOf.get(edge.from) === "Function" &&
            typeOf.get(edge.to) === "CfgNode"
        )
        .map((edge) => edge.to)
    );

    for (const node of nodesOfType(cpg, "CfgNode")) {
      expect(contained.has(node.id)).toBe(true);
    }
  });

  it("links a resolved call to its target function", () => {
    const { cpg } = build(CODE);
    const call = requireValue(
      nodesOfType(cpg, "Call", (node) => node.name === "g")[0],
      "call node"
    );
    const target = requireValue(
      nodesOfType(cpg, "Function", (node) => node.name === "g")[0],
      "target function"
    );
    const edge = edgesOfKind(cpg, "CALL").find(
      (entry) => entry.from === call.id && entry.to === target.id
    );

    expect(edge).toBeTruthy();
    expect(requireValue(edge, "CALL edge").resolution).toBe("direct");
  });

  it("links a tagged-template call to its tag binding", () => {
    const { cpg } = build("function f(tag) { return tag`x`; }");
    const call = requireValue(
      nodesOfType(
        cpg,
        "Call",
        (node) => node.opName === "js.tagged_template"
      )[0],
      "tagged-template call"
    );
    const binding = requireValue(
      nodesOfType(cpg, "Binding", (node) => node.name === "tag")[0],
      "tag binding"
    );

    expect(call).toBeTruthy();
    expect(binding).toBeTruthy();
    expect(
      cpg.edges.some(
        (edge) =>
          edge.kind === "REF" && edge.from === call.id && edge.to === binding.id
      )
    ).toBe(true);
  });

  it("makes the if body control dependent on the test", () => {
    const { cpg } = build(CODE);
    const test = requireValue(
      nodesOfType(cpg, "CfgNode", (node) => node.cfgKind === "test")[0],
      "test node"
    );
    const callStatement = requireValue(
      nodesOfType(
        cpg,
        "CfgNode",
        (node) =>
          node.cfgKind === "statement" && node.astType === "ExpressionStatement"
      )[0],
      "call statement"
    );

    expect(
      edgesOfKind(cpg, "CDG").some(
        (edge) => edge.from === test.id && edge.to === callStatement.id
      )
    ).toBe(true);
  });

  it("keeps CDG inducing labels on the projected edge", () => {
    const { cpg } = build("function f(c) { if (c) { x(); } y(); }");
    const cdg = requireValue(edgesOfKind(cpg, "CDG")[0], "CDG edge");

    expect(cdg).toBeTruthy();
    expect(cdg.labels).toContain("true");
  });

  it("reports incomplete CDG when budgets drop control-dependence edges", () => {
    const { fixture } = build(CODE);
    const edgeBounded = buildCPG(fixture, { maxEdges: 5 });
    const nodeBounded = buildCPG(fixture, { maxNodes: 5 });

    expect(edgeBounded.cdgComplete).toBe(false);
    expect(edgeBounded.limitations).toContain("cpg-cdg-edge-budget");
    expect(nodeBounded.cdgComplete).toBe(false);
    expect(nodeBounded.limitations).toContain("cpg-cdg-endpoint-missing");
  });

  it("is deterministic and read-only", () => {
    const { fixture, cpg } = build(CODE);
    const before = JSON.stringify(fixture.ast);
    const again = buildCPG(fixture);

    expect(JSON.stringify(again)).toBe(JSON.stringify(cpg));
    expect(JSON.stringify(fixture.ast)).toBe(before);
  });

  it("honours node and CDG budgets without dangling edges", () => {
    const { fixture } = build(CODE);
    const bounded = buildCPG(fixture, { maxNodes: 2 });
    const noCdg = buildCPG(fixture, { cdg: false });
    const cdgBounded = buildCPG(fixture, { maxCdgEdges: 0 });
    const zeroNodes = buildCPG(fixture, { maxNodes: 0 });
    const zeroEdges = buildCPG(fixture, { maxEdges: 0 });

    expect(bounded.nodes).toHaveLength(2);
    expect(bounded.truncated).toBe(true);
    expect(bounded.complete).toBe(false);
    expect(bounded.limitations).toContain("cpg-node-budget");
    expect(edgesOfKind(noCdg, "CDG")).toEqual([]);
    expect(noCdg.cdgComplete).toBeNull();
    expect(cdgBounded.truncated).toBe(true);
    expect(cdgBounded.cdgComplete).toBe(false);
    expect(cdgBounded.limitations).toContain("cdg-edge-budget");
    expect(zeroNodes.nodes).toEqual([]);
    expect(zeroNodes.truncated).toBe(true);
    expect(zeroNodes.limitations).toContain("cpg-node-budget");
    expect(zeroEdges.edges).toEqual([]);
    expect(zeroEdges.truncated).toBe(true);
    expect(zeroEdges.limitations).toContain("cpg-edge-budget");
  });

  it("does not orphan a Use node for a read-modify-write", () => {
    const { cpg } = build("function f(x) { return x++; }");
    const uses = nodesOfType(cpg, "Use", (node) => node.name === "x");
    const firstUse = requireValue(uses[0], "first use node");

    expect(uses).toHaveLength(1);
    expect(cpg.stats.uses).toBe(cpg.stats.byType.Use);
    expect(
      cpg.edges.some(
        (edge) => edge.kind === "REACHING_DEF" && edge.to === firstUse.id
      )
    ).toBe(true);
  });

  it("marks DUG and CALL incomplete when budgets drop their evidence", () => {
    const { fixture } = build("function f(a) { let b = a + 1; return b; }");
    const edgeBounded = buildCPG(fixture, { maxEdges: 5 });
    const nodeBounded = buildCPG(fixture, { maxNodes: 5 });

    expect(edgeBounded.dugComplete).toBe(false);
    expect(edgeBounded.callComplete).toBe(false);
    expect(nodeBounded.dugComplete).toBe(false);
  });

  it("sets truncated when IR call ops are truncated", () => {
    const { fixture } = build(
      "function f(a) { return a(1); } function g(b) { return b(2); }"
    );
    const result = buildCPG(fixture, { maxCalls: 1 });

    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("cpg-ops-truncated");
    expect(result.callComplete).toBe(false);
  });

  it("retains CFG edges before REF edges under a tight budget", () => {
    const { fixture } = build(CODE);
    const result = buildCPG(fixture, { maxEdges: 30 });
    const kinds = new Set(result.edges.map((edge) => edge.kind));

    expect(kinds.has("CFG")).toBe(true);
    expect(kinds.has("REF")).toBe(false);
  });

  it("keeps field writes as definition nodes without REACHING_DEF edges", () => {
    const { cpg } = build("function f(o) { o.a = 1; return o.a; }");
    const field = requireValue(
      nodesOfType(cpg, "Definition", (node) => node.field === true)[0],
      "field definition"
    );
    const outgoing = edgesOfKind(cpg, "REACHING_DEF").filter(
      (edge) => edge.from === field.id
    );

    expect(field).toBeTruthy();
    expect(outgoing).toEqual([]);
    expect(cpg.limitations).toContain("cpg-field-write");
  });

  it("discloses closures instead of inventing cross-function flow", () => {
    const { cpg } = build(`
      function outer() {
        let x = 1;
        function inner() { return x; }
        return inner;
      }
    `);
    const crossFunction = edgesOfKind(cpg, "REACHING_DEF").filter((edge) => {
      const from = cpg.nodes.find((node) => node.id === edge.from);
      const to = cpg.nodes.find((node) => node.id === edge.to);

      if (!from || !to) {
        throw new Error("REACHING_DEF edge has a missing endpoint");
      }

      return from.cfgId !== to.cfgId;
    });

    expect(crossFunction).toEqual([]);
    expect(cpg.limitations).toContain("cpg-closure-cross-function");
    expect(cpg.dugComplete).toBe(false);
  });
});

describe(verifyCPG, () => {
  it("accepts a constructed graph", () => {
    const { cpg } = build(CODE);
    const verdict = verifyCPG(cpg);

    expect(verdict.diagnostics).toEqual([]);
    expect(verdict.complete).toBe(true);
  });

  it("rejects missing endpoints, duplicate ids and bad scopes", () => {
    const { cpg } = build(CODE);
    const firstNode = requireValue(cpg.nodes[0], "first CPG node");
    const broken: NonNullable<Parameters<typeof verifyCPG>[0]> = {
      nodes: [...cpg.nodes, { ...firstNode }],
      edges: [
        ...cpg.edges,
        { id: "bad-edge", kind: "CFG", from: "missing", to: "missing" },
        {
          id: "bad-scope",
          kind: "CALL",
          from: firstNode.id,
          to: firstNode.id,
        },
      ],
    };
    const verdict = verifyCPG(broken);
    const codes = new Set(verdict.diagnostics.map((entry) => entry.code));

    expect(verdict.complete).toBe(false);
    expect(codes.has("cpg/node-id")).toBe(true);
    expect(codes.has("cpg/edge-endpoint")).toBe(true);
    expect(codes.has("cpg/call-target")).toBe(true);
  });

  it("rejects circular payloads that cannot be serialized as JSON", () => {
    const { cpg } = build(CODE);
    const base = requireValue(cpg.nodes[0], "first CPG node");
    const meta: CpgValue[] = [];
    meta.push(meta);
    const verdict = verifyCPG({
      nodes: [{ ...base, meta }],
      edges: [],
    });

    expect(verdict.complete).toBe(false);
    expect(
      verdict.diagnostics.some((entry) => entry.code === "cpg/serializable")
    ).toBe(true);
  });

  it("fails closed on pathologically deep payloads instead of overflowing", () => {
    const { cpg } = build(CODE);
    const base = requireValue(cpg.nodes[0], "first CPG node");
    let bounded: CpgValue = "leaf";

    for (let depth = 0; depth < 100; depth++) {
      bounded = { next: bounded };
    }

    const boundedVerdict = verifyCPG({
      nodes: [{ ...base, meta: bounded }],
      edges: [],
    });

    expect(boundedVerdict.complete).toBe(true);

    let deep: CpgValue = "leaf";

    for (let depth = 0; depth < 20_000; depth++) {
      deep = { next: deep };
    }

    const deepVerdict = verifyCPG({
      nodes: [{ ...base, meta: deep }],
      edges: [],
    });

    expect(deepVerdict.complete).toBe(false);
    expect(
      deepVerdict.diagnostics.some((entry) => entry.code === "cpg/serializable")
    ).toBe(true);
  });
});
