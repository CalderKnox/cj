import {
  fixpointStopReason,
  positiveInteger,
  ROUND_BUDGETS,
} from "@cj/core/shared/budgets.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

describe(positiveInteger, () => {
  it("accepts positive integer budgets", () => {
    expect(positiveInteger(3, 7)).toBe(3);
    expect(positiveInteger(Number.MAX_SAFE_INTEGER, 7)).toBe(
      Number.MAX_SAFE_INTEGER
    );
  });

  it("falls back for absent, non-integer, zero, and negative budgets", () => {
    expect(positiveInteger(undefined, 7)).toBe(7);
    expect(positiveInteger(1.5, 7)).toBe(7);
    expect(positiveInteger(0, 7)).toBe(7);
    expect(positiveInteger(-1, 7)).toBe(7);
  });

  it("falls back for non-finite and unsafe-integer budgets", () => {
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_VALUE,
    ]) {
      expect(positiveInteger(value, 7)).toBe(7);
    }
  });

  it("matches the safe positive integer predicate for arbitrary numeric input", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer(),
          fc.constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            -0,
            1.5,
            Number.MAX_SAFE_INTEGER + 1
          )
        ),
        (value) => {
          const expected = Number.isSafeInteger(value) && value > 0 ? value : 7;

          expect(positiveInteger(value, 7)).toBe(expected);
        }
      ),
      { numRuns: 100, seed: 0x0b_d9_e7 }
    );
  });
});

describe(fixpointStopReason, () => {
  it("maps converged, cycle and exhausted outcomes deterministically", () => {
    expect(fixpointStopReason({ converged: true })).toBe("converged");
    expect(fixpointStopReason({ converged: true, cycle: true })).toBe(
      "converged"
    );
    expect(fixpointStopReason({ converged: false, cycle: true })).toBe("cycle");
    expect(fixpointStopReason({ converged: false })).toBe("max-rounds");
    expect(fixpointStopReason({ converged: false, cycle: false })).toBe(
      "max-rounds"
    );
  });
});

describe("round budgets", () => {
  it("is frozen and only contains positive safe integer budgets", () => {
    expect(Object.isFrozen(ROUND_BUDGETS)).toBe(true);

    for (const budget of Object.values(ROUND_BUDGETS)) {
      expect(Number.isSafeInteger(budget)).toBe(true);
      expect(budget).toBeGreaterThan(0);
    }
  });
});
