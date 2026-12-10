import { runFuzzing } from "@cj/restore/runtime-fuzz.js";
import { instrumentProgram } from "@cj/restore/runtime-instrument.js";
import { describe, expect, it } from "vitest";

const at: <T>(items: readonly T[], index: number) => T = (items, index) => {
  const item = items.at(index);

  if (item === undefined) {
    throw new RangeError(`missing index ${index}`);
  }

  return item;
};

const BRANCH_CODE =
  'function f(p){if(p){console.log("yes")}else{console.log("no")}}';

describe("bounded QuickJS feedback", () => {
  it("flips a branch direction from a single seed without changing inputs", async () => {
    const result = await runFuzzing(
      BRANCH_CODE,
      { cases: [{ id: "seed", targetName: "f", args: [true] }] },
      { seed: 1, maxCases: 8 }
    );

    const directions = result.coverage.uniqueDirections;
    const trueDirections = directions.filter((entry) =>
      entry.endsWith(":true")
    );
    const falseDirections = directions.filter((entry) =>
      entry.endsWith(":false")
    );

    expect(trueDirections).toHaveLength(1);
    expect(falseDirections).toHaveLength(1);
    expect(at(trueDirections, 0).split(":")[0]).toBe(
      at(falseDirections, 0).split(":")[0]
    );
    expect(result.feedback.generated).toBeGreaterThan(0);
    expect(result.feedback.uncovered).toHaveLength(0);
    expect(result.complete).toBe(true);
  });

  it("reports incomplete coverage when the probe budget is lowered", async () => {
    const result = await runFuzzing(
      BRANCH_CODE,
      { cases: [{ id: "seed", targetName: "f", args: [true] }] },
      { seed: 1, maxCases: 1 }
    );

    expect(result.cases).toHaveLength(1);
    expect(result.coverage.branchDirections).toBe(1);
    expect(result.feedback.budgetExhausted).toBe(true);
    expect(result.feedback.uncovered.length).toBeGreaterThan(0);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("runtime-fuzz-feedback-budget");
  });

  it("binds branch probes to source locations rather than collapsing on line", () => {
    const instrumented = instrumentProgram(BRANCH_CODE);
    const branches = instrumented.probeMap.filter(
      (probe) => probe.kind === "branch"
    );

    expect(branches).toHaveLength(1);
    expect(at(branches, 0).line).toBe(1);
    expect(at(branches, 0).column).toBeGreaterThan(0);
  });
});

describe("un-instrumented differential replay", () => {
  const original = 'function f(p){if(p===1){return "one"}return "two"}';
  const candidate = 'function f(p){if(p===1){return "one"}return "three"}';

  it("records the first divergence with a replayable input", async () => {
    const result = await runFuzzing(
      original,
      {
        cases: [
          { id: "one", targetName: "f", args: [1] },
          { id: "two", targetName: "f", args: [2] },
        ],
      },
      {
        seed: 1,
        maxCases: 2,
        candidateCode: candidate,
        feedback: false,
      }
    );

    expect(result.status).toBe("counterexample");
    expect(result.differential.runs).toBe(2);
    expect(result.differential.counterexamples).toHaveLength(1);

    const counterexample = at(result.differential.counterexamples, 0);
    const firstDifference = counterexample.firstDifference;

    if (!firstDifference) {
      throw new Error("expected a first difference");
    }

    expect(counterexample.input).toEqual({
      targetName: "f",
      args: [2],
      globals: {},
    });
    expect(firstDifference.field).toBe("value");
    expect(firstDifference.original).toBe("two");
    expect(firstDifference.candidate).toBe("three");
    expect(counterexample.original.sourceHash).not.toBe(
      counterexample.candidate.sourceHash
    );

    const replay = await runFuzzing(
      original,
      { cases: [{ id: "replay", ...counterexample.input }] },
      {
        seed: 1,
        maxCases: 1,
        candidateCode: candidate,
        feedback: false,
      }
    );

    expect(replay.differential.counterexamples).toHaveLength(1);
    expect(at(replay.differential.counterexamples, 0).input.args).toEqual([2]);
  });

  it("classifies a candidate timeout as incomplete, not as a rewrite counterexample", async () => {
    const result = await runFuzzing(
      original,
      { cases: [{ targetName: "f", args: [2] }] },
      {
        seed: 1,
        maxCases: 1,
        candidateCode: "function f(p){while(true){}}",
        feedback: false,
        limits: { timeoutMs: 50 },
      }
    );

    expect(result.differential.counterexamples).toHaveLength(0);
    expect(result.differential.incomplete).toBe(1);
    expect(result.differential.complete).toBe(false);
    expect(result.limitations).toContain(
      "runtime-fuzz-differential-incomplete"
    );
  });

  it("does not run differential replay without a candidate", async () => {
    const result = await runFuzzing(
      original,
      { cases: [{ targetName: "f", args: [1] }] },
      { seed: 1, maxCases: 1, feedback: false }
    );

    expect(result.differential.runs).toBe(0);
    expect(result.differential.counterexamples).toHaveLength(0);
  });
});
