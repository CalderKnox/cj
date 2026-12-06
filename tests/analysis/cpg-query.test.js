import { describe, expect, it } from "vitest";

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
} from "../../src/insights/cpg-query.js";
import { buildCPG } from "../../src/insights/cpg.js";
import { buildFixture } from "./helpers.js";

const CODE = `
  function f(a) {
    let b = a + 1;
    if (b) { g(b); }
    return b;
  }
  function g(x) { return x; }
`;

/**
 * @param {string} code
 */
function build(code = CODE) {
  const cpg = buildCPG(buildFixture(code));
  const cfgNodeOf = (node) =>
    cpg.nodes.find(
      (candidate) =>
        candidate.type === "CfgNode" &&
        candidate.cfgId === node.cfgId &&
        candidate.nodeId === node.nodeId
    );
  const functionOf = (name) =>
    cpg.nodes.find((node) => node.type === "Function" && node.name === name);

  return { cpg, cfgNodeOf, functionOf };
}

describe("CPG reference and def-use queries", () => {
  it("returns the def-use chain and reaching definitions", () => {
    const { cpg, cfgNodeOf } = build();
    const defB = cpg.nodes.find(
      (node) => node.type === "Definition" && node.name === "b"
    );
    const useB = cpg.nodes.find(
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

  it("projects statement-level data-flow edges", () => {
    const { cpg } = build();
    const edges = cpgDataFlowEdges(cpg);

    expect(edges.length).toBeGreaterThan(0);

    for (const edge of edges) {
      const from = cpg.nodes.find((node) => node.id === edge.from);
      const to = cpg.nodes.find((node) => node.id === edge.to);

      expect(from.type).toBe("CfgNode");
      expect(to.type).toBe("CfgNode");
    }
  });
});

describe("CPG slices", () => {
  it("walks data and control dependencies backward from a use", () => {
    const { cpg, cfgNodeOf } = build();
    const defB = cpg.nodes.find(
      (node) => node.type === "Definition" && node.name === "b"
    );
    const defA = cpg.nodes.find(
      (node) => node.type === "Definition" && node.name === "a"
    );
    const useB = cpg.nodes.find(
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
    const useB = cpg.nodes.find(
      (node) =>
        node.type === "Use" &&
        node.name === "b" &&
        cfgNodeOf(node)?.cfgKind === "statement"
    );
    const test = cpg.nodes.find(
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
    const useB = cpg.nodes.find(
      (node) =>
        node.type === "Use" &&
        node.name === "b" &&
        cfgNodeOf(node)?.cfgKind === "statement"
    );
    const defC = cpg.nodes.find(
      (node) => node.type === "Definition" && node.name === "c"
    );
    const slice = cpgBackwardSlice(cpg, useB.id);

    expect(slice.nodes).toContain(defC.id);
  });

  it("walks forward from a definition", () => {
    const { cpg } = build();
    const defB = cpg.nodes.find(
      (node) => node.type === "Definition" && node.name === "b"
    );
    const slice = cpgForwardSlice(cpg, defB.id);
    const uses = slice.nodes.filter(
      (id) => cpg.nodes.find((node) => node.id === id)?.type === "Use"
    );

    expect(uses.length).toBeGreaterThan(0);
    expect(slice.direction).toBe("forward");
  });
});

describe("CPG traversal", () => {
  it("exposes neighbors, reachability and the PDG view", () => {
    const { cpg } = build();
    const defB = cpg.nodes.find(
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
    expect(reachable.nodes).toContain(neighbors[0].node.id);
    expect(pdg.control.length).toBeGreaterThan(0);
    expect(pdg.data).toEqual(cpgDataFlowEdges(cpg));
    expect(reachable.truncated).toBe(false);
  });
});
