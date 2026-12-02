import { describe, expect, it } from "vitest";

import { crossValidateBranches } from "../../../src/restore/analysis/cross-validate.js";

function cfg(id, name = `f${id}`) {
  return { id, kind: "function", name };
}

function abstractResult(branchFeasibility, complete = true) {
  return {
    branchFeasibility: new Map(
      Object.entries(branchFeasibility).map(([nodeId, verdict]) => [
        Number(nodeId),
        verdict,
      ])
    ),
    complete,
  };
}

function symbolicResult(prunedBranches, complete = true) {
  return { prunedBranches, complete };
}

describe(crossValidateBranches, () => {
  it("corroborates opposite-direction proofs", () => {
    const result = crossValidateBranches(
      [cfg(1)],
      new Map([[1, abstractResult({ 10: "true" })]]),
      new Map([
        [
          1,
          symbolicResult([
            { nodeId: 10, taken: "false", reason: "constant-test" },
          ]),
        ],
      ])
    );

    expect(result.compared).toBe(1);
    expect(result.corroborated).toBe(1);
    expect(result.abstractOnly).toBe(0);
    expect(result.symbolicOnly).toBe(0);
    expect(result.disagreements).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.limitations).toEqual([]);
    expect(result.functions).toEqual([
      { cfgId: 1, kind: "function", name: "f1", compared: 1, complete: true },
    ]);
  });

  it("flags contradictory proofs as a fail-closed disagreement", () => {
    const result = crossValidateBranches(
      [cfg(2, "bad")],
      new Map([[2, abstractResult({ 20: "true" })]]),
      new Map([
        [
          2,
          symbolicResult([
            { nodeId: 20, taken: "true", reason: "infeasible-constraint" },
          ]),
        ],
      ])
    );

    expect(result.corroborated).toBe(0);
    expect(result.disagreements).toHaveLength(1);
    expect(result.disagreements[0]).toMatchObject({
      code: "layer-disagreement",
      layer: "hybrid",
      severity: "warning",
      cfgId: 2,
      functionName: "bad",
      nodeId: 20,
      abstract: "true",
      symbolic: "true",
    });
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("layer-disagreement");
  });

  it("separates abstract-only and symbolic-only evidence", () => {
    const result = crossValidateBranches(
      [cfg(3)],
      new Map([
        [
          3,
          abstractResult({
            30: "false",
            31: "both",
          }),
        ],
      ]),
      new Map([
        [
          3,
          symbolicResult([
            { nodeId: 31, taken: "false", reason: "constant-test" },
          ]),
        ],
      ])
    );

    expect(result.compared).toBe(2);
    expect(result.abstractOnly).toBe(1);
    expect(result.symbolicOnly).toBe(1);
    expect(result.corroborated).toBe(0);
    expect(result.complete).toBe(true);
  });

  it("cannot claim completeness when either layer is incomplete", () => {
    const result = crossValidateBranches(
      [cfg(4)],
      new Map([[4, abstractResult({ 40: "true" }, false)]]),
      new Map([[4, symbolicResult([{ nodeId: 40, taken: "false" }])]])
    );

    expect(result.corroborated).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("cross-validation-incomplete");
  });

  it("ignores functions or nodes that only one layer observed", () => {
    const result = crossValidateBranches(
      [cfg(5), cfg(6)],
      new Map([[5, abstractResult({ 50: "both" })]]),
      new Map([[6, symbolicResult([{ nodeId: 60, taken: "false" }])]])
    );

    expect(result.compared).toBe(0);
    expect(result.functions).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it("treats an abstract `infeasible` verdict as both directions infeasible", () => {
    const result = crossValidateBranches(
      [cfg(7)],
      new Map([[7, abstractResult({ 70: "infeasible" })]]),
      new Map([[7, symbolicResult([{ nodeId: 70, taken: "false" }])]])
    );

    expect(result.compared).toBe(1);
    expect(result.corroborated).toBe(1);
    expect(result.disagreements).toEqual([]);
  });

  it("flags a layer that proves both directions infeasible as inconsistent", () => {
    const result = crossValidateBranches(
      [cfg(8)],
      new Map([[8, abstractResult({ 80: "true" })]]),
      new Map([
        [
          8,
          symbolicResult([
            { nodeId: 80, taken: "true" },
            { nodeId: 80, taken: "false" },
          ]),
        ],
      ])
    );

    expect(result.disagreements).toHaveLength(1);
    expect(result.disagreements[0].code).toBe("symbolic-inconsistent");
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("symbolic-inconsistent");
  });
});
