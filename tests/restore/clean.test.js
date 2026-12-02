import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanBundle } from "../../src/restore/clean.js";
import { rebuildBundle, restoreProgram } from "../../src/restore/index.js";

const INPUT = `(function () {
  var unused;
  0;
  if (false) { globalThis.__cj_clean_dead = 1; }
  return 7;
})();`;

const LOGGING_INPUT = `(function () {
  var unused;
  console.log("cj-clean-inconclusive");
  return 7;
})();`;

const NO_CHANGE_INPUT = rebuildBundle("(function () { return 1; })();").code;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("R3 clean mode requires verification", () => {
  it("verifies a dead-code sample and marks the audit as clean", async () => {
    const result = await cleanBundle(INPUT, { replays: 2 });

    expect(result.audit.status).toBe("verified");
    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("unused");
    expect(result.audit.mode).toBe("clean");
    expect(result.audit.clean).toMatchObject({
      profile: "strict",
      replays: 2,
      verification: "required",
      strict: true,
      overrides: [],
    });
    expect(result.audit.clean.replays).toBeGreaterThanOrEqual(2);
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(result.audit.guarantees).toContain("behavioral-equivalence");
    expect(result.audit.guarantees).toContain("replay-stability");
    expect(result.audit.clean.lint.status).toBe("pass");
    expect(result.audit.clean.lint.introduced).toEqual([]);
  });

  it("refuses to let the caller disable verification", async () => {
    const result = await cleanBundle(INPUT, {
      verify: false,
      strict: false,
      replays: 1,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.status).not.toBe("unverified");
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(result.audit.runtime).not.toBeNull();
    expect(result.audit.clean.replays).toBe(2);
    expect(result.audit.clean.overrides).toHaveLength(3);
    expect(result.audit.clean.overrides).toContainEqual({
      option: "strict",
      requested: false,
      applied: true,
    });
    expect(result.audit.clean.overrides).toContainEqual({
      option: "verify",
      requested: false,
      applied: true,
    });
    expect(result.audit.clean.overrides).toContainEqual({
      option: "replays",
      requested: 1,
      applied: 2,
    });
  });

  it("keeps a no-change candidate verified via no-change-identity only", async () => {
    const result = await cleanBundle(NO_CHANGE_INPUT);

    expect(result.audit.status).toBe("verified");
    expect(result.changed).toBe(false);
    expect(result.code).toBe(NO_CHANGE_INPUT);
    expect(result.audit.runtime).toBeNull();
    expect(result.audit.equivalence).toMatchObject({
      status: "skipped",
      reason: "no-candidate-changes",
    });
    expect(result.audit.guarantees).toContain("no-change-identity");
    expect(result.audit.guarantees).not.toContain("behavioral-equivalence");
    expect(result.audit.clean.lint.status).toBe("pass");
  });

  it("is deterministic across calls", async () => {
    const first = await cleanBundle(INPUT, { replays: 2 });
    const second = await cleanBundle(INPUT, { replays: 2 });

    expect(second.audit.status).toBe(first.audit.status);
    expect(second.code).toBe(first.code);
    expect(second.audit.outputHash).toBe(first.audit.outputHash);
    expect(second.audit.runtime.configHash).toBe(
      first.audit.runtime.configHash
    );
  });

  it("throws TypeError for non-string input", async () => {
    for (const value of [123, null, undefined, {}, []]) {
      await expect(cleanBundle(value)).rejects.toThrow(TypeError);
    }
  });
});

describe("R4 clean mode never treats an unproven verdict as equivalent", () => {
  it("reverts to the original input when equivalence is different", async () => {
    const result = await cleanBundle(INPUT, {
      __forceEquivalence: "different",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.outputHash).toBe(result.audit.inputHash);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.equivalence.status).toBe("different");
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "equivalence",
    });
  });

  it("reverts to the original input when replay stability fails", async () => {
    const result = await cleanBundle(INPUT, { __forceEquivalence: "unstable" });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.outputHash).toBe(result.audit.inputHash);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.equivalence.status).toBe("unstable");
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "equivalence",
    });
  });

  it("reverts when observations are truncated (inconclusive)", async () => {
    // maxLogEntries: 0 forces every guest log entry to be dropped, which the
    // closed runtime reports as a truncated observation.
    const result = await cleanBundle(LOGGING_INPUT, {
      limits: { maxLogEntries: 0 },
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(LOGGING_INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.outputHash).toBe(result.audit.inputHash);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.equivalence.status).toBe("inconclusive");
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "equivalence",
    });
  });

  it("reverts when the closed runtime raises an error", async () => {
    const result = await cleanBundle(INPUT, { clock: { mode: "real" } });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.equivalence.status).toBe("error");
    expect(result.audit.rejection).toMatchObject({
      code: "runtime-error",
      check: "equivalence",
    });
  });

  it("reverts when the rebuild contract fails", async () => {
    const result = await cleanBundle(INPUT, {
      __forceContractFailure: "moduleLinkage",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.rejection.check).toBe("moduleLinkage");
  });
});

describe("R5 module and runtime handling", () => {
  it("reverts a changing ES module with module-source-not-executable", async () => {
    const source = "export const value = 0x10;\n";
    const result = await cleanBundle(source);

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(source);
    expect(result.changed).toBe(false);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.equivalence).toMatchObject({
      status: "skipped",
      reason: "module-source-not-executable",
    });
  });

  it("verifies an unchanged ES module via no-change-identity only", async () => {
    const source = rebuildBundle("export const value = 16;\n").code;
    const result = await cleanBundle(source);

    expect(result.audit.status).toBe("verified");
    expect(result.changed).toBe(false);
    expect(result.audit.equivalence).toMatchObject({
      status: "skipped",
      reason: "no-candidate-changes",
    });
    expect(result.audit.guarantees).toContain("no-change-identity");
    expect(result.audit.guarantees).not.toContain("behavioral-equivalence");
  });

  it('rejects the "vm" runtime outright', async () => {
    await expect(cleanBundle(INPUT, { runtime: "vm" })).rejects.toThrow(
      /quickjs/
    );
  });
});

describe("§8 unparseable input fails closed", () => {
  it("reverts to the original source with a parse rejection", async () => {
    const result = await cleanBundle("var = ;");

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe("var = ;");
    expect(result.changed).toBe(false);
    expect(result.audit.outputHash).toBe(result.audit.inputHash);
    expect(result.audit.rejection).toMatchObject({ check: "parse" });
  });
});

describe("__forceEquivalence is a test-only hook", () => {
  it("is rejected outside a test process", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "");

    await expect(
      restoreProgram(INPUT, { __forceEquivalence: "different" })
    ).rejects.toThrow(/test-only/);
    await expect(
      cleanBundle(INPUT, { __forceEquivalence: "different" })
    ).rejects.toThrow(/test-only/);
  });

  it("rejects unknown forced verdicts even inside tests", async () => {
    await expect(
      restoreProgram(INPUT, { __forceEquivalence: "equivalent" })
    ).rejects.toThrow(/different.*unstable/);
  });
});
