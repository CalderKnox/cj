import { rebuildBundle, restoreProgram } from "@cj/restore";
import { cleanBundle } from "@cj/restore/clean.js";
import type { CleanOptions } from "@cj/restore/clean.js";
import type { RestoreOptions } from "@cj/restore/restore.js";
import { afterEach, describe, expect, it, vi } from "vitest";

type CleanResult = Awaited<ReturnType<typeof cleanBundle>>;
type ForcedRestoreOptions = Omit<RestoreOptions, "__forceEquivalence"> & {
  __forceEquivalence?: string;
};

function withCleanFailure(
  options: CleanOptions & { __forceContractFailure?: string }
) {
  return options;
}

function forcedRestoreOptions(options: ForcedRestoreOptions) {
  // SAFETY: the test-only hook intentionally passes an unsupported forced
  // verdict so restoreProgram's runtime validation is exercised.
  return options as RestoreOptions;
}

function equivalenceOf(result: CleanResult) {
  const audit = result.audit;

  if (!("equivalence" in audit)) {
    throw new Error("clean audit has no equivalence view");
  }

  return audit.equivalence;
}

function runtimeOf(result: CleanResult) {
  const audit = result.audit;

  if (!("runtime" in audit)) {
    throw new Error("clean audit has no runtime view");
  }

  return audit.runtime;
}

function requireRuntime(result: CleanResult) {
  const runtime = runtimeOf(result);

  if (runtime === null) {
    throw new Error("expected a verified runtime");
  }

  return runtime;
}

function maybePrepare(result: CleanResult) {
  const audit = result.audit;

  return "prepare" in audit ? audit.prepare : undefined;
}

function prepareOf(result: CleanResult) {
  const prepare = maybePrepare(result);

  if (prepare === undefined) {
    throw new Error("clean audit has no prepare evidence");
  }

  return prepare;
}

function prepareEquivalenceOf(result: CleanResult) {
  const equivalence = prepareOf(result).equivalence;

  if (equivalence === undefined) {
    throw new Error("prepare evidence has no equivalence view");
  }

  return equivalence;
}

function lintOf(result: CleanResult) {
  const lint = result.audit.clean.lint;

  if (lint === undefined) {
    throw new Error("clean audit has no lint summary");
  }

  return lint;
}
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

describe("clean option overrides", () => {
  it("records decodeStrings as an override instead of throwing", async () => {
    const result = await cleanBundle(INPUT, {
      replays: 2,
      decodeStrings: true,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.clean.overrides).toContainEqual({
      option: "decodeStrings",
      requested: true,
      applied: false,
    });
  });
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
    expect(equivalenceOf(result).status).toBe("equivalent");
    expect(result.audit.guarantees).toContain("behavioral-equivalence");
    expect(result.audit.guarantees).toContain("replay-stability");
    expect(lintOf(result).status).toBe("pass");
    expect(lintOf(result).introduced).toEqual([]);
  });

  it("refuses to let the caller disable verification", async () => {
    const result = await cleanBundle(INPUT, {
      verify: false,
      strict: false,
      replays: 1,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.status).not.toBe("unverified");
    expect(equivalenceOf(result).status).toBe("equivalent");
    expect(runtimeOf(result)).not.toBeNull();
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
    expect(runtimeOf(result)).toBeNull();
    expect(equivalenceOf(result)).toMatchObject({
      status: "skipped",
      reason: "no-candidate-changes",
    });
    expect(result.audit.guarantees).toContain("no-change-identity");
    expect(result.audit.guarantees).not.toContain("behavioral-equivalence");
    expect(lintOf(result).status).toBe("pass");
  });

  it("is deterministic across calls", async () => {
    const first = await cleanBundle(INPUT, { replays: 2 });
    const second = await cleanBundle(INPUT, { replays: 2 });

    expect(second.audit.status).toBe(first.audit.status);
    expect(second.code).toBe(first.code);
    expect(second.audit.outputHash).toBe(first.audit.outputHash);

    const firstRuntime = requireRuntime(first);
    const secondRuntime = requireRuntime(second);

    expect(secondRuntime.configHash).toBe(firstRuntime.configHash);
  });

  it("throws TypeError for non-string input", async () => {
    for (const value of [123, null, undefined, {}, []]) {
      // SAFETY: the fixture deliberately passes non-string values so
      // cleanBundle's runtime TypeError guard is exercised.
      await expect(cleanBundle(value as never)).rejects.toThrow(TypeError);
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
    expect(equivalenceOf(result).status).toBe("different");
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
    expect(equivalenceOf(result).status).toBe("unstable");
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
    expect(equivalenceOf(result).status).toBe("inconclusive");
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
    expect(equivalenceOf(result).status).toBe("error");
    expect(result.audit.rejection).toMatchObject({
      code: "runtime-error",
      check: "equivalence",
    });
  });

  it("reverts when the rebuild contract fails", async () => {
    const result = await cleanBundle(
      INPUT,
      withCleanFailure({ __forceContractFailure: "moduleLinkage" })
    );

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.guarantees).toEqual([]);
    expect(result.audit.rejection?.check).toBe("moduleLinkage");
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
    expect(equivalenceOf(result)).toMatchObject({
      status: "skipped",
      reason: "module-source-not-executable",
    });
  });

  it("verifies an unchanged ES module via no-change-identity only", async () => {
    const source = rebuildBundle("export const value = 16;\n").code;
    const result = await cleanBundle(source);

    expect(result.audit.status).toBe("verified");
    expect(result.changed).toBe(false);
    expect(equivalenceOf(result)).toMatchObject({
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
      restoreProgram(
        INPUT,
        forcedRestoreOptions({ __forceEquivalence: "equivalent" })
      )
    ).rejects.toThrow(/different.*unstable/);
  });
});

describe("clean with sandbox pre-pass", () => {
  const SANDBOX_INPUT = `(function () {
    function dec(s, k) {
      var r = "";
      for (var i = 0; i < s.length; i++) {
        r += String.fromCharCode(s.charCodeAt(i) ^ k);
      }
      return r;
    }
    return dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
  })();`;

  it("verifies the sandbox pre-pass against the original input", async () => {
    const result = await cleanBundle(SANDBOX_INPUT, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 500 },
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.code).toContain('"hello"');
    expect(result.audit.clean).toMatchObject({
      preprocessing: "sandbox",
      prepareEquivalence: "required",
    });
    expect(prepareOf(result)).toMatchObject({
      tool: "cj-prepare",
      mode: "sandbox",
      status: "verified",
      changed: true,
    });
    expect(prepareEquivalenceOf(result).status).toBe("equivalent");
    expect(prepareOf(result).rounds).toBeGreaterThan(0);
    expect(prepareOf(result).converged).toBeTypeOf("boolean");

    const sandbox = prepareOf(result).sandbox;

    if (sandbox === null || sandbox === undefined) {
      throw new Error("expected sandbox prepare evidence");
    }

    expect(sandbox).toMatchObject({
      direct: { failed: 0 },
      replay: { refused: 0 },
      doubleRun: { mismatched: 0 },
    });
    expect(sandbox.doubleRun.agreed).toBeGreaterThanOrEqual(1);
    expect(sandbox.direct.executions).toBeGreaterThanOrEqual(2);
    expect(sandbox.limits.doubleRunDirect).toBe(true);
    expect(equivalenceOf(result).status).toBe("equivalent");
    expect(lintOf(result).status).toBe("pass");
  });

  it("records a skipped pre-pass when nothing changes", async () => {
    const first = await cleanBundle("(function () { return 1; })();", {
      sandbox: true,
    });
    const second = await cleanBundle(first.code, { sandbox: true });

    expect(second.audit.status).toBe("verified");
    expect(second.code).toBe(first.code);
    expect(prepareOf(second)).toMatchObject({
      status: "skipped",
      changed: false,
    });
  });

  it("does not run a pre-pass without the sandbox opt-in", async () => {
    const result = await cleanBundle(SANDBOX_INPUT, { replays: 2 });

    expect(maybePrepare(result)).toBeUndefined();
    expect(result.audit.clean.preprocessing).toBeUndefined();
  });

  it("is idempotent on already-decoded output", async () => {
    const first = await cleanBundle(SANDBOX_INPUT, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 500 },
    });
    const second = await cleanBundle(first.code, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 500 },
    });

    expect(second.audit.status).toBe("verified");
    expect(second.code).toBe(first.code);
    expect(prepareOf(second).changed).toBe(false);
  });
});

describe("clean sandbox fail-closed: cross-call decoder state", () => {
  it("reverts when per-call-site replay cannot reproduce shared decoder state", async () => {
    const code = `
      function dec(x) {
        dec.count = (dec.count || 0) + 1;
        return x + dec.count;
      }
      var a = dec(10);
      var b = dec(10);
      console.log(a, b);
    `;

    const result = await cleanBundle(code, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 500 },
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(code);
    expect(result.changed).toBe(false);
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "prepare-equivalence",
      stage: "prepare",
      equivalenceStatus: "different",
    });
    expect(prepareOf(result).status).toBe("failed");
    expect(prepareEquivalenceOf(result).status).toBe("different");
  });
});

describe("clean sandbox fail-closed: module sources", () => {
  it("rejects a sandbox-changed module even when both sides fail to execute", async () => {
    const code = `export const value = dec(0);
      function dec(i) { return ["x"][i]; }`;

    for (const sourceType of ["module", "unambiguous"] as const) {
      const result = await cleanBundle(code, {
        sandbox: true,
        sourceType,
        sandboxOptions: { timeoutMs: 500 },
      });

      expect(result.audit.status).toBe("reverted");
      expect(result.code).toBe(code);
      expect(result.audit.rejection).toMatchObject({
        code: "prepass-module-unverifiable",
        check: "prepare",
      });
    }
  });
});
