import { rebuildBundle, restoreProgram } from "@cj/restore";
import type { RestoreOptions } from "@cj/restore/restore.js";
import { afterEach, describe, expect, it, vi } from "vitest";

type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type ForcedRestoreOptions = RestoreOptions & {
  __forceContractFailure?: string;
};

function withContractFailure(options: ForcedRestoreOptions) {
  return options;
}

function runtimeOf(result: RestoreResult) {
  const audit = result.audit;

  if (!("runtime" in audit)) {
    throw new Error("restore audit has no runtime view");
  }

  return audit.runtime;
}

function requireRuntime(result: RestoreResult) {
  const runtime = runtimeOf(result);

  if (runtime === null) {
    throw new Error("expected a verified runtime");
  }

  return runtime;
}

function requireRebuild(result: RestoreResult) {
  const rebuild = result.audit.rebuild;

  if (rebuild === null) {
    throw new Error("expected a rebuild view");
  }

  return rebuild;
}

function limitationsOf(result: RestoreResult) {
  const audit = result.audit;

  if (!("limitations" in audit)) {
    throw new Error("restore audit has no limitations");
  }

  return audit.limitations;
}

const INPUT = `(function () {
  var unused;
  0;
  if (false) { globalThis.__cj_restore_dead = 1; }
  return 7;
})();`;

describe("restoreProgram: rebuild + closed-runtime equivalence", () => {
  it("returns a verified restore with an equivalence audit", async () => {
    const result = await restoreProgram(INPUT);

    expect(result.audit.status).toBe("verified");
    expect(result.audit.tool).toBe("cj-restore");
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(requireRuntime(result).runtime).toBe("quickjs");
    expect(requireRuntime(result).seed).toBeTypeOf("number");
    expect(requireRebuild(result).status).toBe("verified");
    expect(result.audit.guarantees).toContain("behavioral-equivalence");
    expect(result.audit.guarantees).toContain("closed-runtime-determinism");
    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("unused");

    // SAFETY: the test writes an ad-hoc global marker to prove restore never
    // evaluates the input on the host.
    const globalWithDead = globalThis as typeof globalThis & {
      __cj_restore_dead?: unknown;
    };

    expect(globalWithDead.__cj_restore_dead).toBeUndefined();
  });

  it("verifies a no-change restore without executing it", async () => {
    const source = rebuildBundle("(function () { return 1; })();").code;
    const result = await restoreProgram(source, { replays: 1 });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence).toMatchObject({
      status: "skipped",
      reason: "no-candidate-changes",
    });
    expect(runtimeOf(result)).toBeNull();
    expect(result.audit.guarantees).toContain("no-change-identity");
    expect(result.audit.guarantees).not.toContain("behavioral-equivalence");
  });

  it("marks verification-disabled results as unverified", async () => {
    const result = await restoreProgram(INPUT, { verify: false });

    expect(result.audit.status).toBe("unverified");
    expect(result.audit.equivalence.status).toBe("skipped");
    expect(result.audit.equivalence).toMatchObject({
      reason: "verification-disabled",
    });
    expect(runtimeOf(result)).toBeNull();
    expect(result.audit.rejection?.code).toBe("verification-skipped");
    expect(result.audit.guarantees).toEqual([]);
  });

  it("reverts on a rebuild contract failure", async () => {
    const result = await restoreProgram(
      INPUT,
      withContractFailure({ __forceContractFailure: "moduleLinkage" })
    );

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.rejection?.check).toBe("moduleLinkage");
  });

  it("returns the candidate only with strict disabled", async () => {
    const result = await restoreProgram(
      INPUT,
      withContractFailure({
        strict: false,
        __forceContractFailure: "moduleLinkage",
      })
    );

    expect(result.audit.status).toBe("unverified");
    expect(result.code).not.toBe(INPUT);
    expect(result.audit.guarantees).toEqual([]);
  });

  it("is deterministic across calls", async () => {
    const first = await restoreProgram(INPUT, { replays: 1 });
    const second = await restoreProgram(INPUT, { replays: 1 });

    expect(second.code).toBe(first.code);
    expect(second.audit.inputHash).toBe(first.audit.inputHash);
    expect(second.audit.outputHash).toBe(first.audit.outputHash);

    const firstRuntime = requireRuntime(first);
    const secondRuntime = requireRuntime(second);

    expect(secondRuntime.configHash).toBe(firstRuntime.configHash);
    expect(secondRuntime.environmentHash).toBe(firstRuntime.environmentHash);
  });

  it("reverts when the closed runtime reports a behavior difference", async () => {
    const result = await restoreProgram(INPUT, {
      __forceEquivalence: "different",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.audit.rejection?.check).toBe("equivalence");
    expect(result.audit.rejection?.message).toMatch(/different/);
  });

  it("reverts when replay stability fails", async () => {
    const result = await restoreProgram(INPUT, {
      __forceEquivalence: "unstable",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.audit.rejection?.message).toMatch(/unstable/);
  });

  it("keeps unverified behavior-mismatch output only when strict is disabled", async () => {
    const result = await restoreProgram(INPUT, {
      strict: false,
      __forceEquivalence: "different",
    });

    expect(result.audit.status).toBe("unverified");
    expect(result.code).not.toBe(INPUT);
    expect(result.audit.guarantees).toEqual([]);
  });

  it("fails closed on unparseable input", async () => {
    const result = await restoreProgram("var = ;");

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe("var = ;");
    expect(result.audit.rejection).toMatchObject({
      code: "input-error",
      check: "parse",
    });
  });

  it("fails closed when a module cannot be executed in the closed runtime", async () => {
    const source = "export const value = 0x10;";
    const result = await restoreProgram(source);

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(source);
    expect(result.audit.equivalence).toMatchObject({
      status: "skipped",
      reason: "module-source-not-executable",
    });
    expect(result.audit.rejection?.check).toBe("equivalence");
    expect(requireRebuild(result).resolvedSourceType).toBe("module");
  });

  it("binds rebuild proof law ids into the audit", async () => {
    const result = await restoreProgram(INPUT, { replays: 1 });
    const rebuild = requireRebuild(result);
    const ids = rebuild.proofs.map((proof) => proof.id);

    expect(ids).toEqual([
      "pure-statement-removal",
      "dead-branch-fold",
      "dead-binding-removal",
    ]);
    expect(rebuild.proofs.flatMap((proof) => proof.laws)).toEqual([
      "L1a-effect-order",
      "L1b-effect-count",
      "L2a-branch-true",
      "L2b-branch-false",
      "L3-read-closure",
    ]);
  });

  it("does not execute the input on the host while restoring", async () => {
    const input =
      "(function () { globalThis.__cj_restore_host_probe = 1; return 1; })();";

    const result = await restoreProgram(input, { replays: 1 });

    expect(result.audit.status).toBe("verified");

    // SAFETY: the test writes an ad-hoc global marker to prove restore never
    // evaluates the input on the host.
    const globalWithProbe = globalThis as typeof globalThis & {
      __cj_restore_host_probe?: unknown;
    };

    expect(globalWithProbe.__cj_restore_host_probe).toBeUndefined();
  });

  it("reports array holes as observed", async () => {
    const result = await restoreProgram(
      "(function () { var unused; var a = [, 1]; return a.length; })();",
      { replays: 1 }
    );

    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(limitationsOf(result)).not.toContain("array-holes-not-preserved");
  });
});

describe("restoreProgram: test-only hooks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects both test hooks outside a test process", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "");

    await expect(
      restoreProgram(
        INPUT,
        withContractFailure({ __forceContractFailure: "moduleLinkage" })
      )
    ).rejects.toThrow(/test-only hook/);
    await expect(
      restoreProgram(INPUT, { __forceEquivalence: "different" })
    ).rejects.toThrow(/test-only hook/);
  });

  it("keeps both test hooks available inside the test process", async () => {
    const contract = await restoreProgram(
      INPUT,
      withContractFailure({ __forceContractFailure: "moduleLinkage" })
    );

    expect(contract.audit.status).toBe("reverted");
    expect(contract.audit.rejection?.check).toBe("moduleLinkage");

    const equivalence = await restoreProgram(INPUT, {
      __forceEquivalence: "different",
    });

    expect(equivalence.audit.status).toBe("reverted");
    expect(equivalence.audit.equivalence.status).toBe("different");
  });
});
