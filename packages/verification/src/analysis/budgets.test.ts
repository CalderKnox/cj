import { positiveInteger } from "@cj/core/shared/budgets.js";
import { describe, expect, it } from "vitest";

describe(positiveInteger, () => {
  it("accepts positive integer budgets", () => {
    expect(positiveInteger(3, 7)).toBe(3);
  });

  it("falls back for absent, non-integer, zero, and negative budgets", () => {
    expect(positiveInteger(undefined, 7)).toBe(7);
    expect(positiveInteger(1.5, 7)).toBe(7);
    expect(positiveInteger(0, 7)).toBe(7);
    expect(positiveInteger(-1, 7)).toBe(7);
  });
});
