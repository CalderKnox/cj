import {
  cpgBackwardSlice,
  cpgCalleesOf,
  cpgCallersOf,
  cpgDataFlowEdges,
  cpgDefinitionsOf,
  cpgDefUseChain,
  cpgForwardSlice,
  cpgNeighbors,
  cpgProgramDependenceEdges,
  cpgReachable,
} from "@cj/analysis/cpg-query.js";
import type { CpgQueryNode } from "@cj/analysis/cpg-query.js";
import { buildCPG } from "@cj/analysis/cpg.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function findNode(
  cpg: ReturnType<typeof buildCPG>,
  predicate: (node: CpgQueryNode) => boolean
) {
  const found = cpg.nodes.find(predicate);

  if (!found) {
    throw new Error("missing CPG node");
  }

  return found;
}

const CODE = `
  function f(a) {
    let b = a + 1;
    if (b) { g(b); }
    return b;
  }
  function g(x) { return x; }
`;

function build(code: string = CODE) {
  const cpg = buildCPG(buildFixture(code));
  const cfgNodeOf = (node: CpgQueryNode) =>
    findNode(
      cpg,
      (candidate) =>
        candidate.type === "CfgNode" &&
        candidate.cfgId === node.cfgId &&
        candidate.nodeId === node.nodeId
    );
  const functionOf = (name: string) =>
    findNode(cpg, (node) => node.type === "Function" && node.name === name);

  return { cpg, cfgNodeOf, functionOf };
}

describe("CPG reference and def-use queries", () => {
  it("returns the def-use chain and reaching definitions", () => {
    const { cpg, cfgNodeOf } = build();
    const defB = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "b"
    );
    const useB = findNode(
      cpg,
      (node) =>
        node.type === "Use" &&
        node.name === "b" &&
        cfgNodeOf(node)?.cfgKind === "test"
    );

    expect(cpgDefUseChain(cpg, defB.id)).toContain(useB.id);
    expect(cpgDefinitionsOf(cpg, useB.id)).toContain(defB.id);
  });

  it("finds callers and callees without guessing unresolved calls", () => {
    const { cpg, functionOf } = build();
    const f = functionOf("f");
    const g = functionOf("g");

    expect(cpgCallersOf(cpg, g.id).callers).toContain(f.id);
    expect(cpgCalleesOf(cpg, f.id).callees).toContain(g.id);
  });

  it("does not attribute malformed Call nodes without cfgId to a function", () => {
    const graph = {
      nodes: [
        { id: "fn-f", type: "Function", name: "f", cfgId: 1 },
        { id: "fn-g", type: "Function", name: "g", cfgId: 2 },
        { id: "call-ok", type: "Call", name: "g", cfgId: 1 },
        { id: "call-orphan", type: "Call", name: "g" },
        { id: "fn-no-cfg", type: "Function", name: "h" },
      ],
      edges: [
        { id: "call-edge-ok", kind: "CALL", from: "call-ok", to: "fn-g" },
        {
          id: "call-edge-orphan",
          kind: "CALL",
          from: "call-orphan",
          to: "fn-g",
        },
      ],
    };

    expect(cpgCalleesOf(graph, "fn-f")).toEqual({
      calls: ["call-ok"],
      callees: ["fn-g"],
    });
    expect(cpgCalleesOf(graph, "missing")).toEqual({
      calls: [],
      callees: [],
    });
    expect(cpgCalleesOf(graph, "fn-no-cfg")).toEqual({
      calls: [],
      callees: [],
    });
  });

  it("projects statement-level data-flow edges", () => {
    const { cpg } = build();
    const edges = cpgDataFlowEdges(cpg);

    expect(edges.length).toBeGreaterThan(0);

    for (const edge of edges) {
      const from = findNode(cpg, (node) => node.id === edge.from);
      const to = findNode(cpg, (node) => node.id === edge.to);

      expect(from.type).toBe("CfgNode");
      expect(to.type).toBe("CfgNode");
    }
  });
});

describe("CPG slices", () => {
  it("walks data and control dependencies backward from a use", () => {
    const { cpg, cfgNodeOf } = build();
    const defB = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "b"
    );
    const defA = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "a"
    );
    const useB = findNode(
      cpg,
      (node) =>
        node.type === "Use" &&
        node.name === "b" &&
        cfgNodeOf(node)?.cfgKind === "test"
    );
    const slice = cpgBackwardSlice(cpg, useB.id);

    expect(slice.nodes).toContain(useB.id);
    expect(slice.nodes).toContain(defB.id);
    expect(slice.nodes).toContain(defA.id);
    expect(slice.nodes).toContain(cfgNodeOf(useB).id);
    expect(slice.limitations).toContain("cpg-slice-may");
  });

  it("can exclude control dependence and stays bounded", () => {
    const { cpg, cfgNodeOf } = build();
    const useB = findNode(
      cpg,
      (node) =>
        node.type === "Use" &&
        node.name === "b" &&
        cfgNodeOf(node)?.cfgKind === "statement"
    );
    const test = findNode(
      cpg,
      (node) =>
        node.type === "CfgNode" &&
        node.cfgId === useB.cfgId &&
        node.cfgKind === "test"
    );
    const full = cpgBackwardSlice(cpg, useB.id);
    const dataOnly = cpgBackwardSlice(cpg, useB.id, {
      includeControl: false,
    });
    const bounded = cpgBackwardSlice(cpg, useB.id, { maxNodes: 1 });

    expect(full.nodes).toContain(test.id);
    expect(dataOnly.nodes).not.toContain(test.id);
    expect(bounded.nodes).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    expect(bounded.complete).toBe(false);
    expect(bounded.limitations).toContain("cpg-slice-truncated");
  });

  it("pulls predicate inputs into a backward slice", () => {
    const { cpg, cfgNodeOf } = build(`
      function f(a) {
        let c = a > 0;
        let b = a + 1;
        if (c) { g(b); }
      }
      function g(x) { return x; }
    `);
    const useB = findNode(
      cpg,
      (node) =>
        node.type === "Use" &&
        node.name === "b" &&
        cfgNodeOf(node)?.cfgKind === "statement"
    );
    const defC = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "c"
    );
    const slice = cpgBackwardSlice(cpg, useB.id);

    expect(slice.nodes).toContain(defC.id);
  });

  it("walks forward from a definition", () => {
    const { cpg } = build();
    const defB = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "b"
    );
    const slice = cpgForwardSlice(cpg, defB.id);
    const uses = slice.nodes.filter(
      (id) => findNode(cpg, (node) => node.id === id)?.type === "Use"
    );

    expect(uses.length).toBeGreaterThan(0);
    expect(slice.direction).toBe("forward");
  });

  it("includes statement effects when slicing forward from a CFG node", () => {
    const { cpg } = build("function f() { let b = 1; return b; }");
    const defB = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "b"
    );
    const useB = findNode(
      cpg,
      (node) => node.type === "Use" && node.name === "b"
    );
    const statement = defined(
      cpg.edges.find((edge) => edge.kind === "CONTAINS" && edge.to === defB.id)
    );
    const slice = cpgForwardSlice(cpg, statement.from);

    expect(slice.nodes).toContain(statement.from);
    expect(slice.nodes).toContain(defB.id);
    expect(slice.nodes).toContain(useB.id);
    expect(slice.direction).toBe("forward");
    expect(slice.truncated).toBe(false);
  });

  it("slices forward through a call statement without crossing CALL edges", () => {
    const { cpg, functionOf } = build(
      "function f() { g(); } function g() { return 1; }"
    );
    const call = findNode(
      cpg,
      (node) => node.type === "Call" && node.name === "g"
    );
    const statement = defined(
      cpg.edges.find((edge) => edge.kind === "CONTAINS" && edge.to === call.id)
    );
    const slice = cpgForwardSlice(cpg, statement.from);

    expect(slice.nodes).toContain(call.id);
    expect(slice.nodes).not.toContain(functionOf("g").id);
  });
});

describe("CPG traversal", () => {
  it("exposes neighbors, reachability and the PDG view", () => {
    const { cpg } = build();
    const defB = findNode(
      cpg,
      (node) => node.type === "Definition" && node.name === "b"
    );
    const neighbors = cpgNeighbors(cpg, defB.id, {
      kinds: ["REACHING_DEF"],
    });
    const reachable = cpgReachable(cpg, defB.id, {
      kinds: ["REACHING_DEF"],
    });
    const pdg = cpgProgramDependenceEdges(cpg);

    expect(neighbors.length).toBeGreaterThan(0);
    expect(reachable.nodes).toContain(defined(neighbors[0]).node.id);
    expect(pdg.control.length).toBeGreaterThan(0);
    expect(pdg.data).toEqual(cpgDataFlowEdges(cpg));
    expect(reachable.truncated).toBe(false);
  });

  it("sorts the PDG control projection canonically", () => {
    const pdg = cpgProgramDependenceEdges({
      nodes: [],
      edges: [
        { id: "cdg-3", kind: "CDG", from: "cfg-3", to: "cfg-4" },
        { id: "cdg-2", kind: "CDG", from: "cfg-2", to: "cfg-3" },
        { id: "cdg-1", kind: "CDG", from: "cfg-2", to: "cfg-1" },
        { id: "cfg-only", kind: "CFG", from: "cfg-1", to: "cfg-2" },
      ],
    });

    expect(pdg.control.map((edge) => `${edge.from}->${edge.to}`)).toEqual([
      "cfg-2->cfg-1",
      "cfg-2->cfg-3",
      "cfg-3->cfg-4",
    ]);
  });

  it("bounds multi-start reachability and reports truncation", () => {
    const { cpg } = build();
    const starts = cpg.nodes.slice(0, 3).map((node) => node.id);
    const bounded = cpgReachable(cpg, starts, {
      kinds: ["NO_SUCH_KIND"],
      maxNodes: 2,
    });

    expect(bounded.nodes).toHaveLength(2);
    expect(bounded.truncated).toBe(true);

    const exact = cpgReachable(cpg, starts.slice(0, 2), {
      kinds: ["NO_SUCH_KIND"],
      maxNodes: 2,
    });

    expect(exact.nodes).toHaveLength(2);
    expect(exact.truncated).toBe(false);
  });
});
