import { describe, expect, it } from "vitest";

import { compareOracles } from "./oracle.js";

describe("reference oracle error comparison", () => {
  it("rejects same-name errors with different messages", async () => {
    const result = await compareOracles("missingA", "missingB", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
    expect(result.ok).toBe(false);
  });

  it("matches equivalent parser failures across source positions", async () => {
    const result = await compareOracles("a +", "a +\n", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("match");
  });

  it("distinguishes parser failures with different reasons", async () => {
    const result = await compareOracles("a +", "1)", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
  });
});
