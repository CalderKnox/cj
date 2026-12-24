import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

describe("sandbox fixture guardrails", () => {
  it("returns fixture output and disposes the sandbox", async () => {
    let fixtureSandbox:
      | Parameters<Parameters<typeof withSandbox>[1]>[0]
      | undefined;

    await expect(
      withSandbox({ runtime: "quickjs" }, (sandbox) => {
        fixtureSandbox = sandbox;
        return 7;
      })
    ).resolves.toBe(7);

    if (!fixtureSandbox) {
      throw new Error("expected a fixture sandbox");
    }

    const refused = fixtureSandbox.evaluate("1");

    expect(refused.ok).toBe(false);
    expect(refused.error?.message).toMatch(/disposed/);
  });

  it("disposes the sandbox when the fixture throws", async () => {
    let fixtureSandbox:
      | Parameters<Parameters<typeof withSandbox>[1]>[0]
      | undefined;

    await expect(
      withSandbox({ runtime: "quickjs" }, (sandbox) => {
        fixtureSandbox = sandbox;
        throw new Error("fixture failure");
      })
    ).rejects.toThrow("fixture failure");

    if (!fixtureSandbox) {
      throw new Error("expected a fixture sandbox");
    }

    const refused = fixtureSandbox.evaluate("1");

    expect(refused.ok).toBe(false);
    expect(refused.error?.message).toMatch(/disposed/);
  });

  it("accepts decoded records and refuses other decoded values", () => {
    const record = { answer: 42 };

    expect(recordOf(record)).toBe(record);
    expect(() => recordOf([])).toThrow(/decoded record/);
    expect(() => recordOf(new Date(0))).toThrow(/decoded record/);
  });
});
