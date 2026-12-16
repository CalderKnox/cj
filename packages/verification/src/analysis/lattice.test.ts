import {
  BOTTOM,
  UNKNOWN,
  abstractTruthiness,
  constantValue,
  describeValue,
  intervalValue,
  intersectRange,
  joinValues,
  solveMonotone,
  stringPrefixValue,
  valuesEqual,
} from "@cj/analysis/lattice.js";
import { describe, expect, it } from "vitest";

/** 读取求解器为某个节点保存的状态；测试夹具保证该节点存在。 */
function stateAt<State>(states: Map<number, State>, id: number) {
  const state = states.get(id);

  if (state === undefined) {
    throw new Error(`no state for node ${id}`);
  }

  return state;
}

describe("lattice", () => {
  it("treats bottom as the join identity and unknown as the top", () => {
    expect(joinValues(BOTTOM, constantValue(1))).toEqual(constantValue(1));
    expect(joinValues(constantValue(1), UNKNOWN)).toEqual(UNKNOWN);
  });

  it("joins equal constants exactly and different numbers into an interval", () => {
    expect(joinValues(constantValue(1), constantValue(1))).toEqual(
      constantValue(1)
    );
    expect(joinValues(constantValue(1), constantValue(3))).toEqual(
      intervalValue(1, 3)
    );
    expect(joinValues(intervalValue(0, 2), intervalValue(1, 5))).toEqual(
      intervalValue(0, 5)
    );
  });

  it("joins strings into a common prefix", () => {
    expect(joinValues(constantValue("ab"), constantValue("ac"))).toEqual(
      stringPrefixValue("a")
    );
    expect(
      joinValues(stringPrefixValue("pre"), stringPrefixValue("prefix"))
    ).toEqual(stringPrefixValue("pre"));
  });

  it("computes abstract truthiness", () => {
    expect(abstractTruthiness(constantValue(0))).toBe("false");
    expect(abstractTruthiness(constantValue(-0))).toBe("false");
    expect(abstractTruthiness(constantValue(Number.NaN))).toBe("false");
    expect(abstractTruthiness(constantValue(0n))).toBe("false");
    expect(abstractTruthiness(constantValue(1n))).toBe("true");
    expect(abstractTruthiness(constantValue("x"))).toBe("true");
    expect(abstractTruthiness(constantValue(""))).toBe("false");
    expect(abstractTruthiness(intervalValue(1, 3))).toBe("true");
    expect(abstractTruthiness(intervalValue(-1, 1))).toBe("unknown");
    expect(abstractTruthiness(intervalValue(-Infinity, -1))).toBe("true");
    expect(abstractTruthiness(intervalValue(Infinity, Infinity))).toBe("true");
    expect(abstractTruthiness(intervalValue(0, 0))).toBe("false");
    expect(abstractTruthiness(stringPrefixValue(""))).toBe("unknown");
    expect(abstractTruthiness(UNKNOWN)).toBe("unknown");
  });

  it("degrades NaN joins to unknown instead of producing NaN intervals", () => {
    expect(joinValues(constantValue(Number.NaN), constantValue(1))).toEqual(
      UNKNOWN
    );
    expect(joinValues(constantValue(Number.NaN), intervalValue(0, 1))).toEqual(
      UNKNOWN
    );
    expect(
      joinValues(intervalValue(Number.NaN, Number.NaN), intervalValue(0, 1))
    ).toEqual(UNKNOWN);
    expect(joinValues(constantValue(Infinity), constantValue(1))).toEqual(
      intervalValue(1, Infinity)
    );
    expect(joinValues(constantValue(-Infinity), constantValue(1))).toEqual(
      intervalValue(-Infinity, 1)
    );
  });

  it("compares NaN intervals reflexively so fixed points converge", () => {
    expect(
      valuesEqual(
        intervalValue(Number.NaN, Number.NaN),
        intervalValue(Number.NaN, Number.NaN)
      )
    ).toBe(true);
    expect(valuesEqual(constantValue(-0), constantValue(0))).toBe(false);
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
    expect(intersectRange(intervalValue(0, 4), 2, 3)).toEqual(
      intervalValue(2, 3)
    );
    expect(intersectRange(intervalValue(0, 4), Number.NaN, 3)).toEqual(UNKNOWN);
    expect(intersectRange(UNKNOWN, 5, 4)).toBeNull();
    expect(intersectRange(constantValue(-0), 0, 0)).toEqual(constantValue(-0));
    expect(intersectRange(constantValue(Infinity), 0, Infinity)).toEqual(
      constantValue(Infinity)
    );
    expect(intersectRange(constantValue(Infinity), 0, 1)).toBeNull();
  });

  it("formats BigInt and non-finite constants without throwing", () => {
    expect(describeValue(constantValue(1n))).toBe("1n");
    expect(describeValue(constantValue(Number.NaN))).toBe("NaN");
    expect(describeValue(constantValue(-0))).toBe("-0");
    expect(describeValue(constantValue(Infinity))).toBe("Infinity");
    expect(describeValue(constantValue(undefined))).toBe("undefined");
  });

  it("keeps entryState out of non-entry joins", () => {
    const result = solveMonotone({
      nodeIds: [0, 1],
      successors: new Map([
        [0, [{ to: 1 }]],
        [1, []],
      ]),
      predecessors: new Map([
        [0, []],
        [1, [{ from: 0 }]],
      ]),
      entryState: new Set(["seed"]),
      transfer(nodeId, state) {
        return nodeId === 0 ? new Set() : state;
      },
      join(left, right) {
        return new Set([...left, ...right]);
      },
      equal(left, right) {
        return (
          left.size === right.size &&
          [...left].every((value) => right.has(value))
        );
      },
    });

    expect([...stateAt(result.inStates, 1)]).toEqual([]);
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
        return (
          left.size === right.size &&
          [...left].every((value) => right.has(value))
        );
      },
    });

    expect(result.converged).toBe(true);
    expect([...stateAt(result.outStates, 2)].sort()).toEqual([0, 1, 2]);
  });

  it("reports non-convergence when the iteration budget is exhausted", () => {
    const result = solveMonotone({
      nodeIds: [0, 1],
      successors: new Map([
        [0, [{ to: 1 }]],
        [1, [{ to: 0 }]],
      ]),
      predecessors: new Map([
        [0, [{ from: 1 }]],
        [1, [{ from: 0 }]],
      ]),
      entryState: 0,
      transfer(nodeId, state) {
        return state + (nodeId === 0 ? 1 : 0);
      },
      join(left, right) {
        return left + right;
      },
      maxIterations: 2,
    });

    expect(result.converged).toBe(false);
    expect(result.iterations).toBe(2);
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
        return (
          left.size === right.size &&
          [...left].every((value) => right.has(value))
        );
      },
    });

    expect(result.converged).toBe(true);
    expect([...stateAt(result.inStates, 0)].sort()).toEqual([0, 1, 2]);
  });
});
