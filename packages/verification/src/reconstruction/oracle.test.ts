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

  it("rejects malformed expressions instead of treating parser failures as matches", async () => {
    const result = await compareOracles("a +", "a +\n", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
    expect(result.ok).toBe(false);
  });

  it("distinguishes parser failures with different reasons", async () => {
    const result = await compareOracles("a +", "1)", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
    expect(result.ok).toBe(false);
  });

  it("rejects matching evaluation errors for expressions", async () => {
    const result = await compareOracles("missing", "missing", {
      kind: "expression",
      env: {},
    });

    expect(result.reference.status).toBe("mismatch");
    expect(result.ok).toBe(false);
  });
});
