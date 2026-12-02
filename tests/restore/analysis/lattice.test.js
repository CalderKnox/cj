import { describe, expect, it } from "vitest";

import {
  BOTTOM,
  UNKNOWN,
  abstractTruthiness,
  constantValue,
  intervalValue,
  intersectRange,
  joinValues,
  solveMonotone,
  stringPrefixValue,
  valuesEqual,
} from "../../../src/restore/analysis/lattice.js";

describe("lattice", () => {
  it("treats bottom as the join identity and unknown as the top", () => {
    expect(joinValues(BOTTOM, constantValue(1))).toEqual(constantValue(1));
    expect(joinValues(constantValue(1), UNKNOWN)).toEqual(UNKNOWN);
  });

  it("joins equal constants exactly and different numbers into an interval", () => {
    expect(joinValues(constantValue(1), constantValue(1))).toEqual(constantValue(1));
    expect(joinValues(constantValue(1), constantValue(3))).toEqual(intervalValue(1, 3));
    expect(joinValues(intervalValue(0, 2), intervalValue(1, 5))).toEqual(intervalValue(0, 5));
  });

  it("joins strings into a common prefix", () => {
    expect(joinValues(constantValue("ab"), constantValue("ac"))).toEqual(stringPrefixValue("a"));
    expect(joinValues(stringPrefixValue("pre"), stringPrefixValue("prefix"))).toEqual(
      stringPrefixValue("pre"),
    );
  });

  it("computes abstract truthiness", () => {
    expect(abstractTruthiness(constantValue(0))).toBe("false");
    expect(abstractTruthiness(constantValue("x"))).toBe("true");
    expect(abstractTruthiness(intervalValue(1, 3))).toBe("true");
    expect(abstractTruthiness(intervalValue(-1, 1))).toBe("unknown");
    expect(abstractTruthiness(stringPrefixValue(""))).toBe("unknown");
    expect(abstractTruthiness(UNKNOWN)).toBe("unknown");
  });

  it("compares abstract values structurally", () => {
    expect(valuesEqual(constantValue(1), constantValue(1))).toBe(true);
    expect(valuesEqual(constantValue(1), constantValue(2))).toBe(false);
    expect(valuesEqual(intervalValue(0, 1), intervalValue(0, 1))).toBe(true);
    expect(valuesEqual(BOTTOM, BOTTOM)).toBe(true);
  });

  it("detects contradictory intervals", () => {
    expect(intersectRange(intervalValue(0, 1), 2, 3)).toBeNull();
    expect(intersectRange(constantValue(5), 0, 4)).toBeNull();
    expect(intersectRange(intervalValue(0, 4), 2, 3)).toEqual(intervalValue(2, 3));
  });

  it("solves a forward monotone framework to a fixpoint", () => {
    const successors = new Map([
      [0, [{ to: 1 }]],
      [1, [{ to: 2 }]],
      [2, []],
    ]);
    const predecessors = new Map([
      [0, []],
      [1, [{ from: 0 }]],
      [2, [{ from: 1 }]],
    ]);

    const result = solveMonotone({
      nodeIds: [0, 1, 2],
      successors,
      predecessors,
      entryState: new Set(),
      transfer(nodeId, state) {
        const next = new Set(state);
        next.add(nodeId);
        return next;
      },
      join(left, right) {
        return new Set([...left, ...right]);
      },
      equal(left, right) {
        return left.size === right.size && [...left].every((value) => right.has(value));
      },
    });

    expect(result.converged).toBe(true);
    expect([...result.outStates.get(2)].sort()).toEqual([0, 1, 2]);
  });

  it("solves a backward analysis", () => {
    const successors = new Map([
      [0, [{ to: 1 }]],
      [1, [{ to: 2 }]],
      [2, []],
    ]);
    const predecessors = new Map([
      [0, []],
      [1, [{ from: 0 }]],
      [2, [{ from: 1 }]],
    ]);

    const result = solveMonotone({
      nodeIds: [0, 1, 2],
      successors,
      predecessors,
      direction: "backward",
      entryState: new Set(),
      transfer(nodeId, state) {
        const next = new Set(state);
        next.add(nodeId);
        return next;
      },
      join(left, right) {
        return new Set([...left, ...right]);
      },
      equal(left, right) {
        return left.size === right.size && [...left].every((value) => right.has(value));
      },
    });

    expect(result.converged).toBe(true);
    expect([...result.inStates.get(0)].sort()).toEqual([0, 1, 2]);
  });
});
