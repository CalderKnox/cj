/* oxlint-disable landmines/no-explicit-return-types, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-object-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions -- report tests construct malformed evidence fixtures and assert rejection */
import type { createSandbox } from "@cj/engine";
import { PROBE_SET_HASH } from "@cj/engine/verify/index.js";
import { describe, expect, it } from "vitest";

import { hashJson, sha256 } from "../vv/harness/stable.js";
import {
  UNSIGNED_INTEGRITY_NOTICE,
  assertValidEngineReport,
  computeOverallStatus,
  determinismStatus,
  differentialStatus,
  generateEngineEvidence,
  normalizeRuntimeResults,
  summarizeRuntimeReport,
  verifyEngineReport,
} from "./report.js";

type ProbeReport = ReturnType<typeof runProbesForType>;
type ProbeResult = ProbeReport["results"][number];

// SAFETY: only the return type of runProbes is needed without executing it.
function runProbesForType(): {
  runtime: string;
  configHash: string;
  environmentHash: string;
  probeSetHash: string;
  total: number;
  passed: number;
  failed: number;
  status: "pass" | "fail";
  durationMs: number;
  groups: Record<string, { total: number; passed: number; failed: number }>;
  results: {
    id: string;
    category: string;
    description: string;
    status: "pass" | "fail";
    expected: string;
    actual: string;
    valuesHash: string;
    reason: string | null;
    durationMs: number;
    truncated: boolean;
    timedOut: boolean;
    asyncError: string | null;
  }[];
  digest: string;
} {
  throw new Error("type helper");
}

const CONFIG_HASH = sha256("config");
const ENVIRONMENT_HASH = sha256("environment");
const FAKE_CONFIG_HASH = hashJson({
  config: {},
  limits: { timeoutMs: 1 },
});
const FAKE_SOURCE = "fake-environment-source";

function probe(
  id: string,
  category = "codec",
  overrides: Partial<ProbeResult> = {}
): ProbeResult {
  return {
    id,
    category,
    description: id,
    status: "pass",
    expected: "1",
    actual: "1",
    valuesHash: sha256(`values:${id}`),
    reason: null,
    durationMs: 1,
    truncated: false,
    timedOut: false,
    asyncError: null,
    ...overrides,
  };
}

function digestOf(results: readonly ProbeResult[]) {
  return hashJson(
    results.map(
      ({
        id,
        status,
        actual,
        reason,
        valuesHash,
        truncated,
        timedOut,
        asyncError,
      }) => ({
        id,
        status,
        actual,
        reason,
        valuesHash,
        truncated,
        timedOut,
        asyncError,
      })
    )
  );
}

function groupsOf(results: readonly ProbeResult[]) {
  const groups: Record<
    string,
    { total: number; passed: number; failed: number }
  > = {};

  for (const result of results) {
    const group = (groups[result.category] ??= {
      total: 0,
      passed: 0,
      failed: 0,
    });

    group.total++;

    if (result.status === "pass") {
      group.passed++;
    } else {
      group.failed++;
    }
  }

  return groups;
}

function rawReport({
  results = [probe("codec.one")],
  runtime = "quickjs" as const,
  configHash = CONFIG_HASH,
  environmentHash = ENVIRONMENT_HASH,
  probeSetHash = PROBE_SET_HASH,
}: {
  results?: ProbeResult[];
  runtime?: "quickjs" | "vm";
  configHash?: string;
  environmentHash?: string;
  probeSetHash?: string;
} = {}): ProbeReport {
  const passed = results.filter((entry) => entry.status === "pass").length;
  const failed = results.length - passed;

  return {
    runtime,
    configHash,
    environmentHash,
    probeSetHash,
    total: results.length,
    passed,
    failed,
    status: failed === 0 ? "pass" : "fail",
    durationMs: 1,
    groups: groupsOf(results),
    results,
    digest: digestOf(results),
  };
}

function cloneReport(report: ProbeReport) {
  return JSON.parse(JSON.stringify(report)) as ProbeReport;
}

function fakeSandbox(
  runtime: "quickjs" | "vm",
  dispose: () => Promise<void> = async () => {}
) {
  const sandbox = {
    runtime,
    config: {},
    limits: { timeoutMs: 1 },
    environmentHash: sha256(FAKE_SOURCE),
    configHash: FAKE_CONFIG_HASH,
    environmentSource: () => FAKE_SOURCE,
    dispose,
  };

  // SAFETY: generateEngineEvidence only reads these sandbox fields and the
  // injected runProbes stub never executes guest code on it.
  return sandbox as unknown as Awaited<ReturnType<typeof createSandbox>>;
}

function fakeReport(sandbox: { runtime: string }) {
  return rawReport({
    runtime: sandbox.runtime === "vm" ? "vm" : "quickjs",
    configHash: FAKE_CONFIG_HASH,
    environmentHash: sha256(FAKE_SOURCE),
  });
}

function recomputeDigest(document: Record<string, unknown>) {
  const body: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(document)) {
    if (key !== "digest") {
      body[key] = value;
    }
  }

  return hashJson(body);
}

function issueIds(document: unknown) {
  const verification = verifyEngineReport(document);

  return verification.issues.map((issue) => issue.id);
}

function deleteKey(record: object, key: string) {
  Reflect.deleteProperty(record, key);
}

function mutateDocument(
  document: Record<string, unknown>,
  mutate: (copy: Record<string, unknown>) => void
) {
  const copy = JSON.parse(JSON.stringify(document)) as Record<string, unknown>;

  mutate(copy);
  copy.digest = recomputeDigest(copy);

  return copy;
}

describe("engine probe report strict validation", () => {
  it("accepts a valid report and recomputes the probe digest", () => {
    const report = rawReport();
    const summary = summarizeRuntimeReport(report, {
      runtime: "quickjs",
      configHash: CONFIG_HASH,
      environmentHash: ENVIRONMENT_HASH,
      probeSetHash: PROBE_SET_HASH,
    });

    expect(summary.status).toBe("pass");
    expect(summary.digest).toBe(report.digest);
    expect(summary.sharedProbes).toBe(1);
    expect(summary.failures).toEqual([]);
    expect(normalizeRuntimeResults(report)).toHaveLength(1);
  });

  it("rejects a forged probe digest", () => {
    const forged = cloneReport(rawReport());

    forged.digest = sha256("forged digest");
    const summary = summarizeRuntimeReport(forged);

    expect(summary.status).toBe("fail");
    expect(summary.failures).toContainEqual(
      expect.objectContaining({ id: "digest" })
    );
  });

  it("rejects duplicate probe ids", () => {
    const report = rawReport({
      results: [probe("codec.one"), probe("codec.one")],
    });
    const summary = summarizeRuntimeReport(report);

    expect(summary.status).toBe("fail");
    expect(summary.failures).toContainEqual(
      expect.objectContaining({
        id: "codec.one",
        reason: expect.stringContaining("duplicate probe id"),
      })
    );
    expect(summary.sharedProbes).toBe(1);
  });

  it("rejects unknown and malformed report or probe fields", () => {
    const unknownReport = rawReport();

    Reflect.set(unknownReport, "skipped", ["vm"]);
    const unknownSummary = summarizeRuntimeReport(unknownReport);

    expect(unknownSummary.status).toBe("fail");
    expect(unknownSummary.failures).toContainEqual(
      expect.objectContaining({
        id: "report",
        reason: expect.stringContaining("unknown report field: skipped"),
      })
    );

    const unknownProbe = rawReport({
      results: [Object.assign(probe("codec.one"), { extra: "not-allowed" })],
    });
    const unknownProbeSummary = summarizeRuntimeReport(unknownProbe);

    expect(unknownProbeSummary.status).toBe("fail");
    expect(unknownProbeSummary.failures).toContainEqual(
      expect.objectContaining({
        id: "codec.one",
        reason: expect.stringContaining("unknown probe result field: extra"),
      })
    );

    const missingFields = rawReport({
      results: [
        probe("codec.one", "codec", { description: undefined as never }),
      ],
    });

    expect(summarizeRuntimeReport(missingFields).status).toBe("fail");
  });

  it("rejects non-sha256 hash fields and mismatched expected hashes", () => {
    for (const field of [
      "digest",
      "configHash",
      "environmentHash",
      "probeSetHash",
    ] as const) {
      const report = rawReport();
      const forged = cloneReport(report);

      Reflect.set(forged, field, "not-a-sha256");
      const summary = summarizeRuntimeReport(forged);

      expect(summary.status, field).toBe("fail");
      expect(summary.failures, field).toContainEqual(
        expect.objectContaining({ id: field })
      );
    }

    const report = rawReport();
    const mismatch = summarizeRuntimeReport(report, {
      configHash: sha256("other-config"),
      environmentHash: sha256("other-env"),
      probeSetHash: sha256("other-probe-set"),
    });

    expect(mismatch.status).toBe("fail");

    for (const id of ["configHash", "environmentHash", "probeSetHash"]) {
      expect(mismatch.failures).toContainEqual(expect.objectContaining({ id }));
    }

    const wrongRuntime = summarizeRuntimeReport(report, { runtime: "vm" });

    expect(wrongRuntime.status).toBe("fail");
    expect(wrongRuntime.failures).toContainEqual(
      expect.objectContaining({ id: "runtime" })
    );
  });

  it("rejects fractional, negative and malformed counts", () => {
    for (const [field, value] of [
      ["total", 1.5],
      ["total", -1],
      ["passed", 0.5],
      ["failed", -2],
      ["passed", 0],
    ] as const) {
      const report = rawReport();
      const forged = cloneReport(report);

      Reflect.set(forged, field, value);
      const summary = summarizeRuntimeReport(forged);

      expect(summary.status, `${field}=${value}`).toBe("fail");
      expect(summary.failures.length, `${field}=${value}`).toBeGreaterThan(0);
    }

    const malformed = JSON.parse(
      JSON.stringify(rawReport()).replace('"total":1', '"total":"1"')
    ) as ProbeReport;

    expect(summarizeRuntimeReport(malformed).status).toBe("fail");
  });

  it("rejects malformed shared counts and group counts", () => {
    const report = rawReport();
    const isolationOnly = summarizeRuntimeReport(
      rawReport({ results: [probe("isolation.one", "isolation")] })
    );

    expect(isolationOnly.status).toBe("fail");
    expect(isolationOnly.sharedProbes).toBe(0);
    expect(isolationOnly.failures).toContainEqual(
      expect.objectContaining({ id: "shared-probes" })
    );

    const badGroup = cloneReport(report);

    badGroup.groups.codec = { total: 2, passed: 1, failed: 0 };
    const summary = summarizeRuntimeReport(badGroup);

    expect(summary.status).toBe("fail");
    expect(summary.failures).toContainEqual(
      expect.objectContaining({ id: "groups" })
    );
  });

  it("rejects missing or inconsistent groups and failed proof obligations", () => {
    const report = rawReport();

    expect(summarizeRuntimeReport(report).status).toBe("pass");

    const missingGroups = cloneReport(report);

    Reflect.set(missingGroups, "groups", {});
    const missingSummary = summarizeRuntimeReport(missingGroups);

    expect(missingSummary.status).toBe("fail");
    expect(missingSummary.failures).toContainEqual(
      expect.objectContaining({ id: "groups" })
    );

    const garbageGroups = cloneReport(report);

    Reflect.set(garbageGroups, "groups", {
      codec: { total: 99, passed: 99, failed: 0 },
    });
    const garbageSummary = summarizeRuntimeReport(garbageGroups);

    expect(garbageSummary.status).toBe("fail");
    expect(garbageSummary.failures).toContainEqual(
      expect.objectContaining({ id: "groups" })
    );

    const extraGroups = cloneReport(report);

    Reflect.set(extraGroups, "groups", {
      codec: { total: 1, passed: 1, failed: 0 },
      dom: { total: 1, passed: 1, failed: 0 },
    });

    expect(summarizeRuntimeReport(extraGroups).status).toBe("fail");

    Reflect.set(report, "proofObligations", {
      status: "fail",
      obligations: [],
      issues: [{ id: "PO-1", detail: "missing probe" }],
    });
    const failedObligations = summarizeRuntimeReport(report);

    expect(failedObligations.status).toBe("fail");
    expect(failedObligations.failures).toContainEqual(
      expect.objectContaining({ id: "proofObligations" })
    );

    Reflect.set(report, "proofObligations", {
      status: "pass",
      obligations: [],
      issues: ["unexpected issue"],
    });

    expect(summarizeRuntimeReport(report).status).toBe("fail");
  });

  it("validates proof-obligation metadata emitted by the engine runner", () => {
    const report = rawReport();

    Reflect.set(report, "proofObligations", {
      status: "pass",
      obligations: [],
      issues: [],
    });

    expect(summarizeRuntimeReport(report).status).toBe("pass");

    Reflect.set(report, "proofObligations", {
      status: "pass",
      obligations: "nope",
      issues: [],
    });

    expect(summarizeRuntimeReport(report).status).toBe("fail");
  });
});

describe("engine determinism, differential and missing runtimes", () => {
  it("compares the normalized full result set, not only the probe digest", () => {
    const left = rawReport();
    const right = rawReport();

    expect(determinismStatus(left, right)).toBe("pass");

    const changedCategory = rawReport({
      results: [probe("codec.one", "dom")],
    });

    expect(changedCategory.digest).toBe(left.digest);
    expect(determinismStatus(left, changedCategory)).toBe("fail");

    const changedTiming = rawReport({
      results: [probe("codec.one", "codec", { description: "changed" })],
    });

    expect(determinismStatus(left, changedTiming)).toBe("fail");
  });

  it("compares exact shared probe id/category sets across runtimes", () => {
    const quickjs = rawReport({
      runtime: "quickjs",
      results: [
        probe("codec.one", "codec"),
        probe("isolation.only-quickjs", "isolation"),
      ],
    });
    const vm = rawReport({
      runtime: "vm",
      results: [
        probe("codec.one", "codec"),
        probe("isolation.only-vm", "isolation"),
      ],
    });

    expect(differentialStatus(quickjs, vm)).toBe("pass");

    const missingShared = rawReport({
      runtime: "vm",
      results: [probe("codec.two", "codec")],
    });

    expect(differentialStatus(quickjs, missingShared)).toBe("fail");

    const changedCategory = rawReport({
      runtime: "vm",
      results: [probe("codec.one", "dom")],
    });

    expect(differentialStatus(quickjs, changedCategory)).toBe("fail");

    const changedOutcome = rawReport({
      runtime: "vm",
      results: [probe("codec.one", "codec", { actual: "2" })],
    });

    expect(differentialStatus(quickjs, changedOutcome)).toBe("fail");
  });

  it("fails closed when a runtime is missing or marked as skipped", () => {
    const quickjs = summarizeRuntimeReport(rawReport());
    const vm = summarizeRuntimeReport(rawReport({ runtime: "vm" }));
    const base = {
      runtimes: { quickjs, vm },
      failures: [],
      determinism: "pass",
      differential: "pass",
      environment: "pass",
    };

    expect(computeOverallStatus(base)).toBe("pass");
    expect(
      computeOverallStatus({
        ...base,
        runtimes: { quickjs },
      })
    ).toBe("fail");
    expect(
      computeOverallStatus({
        ...base,
        runtimes: { quickjs: { ...quickjs, status: "fail" }, vm },
      })
    ).toBe("fail");
    expect(
      computeOverallStatus({
        ...base,
        runtimes: { quickjs, vm: undefined },
      })
    ).toBe("fail");
    expect(
      computeOverallStatus({
        ...base,
        determinism: "skipped",
      })
    ).toBe("fail");

    const fakeReportWithSkip = rawReport();

    Reflect.set(fakeReportWithSkip, "skipped", true);

    expect(summarizeRuntimeReport(fakeReportWithSkip).status).toBe("fail");
  });
});

function makeDeps(
  overrides: {
    create?: typeof createSandbox;
    probe?: (sandbox: { runtime: string }) => ProbeReport;
  } = {}
) {
  const create =
    overrides.create ??
    (async (options: { runtime?: string } = {}) =>
      fakeSandbox(options.runtime === "vm" ? "vm" : "quickjs"));

  const run =
    overrides.probe ?? ((sandbox: { runtime: string }) => fakeReport(sandbox));

  // SAFETY: the test double only needs the subset of sandbox members consumed
  // by generateEngineEvidence; runProbes is replaced with a stub.
  return {
    createSandbox: create as unknown as typeof createSandbox,
    runProbes:
      run as unknown as typeof import("@cj/engine/verify/index.js").runProbes,
    timeoutMs: 1,
  };
}

describe("engine evidence generation and standalone verifier", () => {
  it("generates verifiable evidence with unsigned consistency metadata", async () => {
    const result = await generateEngineEvidence(makeDeps());

    expect(result.status).toBe("pass");
    expect(verifyEngineReport(result.evidence).ok).toBe(true);
    expect(assertValidEngineReport(result.evidence)).toBe(result.evidence);

    const evidence = result.evidence as {
      digest: string;
      integrity: { signed: boolean; consistencyOnly: boolean; notice: string };
      failures: unknown[];
      determinism: string;
      differential: string;
      environment: string;
    };

    expect(evidence.failures).toEqual([]);
    expect(evidence.determinism).toBe("pass");
    expect(evidence.differential).toBe("pass");
    expect(evidence.environment).toBe("pass");
    expect(evidence.integrity.signed).toBe(false);
    expect(evidence.integrity.consistencyOnly).toBe(true);
    expect(evidence.integrity.notice).toContain(
      "does not defend against an attacker who can rewrite every file"
    );
    expect(UNSIGNED_INTEGRITY_NOTICE).toContain(
      "signatures or external provenance"
    );
    expect(evidence.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects null top-level hashes when an external anchor is supplied", async () => {
    const create = async () => {
      throw new Error("sandbox unavailable");
    };
    const result = await generateEngineEvidence(
      makeDeps({
        create: create as unknown as typeof createSandbox,
      })
    );
    const evidence = result.evidence as Record<string, unknown>;

    expect(result.status).toBe("fail");
    expect(evidence.probeSetHash).toBeNull();
    expect(evidence.environmentHash).toBeNull();
    expect(evidence.configHash).toBeNull();
    expect(verifyEngineReport(evidence).ok).toBe(true);

    const anchored = verifyEngineReport(evidence, {
      expectedProbeSetHash: PROBE_SET_HASH,
      expectedConfigHash: CONFIG_HASH,
      expectedEnvironmentHash: ENVIRONMENT_HASH,
    });

    expect(anchored.ok).toBe(false);
    expect(anchored.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "probeSetHash" }),
        expect.objectContaining({ id: "configHash" }),
        expect.objectContaining({ id: "environmentHash" }),
      ])
    );
  });

  it("generates verifiable evidence from real sandboxes", async () => {
    const result = await generateEngineEvidence();

    expect(result.status).toBe("pass");
    expect(verifyEngineReport(result.evidence).ok).toBe(true);
  }, 60_000);

  it("records sandbox creation failure structurally instead of crashing", async () => {
    const create = async (options: { runtime?: string } = {}) => {
      if (options.runtime === "vm") {
        throw new Error("vm sandbox exploded");
      }

      return fakeSandbox("quickjs");
    };
    const result = await generateEngineEvidence(
      makeDeps({
        // SAFETY: the mock has the same runtime option contract as createSandbox.
        create: create as unknown as typeof createSandbox,
      })
    );

    expect(result.status).toBe("fail");
    expect(
      (result.evidence as { failures: { runtime?: string; id: string }[] })
        .failures
    ).toContainEqual(
      expect.objectContaining({ runtime: "vm", id: "sandbox-creation" })
    );
    expect(verifyEngineReport(result.evidence).ok).toBe(true);
  });

  it("records repeat runtime creation failure structurally", async () => {
    let calls = 0;
    const create = async (options: { runtime?: string } = {}) => {
      calls++;

      if (calls === 3) {
        throw new Error("repeat exploded");
      }

      return fakeSandbox(options.runtime === "vm" ? "vm" : "quickjs");
    };
    const result = await generateEngineEvidence(
      makeDeps({
        // SAFETY: the mock has the same runtime option contract as createSandbox.
        create: create as unknown as typeof createSandbox,
      })
    );
    const evidence = result.evidence as {
      failures: { id: string }[];
      determinism: string;
      repetition: unknown;
    };

    expect(result.status).toBe("fail");
    expect(evidence.determinism).toBe("fail");
    expect(evidence.repetition).toBeNull();
    expect(evidence.failures).toContainEqual(
      expect.objectContaining({ id: "repeat-runtime-creation" })
    );
    expect(verifyEngineReport(result.evidence).ok).toBe(true);
  });

  it("records abnormal disposal as a structured failure", async () => {
    const create = async (options: { runtime?: string } = {}) =>
      fakeSandbox(options.runtime === "vm" ? "vm" : "quickjs", async () => {
        throw new Error("dispose failed");
      });
    const result = await generateEngineEvidence(
      makeDeps({
        // SAFETY: the mock has the same runtime option contract as createSandbox.
        create: create as unknown as typeof createSandbox,
      })
    );

    expect(result.status).toBe("fail");
    expect(
      (result.evidence as { failures: { id: string }[] }).failures
    ).toContainEqual(expect.objectContaining({ id: "sandbox-dispose" }));
    expect(verifyEngineReport(result.evidence).ok).toBe(true);
  });

  it("rejects payload mutation even when the top-level digest is recomputed", async () => {
    const result = await generateEngineEvidence(makeDeps());
    const base = result.evidence as Record<string, unknown>;

    const digestOnlyMutation = JSON.parse(JSON.stringify(base)) as Record<
      string,
      unknown
    >;

    digestOnlyMutation.status = "fail";
    const digestIssue = verifyEngineReport(digestOnlyMutation);

    expect(digestIssue.ok).toBe(false);
    expect(digestIssue.issues.map((issue) => issue.id)).toContain("digest");

    const innerMutation = mutateDocument(base, (copy) => {
      const runtimes = copy.runtimes as {
        quickjs: { passed: number; failed: number; status: string };
      };

      runtimes.quickjs.passed = 0;
      runtimes.quickjs.failed = 1;
      runtimes.quickjs.status = "pass";
    });
    const innerVerification = verifyEngineReport(innerMutation);

    expect(innerVerification.ok).toBe(false);
    expect(innerVerification.issues.map((issue) => issue.id)).toContain(
      "quickjs"
    );
    expect(() => assertValidEngineReport(innerMutation)).toThrow(
      /Invalid engine report/
    );
  });

  it("rejects forged digest, determinism, environment, unknown fields and missing runtimes", async () => {
    const result = await generateEngineEvidence(makeDeps());
    const base = result.evidence as Record<string, unknown>;

    const forgedDigest = JSON.parse(JSON.stringify(base)) as Record<
      string,
      unknown
    >;

    forgedDigest.digest = sha256("forged");

    expect(issueIds(forgedDigest)).toContain("digest");

    const forgedDeterminism = mutateDocument(base, (copy) => {
      const repetition = copy.repetition as { digest: string };

      repetition.digest = sha256("changed repetition");
    });

    expect(issueIds(forgedDeterminism)).toContain("determinism");

    const forgedEnvironment = mutateDocument(base, (copy) => {
      const runtimes = copy.runtimes as {
        vm: { environmentHash: string };
      };

      runtimes.vm.environmentHash = sha256("other environment");
    });

    expect(issueIds(forgedEnvironment)).toContain("environment");

    const unknownField = mutateDocument(base, (copy) => {
      copy.unexpected = true;
    });

    expect(issueIds(unknownField)).toContain("report");

    const missingRuntime = mutateDocument(base, (copy) => {
      const runtimes = copy.runtimes as Record<string, unknown>;

      deleteKey(runtimes, "vm");
    });
    const missingIssues = issueIds(missingRuntime);

    expect(missingIssues).toContain("status");
    expect(missingIssues).toContain("differential");

    const missingRepetition = mutateDocument(base, (copy) => {
      deleteKey(copy, "repetition");
    });

    expect(issueIds(missingRepetition)).toContain("determinism");
    expect(verifyEngineReport(missingRepetition).ok).toBe(false);

    const malformedIntegrity = mutateDocument(base, (copy) => {
      const integrity = copy.integrity as { signed: boolean };

      integrity.signed = true;
    });

    expect(issueIds(malformedIntegrity)).toContain("integrity");
  });
});
