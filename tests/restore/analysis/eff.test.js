import { describe, expect, it } from "vitest";

import {
  EFFECT_CATEGORIES,
  SEVERITY,
  rankOf,
  highest,
} from "../../../src/restore/analysis/eff.js";

describe("eff: closed effect lattice", () => {
  it("exposes the closed ordered category set", () => {
    expect(EFFECT_CATEGORIES).toEqual([
      "none",
      "read",
      "bind",
      "module",
      "call",
      "env",
      "write",
      "async",
      "control",
      "meta",
    ]);
    expect(new Set(EFFECT_CATEGORIES).size).toBe(10);
    expect([...SEVERITY.entries()]).toEqual(
      EFFECT_CATEGORIES.map((category, index) => [category, index])
    );
  });

  it("ranks categories and never throws on unknown input", () => {
    expect(rankOf("none")).toBe(0);
    expect(rankOf("meta")).toBe(9);
    expect(rankOf("bogus")).toBe(-1);
  });

  it("picks the highest category", () => {
    expect(highest(["none", "read"])).toBe("read");
    expect(highest(["read", "call", "env"])).toBe("env");
    expect(highest([])).toBe("none");
  });
});
