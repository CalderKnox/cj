import { describe, expect, it } from "vitest";

import { renderCPG } from "../../src/insights/cpg-mlir.js";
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

function graph() {
  return buildCPG(buildFixture(CODE));
}

describe(renderCPG, () => {
  it("renders a deterministic MLIR-shaped module", () => {
    const cpg = graph();
    const text = renderCPG(cpg);

    expect(text).toContain('module @"cj.cpg" {');
    expect(text).toContain("cpg.function");
    expect(text).toContain("cpg.cfg_node");
    expect(text).toContain("cpg.edge");
    expect(text).toContain("!cpg.cfg_node");
    expect(text).toContain("%n0");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).not.toContain("undefined");
    expect(renderCPG(cpg)).toBe(text);
  });

  it("renders node and edge attributes without losing edge kinds", () => {
    const text = renderCPG(graph());

    expect(text).toContain('kind = "REACHING_DEF"');
    expect(text).toContain('kind = "CDG"');
    expect(text).toContain('kind = "CALL"');
    expect(text).toContain('labels = ["true"]');
  });

  it("marks renderer truncation instead of silently dropping evidence", () => {
    const text = renderCPG(graph(), { maxNodes: 1, maxEdges: 1 });

    expect(text).toContain("renderer budget:");
    expect(text).toContain("!cpg.unknown");
  });

  it("rejects non-CPG input", () => {
    expect(() => renderCPG(null)).toThrow(TypeError);
    expect(() => renderCPG({ nodes: [] })).toThrow(TypeError);
  });
});
