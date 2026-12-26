/* oxlint-disable landmines/no-explicit-return-types -- test fixtures pin explicit evidence shapes */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import { afterAll, describe, expect, it } from "vitest";

import {
  DEFAULT_CONFIG,
  loadConfig,
  mergeConfig,
  validateConfig,
} from "./config.js";
import {
  captureEnvKeys,
  createTempWorkspace,
  evaluateCleanupEvidence,
  restoreEnvKeys,
  runDiagnosticWithRetries,
  runRepeatedConcurrently,
  withEnvOverrides,
  withTempWorkspace,
} from "./harness/cleanup.js";
import { createAnalyzer } from "./harness/static-analysis.js";
import { createTransformCache } from "./harness/transform.js";
import { runLaneSet } from "./lanes.js";
import type { LaneResult, LaneTelemetry } from "./lanes.js";
import {
  evaluateMutationKillRate,
  formatMutationKillRateReport,
  summarizeMutationKillRate,
} from "./mutations/harness.js";
import type {
  ClassifiedRun,
  MutationVerificationResult,
} from "./mutations/harness.js";
import {
  evaluatePeriodicMutationRun,
  isPeriodicMutationDue,
  PERIODIC_MUTATION_POLICY,
} from "./mutations/periodic.js";
import {
  checkCoverageEvidence,
  CRITICAL_COVERAGE_THRESHOLDS,
  discoverPackageSourceInventory,
  evaluateCoverageEvidence,
  evaluateVitestCoverageConfig,
  isCoverageProviderInstalled,
  parseCoverageReport,
} from "./test-lanes/coverage.js";
import {
  resolveSeedMatrix,
  saveFailureArtifact,
  shrinkProgram,
} from "./test-lanes/failure-evidence.js";
import { fuzzLane } from "./test-lanes/fuzz.js";
import { compareBehavior } from "./test-lanes/helpers.js";
import type { TestLaneContext } from "./test-lanes/helpers.js";
import { matchesExpected, propertyLane } from "./test-lanes/property.js";
import {
  evaluateP1dReports,
  FAST_SMOKE_TEST_FILES,
  formatTierReport,
  getTierDefinition,
  isTestTier,
  P1D_REPORT_SCHEMA_VERSION,
  resolveTierPlan,
  selectChangedTestFiles,
  TEST_TIERS,
  TEST_TIER_DEFINITIONS,
  validateTierRun,
} from "./test-lanes/tiers.js";
import type { TierPlan, TierReport } from "./test-lanes/tiers.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-p1d-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);
  return dir;
}

function metric(covered: number, total: number): JsonObject {
  return {
    covered,
    total,
    pct: total === 0 ? 100 : (covered / total) * 100,
  };
}

function coverageEntry(): JsonObject {
  return {
    lines: metric(100, 100),
    branches: metric(100, 100),
    functions: metric(100, 100),
    statements: metric(100, 100),
  };
}

function zeroCoverageEntry(): JsonObject {
  return {
    lines: metric(0, 0),
    branches: metric(0, 0),
    functions: metric(0, 0),
    statements: metric(0, 0),
  };
}

function coverageEntryWithLowMetric(metricName: string): JsonObject {
  return {
    lines: metricName === "lines" ? metric(0, 100) : metric(100, 100),
    branches: metricName === "branches" ? metric(0, 100) : metric(100, 100),
    functions: metricName === "functions" ? metric(0, 100) : metric(100, 100),
    statements: metricName === "statements" ? metric(0, 100) : metric(100, 100),
  };
}

function defaultSourceInventory() {
  const inventory: Record<string, string[]> = {};

  for (const entry of CRITICAL_COVERAGE_THRESHOLDS) {
    inventory[entry.package] = [`${entry.prefix}sample.ts`];
  }

  return inventory satisfies Record<string, string[]>;
}

function metricCounts(entry: JsonObject, metricName: string) {
  const value = entry[metricName];

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`fixture metric ${metricName} missing`);
  }

  // SAFETY: the prior guard established a plain JSON object record.
  const record = value as JsonObject;
  const covered = record.covered;
  const total = record.total;

  if (typeof covered !== "number" || typeof total !== "number") {
    throw new Error(`fixture metric ${metricName} malformed`);
  }

  return { covered, total };
}

function coverageSummaryFixture(
  lowPackage?: string,
  lowMetric?: string,
  inventory: Readonly<
    Record<string, readonly string[]>
  > = defaultSourceInventory()
): JsonObject {
  const totals = {
    lines: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    statements: { covered: 0, total: 0 },
  };
  const entries: JsonObject = {};

  for (const entry of CRITICAL_COVERAGE_THRESHOLDS) {
    for (const file of inventory[entry.package] ?? []) {
      const counts =
        entry.package === lowPackage && lowMetric
          ? coverageEntryWithLowMetric(lowMetric)
          : coverageEntry();

      entries[file] = counts;

      for (const metricName of [
        "lines",
        "branches",
        "functions",
        "statements",
      ] as const) {
        const pair = metricCounts(counts, metricName);

        totals[metricName].covered += pair.covered;
        totals[metricName].total += pair.total;
      }
    }
  }

  return {
    total: {
      lines: metric(totals.lines.covered, totals.lines.total),
      branches: metric(totals.branches.covered, totals.branches.total),
      functions: metric(totals.functions.covered, totals.functions.total),
      statements: metric(totals.statements.covered, totals.statements.total),
    },
    ...entries,
  };
}

function writeSourceInventory(
  cwd: string,
  inventory: Readonly<
    Record<string, readonly string[]>
  > = defaultSourceInventory()
) {
  for (const files of Object.values(inventory)) {
    for (const file of files) {
      const absolute = path.join(cwd, file);

      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "export const value = 1;\n");
    }
  }
}

describe("coverage evidence gate", () => {
  it("accepts complete V8/Istanbul evidence above every per-package threshold", () => {
    expect(
      evaluateCoverageEvidence({
        provider: "v8",
        report: coverageSummaryFixture(),
        sourceInventory: defaultSourceInventory(),
      })
    ).toEqual([]);
    expect(
      evaluateCoverageEvidence({
        provider: "istanbul",
        report: coverageSummaryFixture(),
        sourceInventory: defaultSourceInventory(),
      })
    ).toEqual([]);
  });

  it("rejects a branch gap in one package even when the global total is 100%", () => {
    const engine = CRITICAL_COVERAGE_THRESHOLDS.find(
      (entry) => entry.package === "engine"
    );

    if (!engine) {
      throw new Error("engine coverage policy missing");
    }

    const findings = evaluateCoverageEvidence({
      provider: "v8",
      report: coverageSummaryFixture("engine", "branches"),
      sourceInventory: defaultSourceInventory(),
    });

    expect(findings).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "coverage-threshold",
        file: "packages/engine/src/",
        expected: engine.thresholds.branches,
        actual: 0,
        evidence: expect.objectContaining({
          package: "engine",
          metric: "branches",
          covered: 0,
          total: 100,
        }),
      }),
    ]);
  });

  it("fails closed on missing, unsupported, malformed and empty evidence", () => {
    expect(evaluateCoverageEvidence({ provider: "v8", report: null })).toEqual([
      expect.objectContaining({ code: "coverage-evidence-missing" }),
    ]);
    expect(
      evaluateCoverageEvidence({
        provider: "text-summary",
        report: coverageSummaryFixture(),
      })
    ).toEqual([
      expect.objectContaining({
        code: "coverage-provider-unsupported",
      }),
    ]);

    const empty = evaluateCoverageEvidence({
      provider: "v8",
      report: {
        total: zeroCoverageEntry(),
      },
      sourceInventory: defaultSourceInventory(),
    });

    expect(empty).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "coverage-evidence-empty" }),
        expect.objectContaining({ code: "coverage-package-missing" }),
      ])
    );

    const malformedEntry = coverageEntry();
    malformedEntry.branches = metric(5, 2);
    const malformed = evaluateCoverageEvidence({
      provider: "v8",
      report: {
        total: zeroCoverageEntry(),
        "packages/core/src/a.ts": malformedEntry,
      },
    });

    expect(malformed).toEqual([
      expect.objectContaining({ code: "coverage-evidence-invalid" }),
    ]);
  });

  it("requires inventory, rejects partial manifests, forged files, duplicates and tampered totals", () => {
    const inventory = defaultSourceInventory();
    const missingInventory = evaluateCoverageEvidence({
      provider: "v8",
      report: coverageSummaryFixture(),
    });

    expect(missingInventory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "coverage-inventory-missing" }),
      ])
    );

    const partialInventory = {
      ...inventory,
      engine: [...(inventory.engine ?? []), "packages/engine/src/extra.ts"],
    };
    const partial = evaluateCoverageEvidence({
      provider: "v8",
      report: coverageSummaryFixture(),
      sourceInventory: partialInventory,
    });

    expect(partial).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-file-missing",
          file: "packages/engine/src/extra.ts",
        }),
      ])
    );

    const forgedInventory = {
      ...inventory,
      core: [...(inventory.core ?? []), "packages/core/src/forged.ts"],
    };
    const forged = evaluateCoverageEvidence({
      provider: "v8",
      report: coverageSummaryFixture(undefined, undefined, forgedInventory),
      sourceInventory: inventory,
    });

    expect(forged).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-file-unlisted",
          file: "packages/core/src/forged.ts",
        }),
      ])
    );

    const duplicateReport = coverageSummaryFixture();
    const coreFile = "packages/core/src/sample.ts";
    duplicateReport[`/repo/${coreFile}`] = zeroCoverageEntry();
    const duplicate = evaluateCoverageEvidence({
      provider: "v8",
      report: duplicateReport,
      sourceInventory: inventory,
    });

    expect(duplicate).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-evidence-duplicate",
          file: coreFile,
        }),
      ])
    );

    const tamperedPctReport = coverageSummaryFixture();
    const tamperedEntry = coverageEntry();
    tamperedEntry.lines = {
      covered: 100,
      total: 100,
      pct: 75,
    };
    tamperedPctReport["packages/core/src/sample.ts"] = tamperedEntry;
    const tamperedPct = evaluateCoverageEvidence({
      provider: "v8",
      report: tamperedPctReport,
      sourceInventory: inventory,
    });

    expect(tamperedPct).toEqual([
      expect.objectContaining({ code: "coverage-evidence-invalid" }),
    ]);

    const tamperedTotal = coverageSummaryFixture();
    tamperedTotal.total = coverageEntry();
    const totalFindings = evaluateCoverageEvidence({
      provider: "v8",
      report: tamperedTotal,
      sourceInventory: inventory,
    });

    expect(totalFindings).toEqual([
      expect.objectContaining({ code: "coverage-evidence-invalid" }),
    ]);

    const realInventory = discoverPackageSourceInventory(
      process.cwd(),
      CRITICAL_COVERAGE_THRESHOLDS
    );
    const oneFilePerPackage = evaluateCoverageEvidence({
      provider: "v8",
      report: coverageSummaryFixture(undefined, undefined, realInventory),
      sourceInventory: realInventory,
    });

    expect(oneFilePerPackage).toEqual([]);
  });

  it("rejects a one-file-per-package 100% summary against the actual full source manifest", () => {
    const realInventory = discoverPackageSourceInventory(
      process.cwd(),
      CRITICAL_COVERAGE_THRESHOLDS
    );
    const findings = evaluateCoverageEvidence({
      provider: "v8",
      report: coverageSummaryFixture(),
      sourceInventory: realInventory,
    });

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "coverage-file-missing" }),
      ])
    );
    expect(
      findings.some(
        (finding) =>
          finding.code === "coverage-file-missing" &&
          finding.file === "packages/core/src/index.ts"
      )
    ).toBe(true);
  });

  it("parses Istanbul coverage-final.json shape with derived line counts", () => {
    const raw: JsonObject = {
      "packages/core/src/a.ts": {
        statementMap: {
          "0": { start: { line: 1, column: 0 }, end: { line: 2, column: 0 } },
          "1": { start: { line: 3, column: 0 }, end: { line: 3, column: 1 } },
        },
        s: { "0": 1, "1": 0 },
        f: { "0": 2 },
        b: { "0": [1, 0, 1] },
      },
    };
    const parsed = parseCoverageReport(raw, "istanbul");

    expect(parsed.kind).toBe("final");
    expect(parsed.files["packages/core/src/a.ts"]?.lines).toEqual({
      covered: 2,
      total: 3,
    });

    const findings = evaluateCoverageEvidence(
      {
        provider: "istanbul",
        report: raw,
        sourceInventory: { core: ["packages/core/src/a.ts"] },
      },
      [
        {
          package: "core",
          prefix: "packages/core/src/",
          thresholds: {
            lines: 60,
            branches: 60,
            functions: 100,
            statements: 50,
          },
          rationale: "final-format fixture",
        },
      ]
    );

    expect(findings).toEqual([]);
  });

  it("reads coverage evidence from disk and reports missing/invalid files", () => {
    const cwd = makeTempDir();

    expect(checkCoverageEvidence(cwd).findings).toEqual([
      expect.objectContaining({ code: "coverage-evidence-missing" }),
    ]);

    const reportDir = path.join(cwd, "coverage");
    fs.mkdirSync(reportDir, { recursive: true });
    writeSourceInventory(cwd);
    fs.writeFileSync(
      path.join(reportDir, "coverage-summary.json"),
      JSON.stringify(coverageSummaryFixture())
    );

    const ok = checkCoverageEvidence(cwd);

    expect(ok.ok).toBe(true);
    expect(ok.kind).toBe("summary");
    expect(ok.provider).toBe("v8");
    expect(ok.evidencePath).toBe(path.join(reportDir, "coverage-summary.json"));

    fs.writeFileSync(
      path.join(cwd, "packages/core/src/extra.ts"),
      "export const extra = 1;\n"
    );
    const partial = checkCoverageEvidence(cwd);

    expect(partial.ok).toBe(false);
    expect(partial.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-file-missing",
          file: "packages/core/src/extra.ts",
        }),
      ])
    );

    fs.writeFileSync(path.join(reportDir, "coverage-summary.json"), "{bad");

    expect(checkCoverageEvidence(cwd).findings).toEqual([
      expect.objectContaining({ code: "coverage-evidence-invalid" }),
    ]);
  });

  it("detects the coverage provider package without assuming installation", () => {
    const cwd = makeTempDir();

    expect(isCoverageProviderInstalled(cwd)).toBe(false);

    const providerDir = path.join(
      cwd,
      "node_modules",
      "@vitest",
      "coverage-v8"
    );
    fs.mkdirSync(providerDir, { recursive: true });
    fs.writeFileSync(
      path.join(providerDir, "package.json"),
      '{"name":"@vitest/coverage-v8","version":"0.0.0-test"}'
    );

    expect(isCoverageProviderInstalled(cwd)).toBe(true);
  });

  it("keeps vitest.config.ts structurally aligned with the per-package policy", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "vitest.config.ts"),
      "utf-8"
    );

    expect(evaluateVitestCoverageConfig(source)).toEqual([]);

    const engineGlob = "packages/engine/src/**/*.ts";
    const lowered = source.replace(
      /("packages\/engine\/src\/\*\*\/\*\.ts":\s*\{[\s\S]*?branches:\s*)75/u,
      "$174"
    );

    expect(lowered).not.toBe(source);

    const loweredFindings = evaluateVitestCoverageConfig(lowered);

    expect(loweredFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-config-threshold-mismatch",
          file: engineGlob,
          expected: 75,
          actual: 74,
          evidence: {
            glob: engineGlob,
            metric: "branches",
            expected: 75,
            actual: 74,
          },
        }),
      ])
    );

    const missingInclude = source.replace(
      '        "packages/cj/src/**/*.ts",\n',
      ""
    );

    expect(missingInclude).not.toBe(source);
    expect(evaluateVitestCoverageConfig(missingInclude)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-config-include-missing",
          file: "packages/cj/src/**/*.ts",
        }),
      ])
    );

    const duplicateThreshold = source.replace(
      /("packages\/core\/src\/\*\*\/\*\.ts":\s*\{[^}]*\},)/u,
      '$1\n        "packages/core/src/**/*.ts": { lines: 85, branches: 75, functions: 85, statements: 85 },'
    );

    expect(duplicateThreshold).not.toBe(source);
    expect(evaluateVitestCoverageConfig(duplicateThreshold)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "coverage-config-threshold-duplicate",
          file: "packages/core/src/**/*.ts",
        }),
      ])
    );
  });

  it("rejects prototype-named coverage entries without polluting prototypes", () => {
    for (const forbidden of ["__proto__", "constructor", "prototype"]) {
      const summary: JsonObject = JSON.parse(
        `{"total":${JSON.stringify(coverageEntry())},${JSON.stringify(forbidden)}:{"polluted":true}}`
      );

      expect(Object.hasOwn(summary, forbidden)).toBe(true);
      expect(() => parseCoverageReport(summary, "v8"), forbidden).toThrow(
        new RegExp(`forbidden key: ${forbidden}`, "u")
      );
      expect(
        evaluateCoverageEvidence({
          provider: "v8",
          report: summary,
          sourceInventory: defaultSourceInventory(),
        }),
        forbidden
      ).toEqual([
        expect.objectContaining({
          code: "coverage-evidence-invalid",
          message: expect.stringContaining(forbidden),
        }),
      ]);
    }

    const finalReport: JsonObject = JSON.parse(
      `{"__proto__":{"statementMap":{},"s":{},"f":{},"b":{}}}`
    );

    expect(Object.hasOwn(finalReport, "__proto__")).toBe(true);
    expect(() => parseCoverageReport(finalReport, "istanbul")).toThrow(
      /forbidden key: __proto__/u
    );

    const normalizedSummary: JsonObject = JSON.parse(
      `{"total":${JSON.stringify(coverageEntry())},"./__proto__":{"polluted":true}}`
    );

    expect(() => parseCoverageReport(normalizedSummary, "v8")).toThrow(
      /forbidden key: __proto__/u
    );
    expect(
      Object.getOwnPropertyDescriptor(Object.prototype, "polluted")
    ).toBeUndefined();
  });
});

describe("config seed matrix and mutation thresholds", () => {
  it("validates seed matrices and mutation thresholds", () => {
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          test: { fuzz: { seedMatrix: [-1] } },
        })
      )
    ).toThrow("must be a non-negative integer");
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          test: { fuzz: { seedMatrix: [1, 1] } },
        })
      )
    ).toThrow("duplicate seeds");
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          test: { property: { seedMatrix: [1.5] } },
        })
      )
    ).toThrow("must be a non-negative integer");
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          test: { mutation: { minKillRate: 2 } },
        })
      )
    ).toThrow("between 0 and 1");
    expect(() =>
      validateConfig(
        mergeConfig(DEFAULT_CONFIG, {
          test: { mutation: { periodicIntervalDays: 0 } },
        })
      )
    ).toThrow("integer >= 1");

    const { config } = loadConfig({ cwd: process.cwd() });

    expect(config.test.fuzz.seedMatrix).toEqual([]);
    expect(config.test.property.seedMatrix).toEqual([]);
    expect(config.test.mutation.minKillRate).toBe(1);
    expect(config.test.mutation.periodicIntervalDays).toBe(7);
  });
});

function laneContext(
  config: TestLaneContext["config"],
  options: {
    cwd?: string;
    deobfuscate?: (code: string) => Promise<string>;
  } = {}
): TestLaneContext {
  return {
    config,
    cases: [],
    transforms: createTransformCache({
      deobfuscateAsync: options.deobfuscate ?? (async (code) => code),
    }),
    analyze: createAnalyzer(),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  };
}

describe("tier planning and telemetry", () => {
  const discovered = [
    "packages/verification/src/a.test.ts",
    "packages/verification/src/b.test.ts",
  ];

  it("resolves all four tiers and keeps lane sets non-empty", () => {
    expect(TEST_TIERS).toEqual([
      "fast-smoke",
      "changed-file",
      "full-vv",
      "nightly-real-corpus",
    ]);
    expect(TEST_TIER_DEFINITIONS).toHaveLength(4);

    for (const tier of TEST_TIERS) {
      expect(isTestTier(tier)).toBe(true);
      expect(getTierDefinition(tier)).not.toBeNull();
    }

    expect(getTierDefinition("nope")).toBeNull();
    expect(isTestTier("nope")).toBe(false);

    const smoke = resolveTierPlan({ tier: "fast-smoke" });
    const changed = resolveTierPlan({
      tier: "changed-file",
      changedFiles: ["packages/verification/src/a.ts"],
      discoveredTestFiles: discovered,
    });
    const full = resolveTierPlan({
      tier: "full-vv",
      discoveredTestFiles: discovered,
    });
    const nightly = resolveTierPlan({
      tier: "nightly-real-corpus",
      discoveredTestFiles: discovered,
    });

    expect(smoke.ok).toBe(true);
    expect(smoke.testFiles).toEqual([...FAST_SMOKE_TEST_FILES]);
    expect(changed.ok).toBe(true);
    expect(changed.testFiles).toEqual(["packages/verification/src/a.test.ts"]);
    expect(changed.coverageRequired).toBe(true);
    expect(full.ok).toBe(true);
    expect(full.lanes).toHaveLength(12);
    expect(full.testFiles).toEqual(discovered);
    expect(nightly.realCorpus).toBe(true);
    expect(nightly.nightly).toBe(true);
    expect(smoke.coverageRequired).toBe(false);
  });

  it("rejects unknown tiers, empty selections and unmapped changes", () => {
    expect(
      resolveTierPlan({ tier: "nope", discoveredTestFiles: discovered })
        .findings
    ).toEqual([expect.objectContaining({ code: "tier-unknown" })]);

    expect(
      resolveTierPlan({
        tier: "changed-file",
        changedFiles: [],
        discoveredTestFiles: discovered,
      }).findings
    ).toEqual([expect.objectContaining({ code: "tier-empty-changed-files" })]);

    expect(
      resolveTierPlan({
        tier: "changed-file",
        changedFiles: ["docs/readme.md"],
        discoveredTestFiles: discovered,
      }).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-no-changed-tests" }),
      ])
    );

    expect(
      resolveTierPlan({ tier: "full-vv", discoveredTestFiles: [] }).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-empty-test-selection" }),
      ])
    );
  });

  it("selects changed tests only by normalized discovery path", () => {
    const test = "packages/verification/src/vv/target.test.ts";
    const alias = " .\\packages\\verification\\src\\vv\\target.test.ts ";
    const files = [` ./${test} `, test, "other/target.test.ts"];

    expect(selectChangedTestFiles([alias, test], files)).toEqual([test]);
    expect(selectChangedTestFiles(["missing/target.test.ts"], files)).toEqual(
      []
    );
  });

  it("rejects malformed helper inventories instead of returning partial candidates", () => {
    const test = "packages/verification/src/vv/target.test.ts";
    const validChanges = ["packages/verification/src/vv/target.ts"];
    const invalidChanges = [...validChanges, "../outside.ts"];
    const validTests = [test];
    const invalidTests = [...validTests, "../outside.test.ts"];

    expect(selectChangedTestFiles(invalidChanges, validTests)).toEqual([]);
    expect(selectChangedTestFiles(validChanges, invalidTests)).toEqual([]);
  });

  it("limits candidate matching to discovered test files", () => {
    const repoRoot = makeTempDir();
    fs.writeFileSync(path.join(repoRoot, "notes.md"), "target\n");
    const changes = ["target.ts"];
    const files = ["target.ts", "notes.md", "target.test.ts"];

    expect(selectChangedTestFiles(changes, files, { repoRoot })).toEqual([
      "target.test.ts",
    ]);
    expect(
      resolveTierPlan({
        tier: "changed-file",
        changedFiles: changes,
        discoveredTestFiles: ["target.test.ts"],
        repoRoot,
      })
    ).toMatchObject({ ok: true, testFiles: ["target.test.ts"] });
  });

  it("rejects even unrelated non-tests before opening the repository", () => {
    let reads = 0;
    const plan = resolveTierPlan({
      tier: "changed-file",
      changedFiles: ["a.ts"],
      discoveredTestFiles: ["z.md", ...discovered, " ./other.ts "],
      get repoRoot() {
        reads++;
        return ".";
      },
    });

    expect(plan).toMatchObject({
      ok: false,
      testFiles: [],
      findings: [
        {
          code: "tier-invalid-test-selection",
          evidence: { testFiles: ["./other.ts", "z.md"] },
        },
      ],
    });
    expect(reads).toBe(0);
  });

  it("does not drop blank or missing entries from otherwise matching path lists", () => {
    for (const field of ["changedFiles", "discoveredTestFiles"] as const) {
      const initial = field === "changedFiles" ? "a.ts" : "a.test.ts";
      const code =
        field === "changedFiles"
          ? "tier-invalid-changed-selection"
          : "tier-invalid-test-selection";
      const sparse = [initial];
      sparse.length = 2;
      const shrinking = [initial, "unmapped.ts"];
      Object.defineProperty(shrinking, 0, {
        get() {
          shrinking.length = 1;
          return initial;
        },
      });
      for (const paths of [[initial, "  "], sparse, shrinking]) {
        const plan = resolveTierPlan({
          tier: "changed-file",
          changedFiles: ["a.ts"],
          discoveredTestFiles: ["a.test.ts"],
          [field]: paths,
        });

        expect(plan, field).toMatchObject({
          ok: false,
          testFiles: [],
          findings: [{ code }],
        });
      }
    }
  });

  it("marks a discovery list as unreadable rather than reporting a partial path", () => {
    const unreadable = [...discovered];
    Object.defineProperty(unreadable, 1, {
      get() {
        throw new Error("unavailable entry");
      },
    });
    const malformed = [...discovered];
    Reflect.set(malformed, 1, null);

    for (const discoveredTestFiles of [unreadable, malformed]) {
      expect(
        resolveTierPlan({ tier: "full-vv", discoveredTestFiles })
      ).toMatchObject({
        ok: false,
        testFiles: [],
        findings: [
          {
            code: "tier-invalid-test-selection",
            evidence: { testFiles: null },
          },
        ],
      });
    }
  });

  it("rejects absolute and traversal test paths before repository reads", () => {
    const repoRoot = makeTempDir();
    const absoluteTest = path.join(repoRoot, "absolute.test.ts");
    fs.writeFileSync(absoluteTest, "const target = true;\n");

    expect(
      selectChangedTestFiles(["target.ts"], [absoluteTest], { repoRoot })
    ).toEqual([]);
    expect(
      selectChangedTestFiles(["target.ts"], ["../absolute.test.ts"], {
        repoRoot,
      })
    ).toEqual([]);

    const plan = resolveTierPlan({
      tier: "full-vv",
      discoveredTestFiles: [absoluteTest, "../absolute.test.ts"],
    });

    expect(plan.ok).toBe(false);
    expect(plan.testFiles).toEqual([]);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ code: "tier-invalid-test-selection" })
    );
  });

  it("rejects absolute and traversal changed paths instead of silently dropping them", () => {
    const repoRoot = makeTempDir();
    const absoluteSource = path.join(repoRoot, "outside.ts");
    const plan = resolveTierPlan({
      tier: "changed-file",
      changedFiles: [
        "packages/verification/src/a.ts",
        absoluteSource,
        "../outside.ts",
      ],
      discoveredTestFiles: ["packages/verification/src/a.test.ts"],
      repoRoot,
    });

    expect(plan.ok).toBe(false);
    expect(plan.testFiles).toEqual([]);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({
        code: "tier-invalid-changed-selection",
        evidence: {
          changedFiles: expect.arrayContaining([
            absoluteSource,
            "../outside.ts",
          ]),
        },
      })
    );
  });

  it("rejects drive-qualified paths even after removing dot prefixes", () => {
    for (const file of ["C:target.test.ts", "./C:/target.test.ts"]) {
      expect(selectChangedTestFiles([file], [file])).toEqual([]);

      const plan = resolveTierPlan({
        tier: "changed-file",
        changedFiles: ["a.ts", file],
        discoveredTestFiles: [...discovered, file],
      });

      expect(plan.testFiles).toEqual([]);
      expect(plan.findings.map(({ code }) => code)).toEqual([
        "tier-invalid-test-selection",
        "tier-invalid-changed-selection",
      ]);
    }
  });

  it("keeps unrelated change lists out of fixed and full selections", () => {
    for (const tier of ["fast-smoke", "full-vv", "nightly-real-corpus"]) {
      const input = { tier, discoveredTestFiles: discovered };

      expect(
        resolveTierPlan({ ...input, changedFiles: ["../ignored.ts"] })
      ).toEqual(resolveTierPlan(input));
    }
  });

  it("classifies each changed path once, including Windows aliases", () => {
    const changedFiles = ["a.ts"];
    let reads = 0;
    Object.defineProperty(changedFiles, 0, {
      get: () => (++reads === 1 ? " .\\src\\a.ts " : "other.ts"),
    });
    const plan = resolveTierPlan({
      tier: "changed-file",
      changedFiles,
      discoveredTestFiles: discovered,
    });

    expect(plan).toMatchObject({ ok: true, testFiles: [discovered[0]] });
    expect(reads).toBe(1);
  });

  it("reports invalid changes in stable order before reading test sources", () => {
    const plan = resolveTierPlan({
      tier: "changed-file",
      changedFiles: ["a.ts", "C:\\src\\a.ts", " ../z.ts ", "../b.ts"],
      discoveredTestFiles: discovered,
      get repoRoot(): string {
        throw new Error("invalid changes must stop mapping");
      },
    });

    expect(plan).toMatchObject({
      ok: false,
      testFiles: [],
      findings: [
        {
          code: "tier-invalid-changed-selection",
          evidence: { changedFiles: ["../b.ts", "../z.ts", "C:\\src\\a.ts"] },
        },
      ],
    });
  });

  it("matches complete, delimited stems anywhere in a test name", () => {
    const matches = ["a-target-b", "target.case", "target", "vv_target"].map(
      (stem) => `${stem}.test.ts`
    );

    expect(
      selectChangedTestFiles(
        ["target.ts"],
        [...matches.toReversed(), "retarget.test.ts", "targeted.test.ts"]
      )
    ).toEqual(matches);
  });

  it("matches a source reference without help from a test filename", () => {
    const repoRoot = makeTempDir();
    const test = "consumer.test.ts";
    fs.writeFileSync(
      path.join(repoRoot, test),
      'import { targeted } from "./target.js";\nconst file = "packages/core/src/util.ts";'
    );

    for (const changed of [
      "packages/verification/src/vv/target.ts",
      "packages/core/src/other.ts",
    ]) {
      expect(selectChangedTestFiles([changed], [test], { repoRoot })).toEqual([
        test,
      ]);
    }
  });

  it("refuses a partial plan even when another change selected a test", () => {
    const known = "packages/verification/src/a.test.ts";
    const missing = "missing.test.ts";
    const changes = [known, "unmapped.ts", missing, ` ./${missing} `];

    expect(selectChangedTestFiles(changes, discovered)).toEqual([known]);

    const plan = resolveTierPlan({
      tier: "changed-file",
      changedFiles: changes,
      discoveredTestFiles: discovered,
    });

    expect(plan.ok).toBe(false);
    expect(plan.testFiles).toEqual([]);
    expect(plan.findings).toEqual([
      expect.objectContaining({
        code: "tier-unmapped-changes",
        evidence: { unmappedFiles: [missing, "unmapped.ts"] },
      }),
    ]);
  });

  it("allows multiple changes to map to the same test", () => {
    const plan = resolveTierPlan({
      tier: "changed-file",
      changedFiles: ["target.ts", "case.ts", "target-case.test.ts"],
      discoveredTestFiles: ["target-case.test.ts"],
    });

    expect(plan.ok).toBe(true);
    expect(plan.testFiles).toEqual(["target-case.test.ts"]);
  });

  it("refuses substring-only stem and source-token matches", () => {
    const root = makeTempDir();
    const changedFile = "packages/verification/src/vv/target.ts";
    const stemCollision = "packages/verification/src/vv/targeted.test.ts";
    const tokenCollision = "packages/verification/src/vv/other.test.ts";

    fs.mkdirSync(path.dirname(path.join(root, tokenCollision)), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, tokenCollision),
      'import { targeted } from "./targeted.js";\nconst 𐐀target = target\u0301 + $target + target_1;'
    );

    expect(
      selectChangedTestFiles([changedFile], [stemCollision, tokenCollision], {
        repoRoot: root,
      })
    ).toEqual([]);
  });

  function resultFor(
    id: string,
    status: LaneResult["status"],
    summary?: LaneResult["summary"]
  ): LaneResult {
    return {
      id,
      label: id,
      category: "test",
      status,
      durationMs: 1,
      summary: summary ?? { cases: 2 },
      findings: [],
    };
  }

  function telemetryFor(
    laneId: string,
    overrides: Partial<LaneTelemetry> = {}
  ): LaneTelemetry {
    return {
      laneId,
      durationMs: 1,
      seed: 7,
      cases: 2,
      skipped: 0,
      coverage: true,
      rssBytes: 1024,
      ...overrides,
    };
  }

  function fullRun(
    plan: TierPlan,
    overrides?: {
      seed?: number | null;
      rssBytes?: number | null;
      cases?: number;
      status?: LaneResult["status"];
    }
  ) {
    return {
      lanes: plan.lanes.map((laneId) =>
        resultFor(laneId, overrides?.status ?? "pass", {
          cases: overrides?.cases ?? 2,
        })
      ),
      missing: [],
      telemetry: plan.lanes.map((laneId) =>
        telemetryFor(laneId, {
          ...(overrides?.seed === undefined ? {} : { seed: overrides.seed }),
          ...(overrides?.rssBytes === undefined
            ? {}
            : { rssBytes: overrides.rssBytes }),
          ...(overrides?.cases === undefined ? {} : { cases: overrides.cases }),
        })
      ),
    };
  }

  it("accepts equivalent plans for all tiers without sharing registry lane arrays", () => {
    for (const tier of TEST_TIERS) {
      const plan = resolveTierPlan({
        tier,
        discoveredTestFiles: discovered,
        changedFiles: ["packages/verification/src/a.ts"],
      });

      const definition = getTierDefinition(tier);

      expect(plan.lanes, tier).not.toBe(definition?.lanes);
      expect(Object.isFrozen(definition), tier).toBe(true);
      expect(Object.isFrozen(definition?.lanes), tier).toBe(true);

      const copy = { ...plan, lanes: plan.lanes.toReversed() };
      const coverage = plan.coverageRequired ? { ok: true } : null;

      expect(validateTierRun(copy, fullRun(plan), coverage).ok, tier).toBe(
        true
      );
    }
  });

  it("checks coverage against the policy that passed plan validation", () => {
    const { plan, run } = tierRunFixture();
    let reads = 0;
    const report = validateTierRun(
      {
        ...plan,
        get coverageRequired() {
          return ++reads === 1;
        },
      },
      run
    );

    expect(report).toMatchObject({
      ok: false,
      findings: [{ code: "tier-coverage-missing" }],
      summary: { total: plan.lanes.length, coverage: null },
    });
    expect(reads).toBe(1);
  });

  it("retains the checked lane order when reading results mutates the plan", () => {
    const { plan, run } = tierRunFixture();
    const lanes = plan.lanes.toReversed();
    const report = validateTierRun(
      { ...plan, lanes },
      {
        ...run,
        get lanes() {
          lanes.length = 0;
          return [];
        },
      },
      { ok: true }
    );

    expect(report.ok).toBe(false);
    expect(report.summary).toMatchObject({
      total: plan.lanes.length,
      passed: 0,
    });
    expect(report.findings.map(({ code, file }) => [code, file])).toEqual(
      plan.lanes.toReversed().map((id) => ["tier-lane-not-run", id])
    );
  });

  it("uses one reading of each plan field on both success and run failure", () => {
    const { plan, run } = tierRunFixture();
    for (const broken of [false, true]) {
      const seen = new Set<PropertyKey>();
      const once = new Proxy(plan, {
        get(target, key) {
          if (seen.has(key)) throw new Error(`reread ${String(key)}`);
          seen.add(key);
          return Reflect.get(target, key);
        },
      });
      const input = broken
        ? Object.defineProperty({ ...run }, "lanes", {
            get() {
              throw new Error("unreadable results");
            },
          })
        : run;
      const report = validateTierRun(once, input, { ok: true });

      expect(report).toMatchObject({ ok: !broken, tier: plan.tier });

      if (broken) {
        expect(report.findings).toMatchObject([
          {
            code: "tier-run-invalid",
            message: expect.stringContaining("unreadable results"),
          },
        ]);
      }
    }
  });

  it("preserves a rejected plan's first diagnosis without consulting run data", () => {
    const { plan, run } = tierRunFixture();
    const diagnostic = {
      severity: "error" as const,
      code: "blocked",
      message: "no tests",
    };
    let reads = 0;
    const report = validateTierRun(
      {
        ...plan,
        get findings() {
          return ++reads === 1 ? [diagnostic] : [];
        },
      },
      run,
      { ok: true }
    );

    expect(report).toMatchObject({
      ok: false,
      findings: [diagnostic],
      summary: { total: 0 },
    });
    expect(reads).toBe(1);
  });

  it("rejects incomplete plan lists even when iteration hides their gaps", () => {
    const { plan, run } = tierRunFixture();
    const lanes = [...plan.lanes];
    Reflect.deleteProperty(lanes, 0);
    Object.setPrototypeOf(lanes, plan.lanes);
    const testFiles = ["valid.test.ts", "unread.test.ts"];
    Object.defineProperty(testFiles, 0, {
      get() {
        testFiles.length = 1;
        return "valid.test.ts";
      },
    });

    for (const [field, value] of Object.entries({
      lanes,
      testFiles,
      findings: sparseFindings,
    })) {
      const report = validateTierRun({ ...plan, [field]: value }, run, {
        ok: true,
      });

      expect(report, field).toMatchObject({
        ok: false,
        findings: [{ code: "tier-plan-invalid", evidence: { field } }],
        summary: { total: 0 },
      });
    }
  });

  it("rejects a failed or weakened plan even when all its selected lanes pass", () => {
    const plan = resolveTierPlan({
      tier: "nightly-real-corpus",
      discoveredTestFiles: discovered,
    });
    const altered: Partial<TierPlan>[] = [
      { ok: false },
      { tier: null },
      { lanes: plan.lanes.slice(1) },
      { lanes: [...plan.lanes.slice(1), "test/fuzz"] },
      { lanes: [...plan.lanes, "test/unregistered"] },
      { coverageRequired: false },
      { nightly: false },
      { realCorpus: false },
      { slowTestThresholdMs: plan.slowTestThresholdMs + 1 },
      { testFiles: [] },
      { testFiles: [" "] },
      { testFiles: ["a.ts"] },
      { testFiles: [...discovered, ...discovered] },
    ];

    for (const patch of altered) {
      const changed = { ...plan, ...patch };
      const coverage = changed.coverageRequired ? { ok: true } : null;
      const report = validateTierRun(changed, fullRun(changed), coverage);

      expect(report.ok, JSON.stringify(patch)).toBe(false);
      expect(report.findings).toContainEqual(
        expect.objectContaining({ code: "tier-plan-invalid" })
      );
    }

    const smoke = resolveTierPlan({ tier: "fast-smoke" });
    const substituted = { ...smoke, testFiles: discovered };

    expect(validateTierRun(substituted, fullRun(smoke)).ok).toBe(false);
  });

  it("rejects non-test selections during planning and keeps the original diagnosis", () => {
    for (const tier of ["changed-file", "full-vv", "nightly-real-corpus"]) {
      const plan = resolveTierPlan({
        tier,
        discoveredTestFiles: ["a.ts"],
        changedFiles: ["a.ts"],
      });

      expect(plan.ok, tier).toBe(false);
      expect(plan.testFiles).toEqual([]);
      expect(plan.findings).toEqual([
        expect.objectContaining({ code: "tier-invalid-test-selection" }),
      ]);

      const report = validateTierRun(plan, fullRun(plan), { ok: true });

      expect(report.ok).toBe(false);
      expect(report.findings).toEqual(plan.findings);
    }
  });

  it("emits per-lane telemetry from runLaneSet", async () => {
    const run = await runLaneSet(
      [
        {
          id: "test/telemetry",
          label: "telemetry",
          category: "test",
          run: async () => ({
            status: "pass",
            summary: { cases: 3, skipped: 1, coverageOk: true },
          }),
        },
      ],
      { config: { test: { fuzz: { seed: 99 } } } }
    );

    expect(run.telemetry).toEqual([
      expect.objectContaining({
        laneId: "test/telemetry",
        seed: 99,
        cases: 3,
        skipped: 1,
        coverage: true,
        rssBytes: expect.any(Number),
      }),
    ]);
    expect(run.lanes[0]?.telemetry?.laneId).toBe("test/telemetry");
    expect(run.telemetry[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(run.telemetry[0]?.rssBytes).toBeGreaterThan(0);
  });

  it("accepts a valid tier run and rejects missing lanes, skip, zero cases and telemetry gaps", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const report = validateTierRun(plan, fullRun(plan), null);

    expect(report.ok).toBe(true);
    expect(report.summary.total).toBe(plan.lanes.length);
    expect(report.summary.cases).toBe(plan.lanes.length * 2);
    expect(formatTierReport(report)).toContain("TIER PASS");

    const missingLane = plan.lanes[0] ?? "";
    const missingRun = {
      lanes: plan.lanes
        .filter((laneId) => laneId !== missingLane)
        .map((laneId) => resultFor(laneId, "pass")),
      missing: [missingLane],
      telemetry: plan.lanes
        .filter((laneId) => laneId !== missingLane)
        .map((laneId) => telemetryFor(laneId)),
    };

    expect(validateTierRun(plan, missingRun, null).findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-missing-lane" }),
        expect.objectContaining({ code: "tier-lane-not-run" }),
      ])
    );

    expect(
      validateTierRun(plan, fullRun(plan, { status: "fail" }), null).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-lane-failed" }),
      ])
    );
    expect(
      validateTierRun(plan, fullRun(plan, { status: "skip" }), null).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-lane-skipped" }),
      ])
    );
    expect(
      validateTierRun(plan, fullRun(plan, { cases: 0 }), null).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-lane-no-cases" }),
      ])
    );
    expect(
      validateTierRun(plan, fullRun(plan, { rssBytes: null }), null).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-rss-missing" }),
      ])
    );

    const emptyPlan: TierPlan = {
      ok: true,
      tier: "fast-smoke",
      lanes: [],
      testFiles: [],
      coverageRequired: false,
      realCorpus: false,
      nightly: false,
      slowTestThresholdMs: 1000,
      findings: [],
    };

    expect(
      validateTierRun(
        emptyPlan,
        { lanes: [], missing: [], telemetry: [] },
        null
      ).findings
    ).toEqual([expect.objectContaining({ code: "tier-empty-lanes" })]);
  });

  it("rejects unselected lane results and telemetry instead of dropping them", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const extraLane = "test/unselected";
    const report = validateTierRun(
      plan,
      {
        lanes: [
          ...plan.lanes.map((laneId) => resultFor(laneId, "pass")),
          resultFor(extraLane, "pass"),
        ],
        missing: [],
        telemetry: [
          ...plan.lanes.map((laneId) => telemetryFor(laneId)),
          telemetryFor(extraLane),
        ],
      },
      null
    );

    expect(report.ok).toBe(false);
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "tier-unexpected-lane-result",
          file: extraLane,
        }),
        expect.objectContaining({
          code: "tier-unexpected-telemetry",
          file: extraLane,
        }),
      ])
    );
  });

  it("rejects duplicate raw lane and telemetry records without masking the first record", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const targetLane = plan.lanes[0] ?? "";
    const lanes = plan.lanes.map((laneId) =>
      resultFor(laneId, laneId === targetLane ? "fail" : "pass")
    );
    const telemetry = plan.lanes.map((laneId) =>
      telemetryFor(laneId, laneId === targetLane ? { cases: 0 } : {})
    );

    lanes.push(resultFor(targetLane, "pass"));
    telemetry.push(telemetryFor(targetLane));

    const report = validateTierRun(
      plan,
      { lanes, missing: [], telemetry },
      null
    );

    expect(report.ok).toBe(false);
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-duplicate-lane-result" }),
        expect.objectContaining({ code: "tier-duplicate-telemetry" }),
        expect.objectContaining({ code: "tier-lane-failed" }),
        expect.objectContaining({ code: "tier-lane-no-cases" }),
      ])
    );
  });

  it("matches runner counts by priority and accepts reordered, copied telemetry", async () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    for (const key of ["cases", "programs", "tests", "checked", "executed"]) {
      const run = await runLaneSet(
        plan.lanes.map((id) => ({
          id,
          label: id,
          category: "test",
          run: () => ({
            status: "pass",
            summary: { executed: 9, [key]: 3, skipped: 1, coverageOk: false },
          }),
        })),
        {}
      );
      const telemetry = run.telemetry
        .toReversed()
        .map((entry) => ({ ...entry }));
      const report = validateTierRun(plan, { ...run, telemetry });

      expect(report.ok, key).toBe(true);
      expect(report.summary.cases, key).toBe(plan.lanes.length * 3);
    }
  });

  it("rejects independent telemetry contradicting lane timing or summary", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const run = fullRun(plan);
    const first = run.lanes[0];
    if (!first) {
      throw new Error("missing smoke lane");
    }
    for (const [field, patch] of [
      ["durationMs", { durationMs: 1.25 }],
      ["cases", { summary: { cases: 0, tests: 2 } }],
      ["cases", { summary: { programs: 3 } }],
      ["cases", { summary: {} }],
      ["skipped", { summary: { cases: 2, skipped: 1 } }],
      ["coverage", { summary: { cases: 2, coverageOk: false } }],
    ] as const) {
      const lanes = [{ ...first, ...patch }, ...run.lanes.slice(1)];
      const report = validateTierRun(plan, { ...run, lanes });

      expect(report.ok, field).toBe(false);
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: "tier-telemetry-mismatch",
          file: first.id,
          evidence: { source: "result", field },
        })
      );
    }
  });

  it("checks every embedded telemetry field without requiring object identity", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const run = fullRun(plan);
    const first = run.lanes[0];
    if (!first) {
      throw new Error("missing smoke lane");
    }
    const changes: LaneTelemetry = {
      laneId: "test/other",
      durationMs: 1.5,
      cases: 3,
      skipped: 1,
      coverage: false,
      seed: 8,
      rssBytes: 2048,
    };
    for (const [field, value] of Object.entries(changes)) {
      const telemetry = { ...telemetryFor(first.id), [field]: value };
      const lanes = [{ ...first, telemetry }, ...run.lanes.slice(1)];
      const report = validateTierRun(plan, { ...run, lanes });

      expect(report.ok, field).toBe(false);
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: "tier-telemetry-mismatch",
          file: first.id,
          evidence: { source: "embedded", field },
        })
      );
    }
  });

  it("accepts fractional timings but not non-boolean smoke coverage", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const run = fullRun(plan);
    const lanes = run.lanes.map((lane) => ({ ...lane, durationMs: 0.125 }));
    const telemetry = run.telemetry.map((entry) => ({
      ...entry,
      durationMs: 0.125,
      coverage: null,
    }));

    expect(validateTierRun(plan, { ...run, lanes, telemetry }).ok).toBe(true);

    for (const entry of telemetry) {
      Reflect.set(entry, "coverage", "true");
    }
    const report = validateTierRun(plan, { ...run, lanes, telemetry });

    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ code: "tier-coverage-telemetry-invalid" })
    );
  });

  it("rejects NaN, infinite, fractional and negative tier telemetry", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const targetLane = plan.lanes[0] ?? "";
    const runWith = (overrides: Partial<LaneTelemetry>) => ({
      lanes: plan.lanes.map((laneId) => resultFor(laneId, "pass")),
      missing: [],
      telemetry: plan.lanes.map((laneId) =>
        laneId === targetLane
          ? telemetryFor(laneId, overrides)
          : telemetryFor(laneId)
      ),
    });

    for (const field of ["cases", "rssBytes", "skipped", "seed"] as const) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
        const report = validateTierRun(plan, runWith({ [field]: value }), null);

        expect(report.ok, `${field}=${String(value)}`).toBe(false);
        expect(
          report.findings.some((finding) => finding.severity === "error")
        ).toBe(true);
      }
    }

    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const report = validateTierRun(
        plan,
        runWith({ durationMs: value }),
        null
      );

      expect(report.ok, `durationMs=${String(value)}`).toBe(false);
      expect(
        report.findings.some((finding) => finding.severity === "error")
      ).toBe(true);
    }

    // SAFETY: intentionally supplies missing telemetry to assert fail-closed validation.
    const telemetryWithoutRss = { ...telemetryFor(targetLane) };
    Reflect.deleteProperty(telemetryWithoutRss, "rssBytes");
    const missing = validateTierRun(
      plan,
      {
        lanes: plan.lanes.map((laneId) => resultFor(laneId, "pass")),
        missing: [],
        telemetry: plan.lanes.map((laneId) =>
          laneId === targetLane ? telemetryWithoutRss : telemetryFor(laneId)
        ),
      },
      null
    );

    expect(missing.ok).toBe(false);
  });

  const sparseFindings: LaneResult["findings"] = [];
  Reflect.set(sparseFindings, "length", 1);

  it("accepts non-error diagnostics on passing lanes and required coverage", () => {
    const { plan, run } = tierRunFixture();
    const findings = (["info", "warn", "warning"] as const).map((severity) => ({
      severity,
      code: "advisory",
      message: "diagnostic only",
    }));
    const lanes = run.lanes.map((lane) => ({ ...lane, findings }));
    const report = validateTierRun(
      plan,
      { ...run, lanes },
      { ok: true, findings }
    );

    expect(report.ok).toBe(true);
    expect(report.summary.coverage).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it("rejects direct pass results that the lane executor would refuse", () => {
    const { plan, run } = tierRunFixture();
    const lane = run.lanes[0];
    if (!lane) {
      throw new Error("missing lane fixture");
    }
    const error = { name: "LaneError", message: "failed" };
    const finding = { code: "failed", message: "failed", severity: "error" };
    for (const [field, value] of [
      ["error", error],
      ["findings", [finding]],
      ["findings", [{ ...finding, severity: "unknown" }]],
      ["findings", [null]],
      ["findings", undefined],
      ["findings", sparseFindings],
      ["checks", false],
      ["summary", null],
      ["summary", undefined],
    ] as const) {
      const changed = { ...lane };
      Reflect.set(changed, field, value);
      const lanes = [changed, ...run.lanes.slice(1)];
      const report = validateTierRun(plan, { ...run, lanes }, { ok: true });

      expect(report.ok, field).toBe(false);
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: "tier-lane-result-invalid",
          file: lane.id,
        })
      );
    }
  });

  it("counts the same lane status it validated, including failures and skips", () => {
    const { plan, run } = tierRunFixture();
    const [first, ...rest] = run.lanes;
    if (!first) throw new Error("missing lane fixture");

    for (const status of ["pass", "fail", "skip"] as const) {
      let reads = 0;
      const lane = {
        ...first,
        get status() {
          if (++reads === 1) return status;
          return status === "pass" ? ("fail" as const) : ("pass" as const);
        },
      };
      const report = validateTierRun(
        plan,
        { ...run, lanes: [lane, ...rest] },
        { ok: true }
      );

      expect(report.ok, status).toBe(status === "pass");

      if (status !== "pass") {
        expect(report.findings).toMatchObject([
          {
            code: status === "skip" ? "tier-lane-skipped" : "tier-lane-failed",
            file: first.id,
          },
        ]);
      }

      expect(report.summary, status).toMatchObject({
        passed: status === "pass" ? plan.lanes.length : rest.length,
        failed: status === "fail" ? 1 : 0,
        skipped: status === "skip" ? 1 : 0,
      });
      expect(reads).toBe(1);
    }
  });

  it("does not reread a result id or count an invalid pass as passed", () => {
    const { plan, run } = tierRunFixture();
    const [first, ...rest] = run.lanes;
    if (!first) throw new Error("missing lane fixture");
    let reads = 0;
    const lane = {
      ...first,
      get id() {
        if (++reads > 1) throw new Error("lane id read twice");
        return first.id;
      },
      error: { name: "LaneError", message: "not a valid pass" },
    };
    const report = validateTierRun(
      plan,
      { ...run, lanes: [lane, ...rest] },
      { ok: true }
    );

    expect(report).toMatchObject({
      ok: false,
      findings: [{ code: "tier-lane-result-invalid", file: first.id }],
      summary: { passed: rest.length, failed: 1, skipped: 0 },
    });
    expect(reads).toBe(1);
  });

  it("counts malformed failures and skips as invalid results", () => {
    const { plan, run } = tierRunFixture();
    const [first, ...rest] = run.lanes;
    if (!first) throw new Error("missing lane fixture");

    for (const status of ["fail", "skip"] as const) {
      const lane = { ...first, status, findings: sparseFindings };
      const report = validateTierRun(
        plan,
        { ...run, lanes: [lane, ...rest] },
        { ok: true }
      );

      expect(report, status).toMatchObject({
        ok: false,
        findings: [{ code: "tier-lane-result-invalid", file: first.id }],
        summary: { passed: rest.length, failed: 1, skipped: 0 },
      });
    }
  });

  it("checks telemetry against the same summary that passed lane validation", () => {
    const { plan, run } = tierRunFixture();
    const first = run.lanes[0];
    if (!first) {
      throw new Error("missing lane fixture");
    }
    let reads = 0;
    const lane = {
      ...first,
      get summary() {
        return ++reads === 1 ? { cases: 0 } : first.summary;
      },
    };
    const report = validateTierRun(
      plan,
      { ...run, lanes: [lane, ...run.lanes.slice(1)] },
      { ok: true }
    );

    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: "tier-telemetry-mismatch",
        file: first.id,
        evidence: { source: "result", field: "cases" },
      })
    );
    expect(reads).toBe(1);
  });

  it("fails closed when a submitted lane result throws during validation", () => {
    const { plan, run } = tierRunFixture();
    const lane = run.lanes[0];
    if (!lane) {
      throw new Error("missing lane fixture");
    }
    const hostile = {
      ...lane,
      get summary(): LaneResult["summary"] {
        throw new Error("summary getter exploded");
      },
    };

    expect(() =>
      validateTierRun(
        plan,
        { ...run, lanes: [hostile, ...run.lanes.slice(1)] },
        { ok: true }
      )
    ).not.toThrow();

    const report = validateTierRun(
      plan,
      { ...run, lanes: [hostile, ...run.lanes.slice(1)] },
      { ok: true }
    );

    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: "tier-lane-result-invalid",
        file: lane.id,
      })
    );
  });

  it("fails closed when a lane identity accessor throws before validation", () => {
    const { plan, run } = tierRunFixture();
    const lane = run.lanes[0];
    if (!lane) {
      throw new Error("missing lane fixture");
    }
    const hostile = {
      ...lane,
      get id(): string {
        throw new Error("lane id getter exploded");
      },
    };

    expect(() =>
      validateTierRun(
        plan,
        { ...run, lanes: [hostile, ...run.lanes.slice(1)] },
        { ok: true }
      )
    ).not.toThrow();

    const report = validateTierRun(
      plan,
      { ...run, lanes: [hostile, ...run.lanes.slice(1)] },
      { ok: true }
    );

    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: "tier-run-invalid",
      })
    );
  });

  it("does not accept a truthy or contradictory coverage verdict", () => {
    const { plan, run } = tierRunFixture();
    const finding = { code: "low", message: "low coverage", severity: "error" };
    for (const [field, value] of [
      ["ok", "false"],
      ["ok", 1],
      ["findings", [finding]],
      ["findings", [{ ...finding, severity: "unsupported" }]],
      ["findings", null],
      ["findings", {}],
      ["findings", sparseFindings],
    ] as const) {
      const coverage = { ok: true };
      Reflect.set(coverage, field, value);
      const report = validateTierRun(plan, run, coverage);

      expect(report.ok, field).toBe(false);
      expect(report.summary.coverage).toBe(false);
      expect(report.findings).toContainEqual(
        expect.objectContaining({ code: "tier-coverage-failed" })
      );
    }
  });

  it("uses the validated coverage severity for both the verdict and the diagnostic", () => {
    const { plan, run } = tierRunFixture();
    for (const first of ["error", "warn"] as const) {
      let reads = 0;
      const diagnostic = {
        get severity() {
          if (++reads === 1) return first;
          return first === "error" ? ("warn" as const) : ("error" as const);
        },
        code: "threshold",
        message: "coverage diagnostic",
      };
      const report = validateTierRun(plan, run, {
        ok: true,
        findings: [diagnostic],
      });

      expect(report.ok, first).toBe(first === "warn");
      expect(report.summary.coverage).toBe(report.ok);
      expect(report.findings.map((entry) => entry.code)).toEqual(
        first === "error" ? ["tier-coverage-failed", "threshold"] : []
      );
      expect(reads).toBe(1);
    }
  });

  it("retains the first diagnostic when a failed coverage check promotes a warning", () => {
    const { plan, run } = tierRunFixture();
    let reads = 0;
    const report = validateTierRun(plan, run, {
      ok: false,
      findings: [
        {
          severity: "warn",
          get code() {
            if (++reads > 1) throw new Error("code read twice");
            return "branch-coverage";
          },
          message: "below threshold",
          expected: 90,
          actual: 85,
        },
      ],
    });

    expect(report.ok).toBe(false);
    expect(report.findings).toMatchObject([
      { code: "tier-coverage-failed" },
      { severity: "error", code: "branch-coverage", expected: 90, actual: 85 },
    ]);
    expect(reads).toBe(1);
  });

  it("does not drop an unread diagnostic if the list shrinks during validation", () => {
    const { plan, run } = tierRunFixture();
    const findings = [
      { severity: "warn", code: "note", message: "advisory" },
      { severity: "error", code: "low", message: "below threshold" },
    ] as const;
    Object.defineProperty(findings[0], "message", {
      get() {
        Reflect.set(findings, "length", 1);
        return "advisory";
      },
    });

    expect(validateTierRun(plan, run, { ok: true, findings })).toMatchObject({
      ok: false,
      findings: [{ code: "tier-coverage-failed" }],
    });
  });

  it("rejects invalid finding counts and inherited entries rather than accepting an empty list", () => {
    const { plan, run } = tierRunFixture();
    const error = {
      severity: "error",
      code: "low",
      message: "below threshold",
    } as const;
    const inherited: LaneResult["findings"] = [];
    Reflect.set(inherited, "length", 1);
    Object.setPrototypeOf(inherited, [{ ...error, severity: "warn" }]);
    const invalidLength = new Proxy([error], {
      get(target, key) {
        return key === "length" ? Number.NaN : Reflect.get(target, key);
      },
    });

    for (const findings of [inherited, invalidLength]) {
      expect(validateTierRun(plan, run, { ok: true, findings })).toMatchObject({
        ok: false,
        findings: [{ code: "tier-coverage-failed" }],
      });
    }
  });

  it("keeps optional smoke coverage distinct from an invalid passing claim", () => {
    const plan = resolveTierPlan({ tier: "fast-smoke" });
    const run = fullRun(plan);
    const findings = [
      { severity: "error", code: "low", message: "low coverage" },
    ] as const;

    expect(validateTierRun(plan, run).summary.coverage).toBeNull();
    expect(validateTierRun(plan, run, { ok: false, findings })).toMatchObject({
      ok: true,
      summary: { coverage: false },
    });
    expect(validateTierRun(plan, run, { ok: true, findings })).toMatchObject({
      ok: false,
      summary: { coverage: false },
    });
  });

  it("rejects a sparse finding list in the executor before aggregation", async () => {
    const run = await runLaneSet(
      [
        {
          id: "test/diagnostics",
          category: "test",
          label: "diagnostics",
          run: () => ({ status: "pass", findings: sparseFindings }),
        },
      ],
      {}
    );

    expect(run.lanes[0]).toMatchObject({
      status: "fail",
      findings: [{ code: "lane-invalid-result" }],
    });
  });

  it("requires coverage and fuzz/property seeds for full tiers", () => {
    const plan = resolveTierPlan({
      tier: "full-vv",
      discoveredTestFiles: ["packages/verification/src/a.test.ts"],
    });

    expect(validateTierRun(plan, fullRun(plan), null).findings).toEqual([
      expect.objectContaining({ code: "tier-coverage-missing" }),
    ]);

    const firstLane = plan.lanes[0];

    if (!firstLane) {
      throw new Error("full-vv plan has no lanes");
    }

    for (const coverage of [null, false] as const) {
      const run = fullRun(plan);
      const report = validateTierRun(
        plan,
        {
          ...run,
          telemetry: run.telemetry.map((entry) =>
            entry.laneId === firstLane ? { ...entry, coverage } : entry
          ),
        },
        { ok: true }
      );

      expect(report.ok, `coverage=${String(coverage)}`).toBe(false);
      expect(report.findings, `coverage=${String(coverage)}`).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "tier-coverage-telemetry-invalid",
            file: firstLane,
            evidence: { field: "coverage", value: coverage },
          }),
        ])
      );
    }

    expect(
      validateTierRun(plan, fullRun(plan), {
        ok: false,
        findings: [
          {
            severity: "warn",
            code: "coverage-threshold",
            message: "low branch coverage",
          },
        ],
      }).findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-coverage-failed" }),
        expect.objectContaining({
          code: "coverage-threshold",
          severity: "error",
        }),
      ])
    );

    expect(
      validateTierRun(plan, fullRun(plan, { seed: null }), { ok: true })
        .findings
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "tier-seed-missing" }),
      ])
    );
  });

  it("rejects forged tier report telemetry that disagrees with the lane records", () => {
    const base = validTierReport();
    const firstLane = base.lanes[0];

    if (!firstLane) {
      throw new Error("valid tier report has no lanes");
    }

    const withLanes = (
      mutate: (lanes: LaneTelemetry[]) => void
    ): TierReport => {
      const lanes = base.lanes.map((lane) => ({ ...lane }));

      mutate(lanes);
      return { ...base, lanes };
    };
    const updateLane = (
      lanes: LaneTelemetry[],
      laneId: string,
      update: Partial<LaneTelemetry>
    ) => {
      const index = lanes.findIndex((lane) => lane.laneId === laneId);
      const lane = lanes[index];

      expect(index, laneId).toBeGreaterThanOrEqual(0);

      if (!lane) {
        throw new Error(`missing lane ${laneId}`);
      }

      lanes[index] = { ...lane, ...update };
    };
    const firstLaneId = firstLane.laneId;
    const forged: [string, TierReport][] = [
      [
        "lane coverage telemetry missing",
        withLanes((lanes) => {
          updateLane(lanes, firstLaneId, { coverage: null });
        }),
      ],
      [
        "lane coverage telemetry false",
        withLanes((lanes) => {
          updateLane(lanes, firstLaneId, { coverage: false });
        }),
      ],
      [
        "lane rssBytes null",
        withLanes((lanes) => {
          updateLane(lanes, firstLaneId, { rssBytes: null });
        }),
      ],
      [
        "lane rssBytes zero",
        withLanes((lanes) => {
          updateLane(lanes, firstLaneId, { rssBytes: 0 });
        }),
      ],
      [
        "fuzz lane without seed",
        withLanes((lanes) => {
          updateLane(lanes, "test/fuzz", { seed: null });
        }),
      ],
      [
        "property lane without seed",
        withLanes((lanes) => {
          updateLane(lanes, "test/property", { seed: null });
        }),
      ],
      [
        "summary cases mismatch",
        {
          ...base,
          summary: { ...base.summary, cases: base.summary.cases + 1 },
        },
      ],
      [
        "summary seed mismatch",
        {
          ...base,
          summary: { ...base.summary, seed: 99 },
        },
      ],
      [
        "summary rssBytes mismatch",
        {
          ...base,
          summary: {
            ...base.summary,
            rssBytes: (base.summary.rssBytes ?? 0) + 1,
          },
        },
      ],
    ];

    for (const [label, tier] of forged) {
      const evaluation = evaluateP1dReportsWithFixture({
        schemaVersion: P1D_REPORT_SCHEMA_VERSION,
        tier,
        coverage: validCoverageReport(),
        periodic: validPeriodicReport(),
      });

      expect(evaluation.ok, label).toBe(false);
      expect(evaluation.gates.tier, label).toBe(false);
      expect(evaluation.findings, label).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "p1d-tier-report-invalid" }),
        ])
      );
    }

    const accepted = evaluateP1dReportsWithFixture({
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      tier: base,
      coverage: validCoverageReport(),
      periodic: validPeriodicReport(),
    });

    expect(accepted.ok).toBe(true);
    expect(accepted.gates.tier).toBe(true);
  });
});

describe("seed matrix, shrink evidence and failure artifacts", () => {
  it("resolves seed matrices with strict validation metadata", () => {
    expect(resolveSeedMatrix(5, [])).toEqual({
      seeds: [5],
      invalidIndex: -1,
      duplicate: false,
    });
    expect(resolveSeedMatrix(5, [2, 3])).toEqual({
      seeds: [2, 3],
      invalidIndex: -1,
      duplicate: false,
    });
    expect(resolveSeedMatrix(5, [2, -1]).invalidIndex).toBe(1);
    expect(resolveSeedMatrix(5, [2, 2]).duplicate).toBe(true);
  });

  it("shrinks failing programs deterministically and records the shrink path", async () => {
    const program = [
      "function () {",
      "  var a = 1;",
      "  var bad = trigger();",
      "  return bad;",
      "}",
    ].join("\n");

    const result = await shrinkProgram(program, (candidate) =>
      candidate.includes("trigger()")
    );

    expect(result.originalFailed).toBe(true);
    expect(result.minimal).toContain("trigger()");
    expect(result.shrinkPath.length).toBeGreaterThan(0);
    expect(result.shrinks).toBe(result.shrinkPath.length);

    const passing = await shrinkProgram("var a = 1;", () => false);

    expect(passing).toEqual({
      minimal: "var a = 1;",
      shrinkPath: [],
      shrinks: 0,
      originalFailed: false,
    });
  });

  it("saves deterministic failure artifacts inside cwd/.vv/diagnostics", () => {
    const cwd = makeTempDir();
    const minimalCorpus: readonly JsonSerializable[] = [[0, 1]];
    const artifact = {
      schemaVersion: 1,
      family: "property" as const,
      seed: 42,
      caseIndex: 1,
      kind: "property-failed",
      message: "counterexample",
      original: null,
      minimalCorpus,
      shrinkPath: ["counterexample:0"],
      shrinks: 2,
    };
    const first = saveFailureArtifact({ cwd, artifact });
    const second = saveFailureArtifact({ cwd, artifact });

    expect(first.path).toBe(second.path);
    expect(first.relativePath).toMatch(
      /^\.vv\/diagnostics\/property-failures\/[a-f0-9]{16}\.json$/u
    );
    expect(JSON.parse(fs.readFileSync(first.path, "utf-8"))).toMatchObject({
      schemaVersion: 1,
      seed: 42,
      shrinkPath: ["counterexample:0"],
      minimalCorpus: [[0, 1]],
    });
  });

  it("rejects symlinked failure artifact directories and targets without writing outside cwd", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    const artifact = {
      schemaVersion: 1,
      family: "property" as const,
      seed: 42,
      caseIndex: 1,
      kind: "property-failed",
      message: "counterexample",
      original: null,
      minimalCorpus: [[0, 1]],
      shrinkPath: ["counterexample:0"],
      shrinks: 1,
    };

    fs.symlinkSync(outside, path.join(cwd, ".vv"));

    expect(() => saveFailureArtifact({ cwd, artifact })).toThrow(
      /symbolic link|escapes/u
    );
    expect(fs.readdirSync(outside)).toEqual([]);

    fs.unlinkSync(path.join(cwd, ".vv"));

    fs.mkdirSync(path.join(cwd, ".vv"));
    fs.symlinkSync(outside, path.join(cwd, ".vv", "diagnostics"));

    expect(() => saveFailureArtifact({ cwd, artifact })).toThrow(
      /symbolic link|escapes/u
    );
    expect(fs.readdirSync(outside)).toEqual([]);

    fs.unlinkSync(path.join(cwd, ".vv", "diagnostics"));

    const diagnostics = path.join(cwd, ".vv", "diagnostics");
    fs.mkdirSync(diagnostics);
    fs.symlinkSync(outside, path.join(diagnostics, "property-failures"));

    expect(() => saveFailureArtifact({ cwd, artifact })).toThrow(
      /symbolic link|escapes/u
    );
    expect(fs.readdirSync(outside)).toEqual([]);

    fs.unlinkSync(path.join(diagnostics, "property-failures"));

    const first = saveFailureArtifact({ cwd, artifact });
    const victim = path.join(outside, "victim.json");
    fs.writeFileSync(victim, "sentinel\n", "utf-8");
    fs.unlinkSync(first.path);
    fs.symlinkSync(victim, first.path);

    expect(() => saveFailureArtifact({ cwd, artifact })).toThrow(
      /symbolic link|escapes/u
    );
    expect(fs.readFileSync(victim, "utf-8")).toBe("sentinel\n");
    expect(fs.readdirSync(outside)).toEqual(["victim.json"]);
  });

  it("runs a fuzz seed matrix and persists seed/shrink/minimal corpus on failure", async () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      test: { fuzz: { cases: 1, seed: 1, seedMatrix: [1, 2] } },
    });
    const passing = await fuzzLane.run(laneContext(config));

    expect(passing.status).toBe("pass");
    expect(passing.summary).toMatchObject({
      seeds: [1, 2],
      executed: 2,
      programs: 2,
      coverageOk: true,
      matched: 2,
    });

    const invalid = await fuzzLane.run(
      laneContext(
        mergeConfig(DEFAULT_CONFIG, {
          test: { fuzz: { cases: 1, seed: 1, seedMatrix: [-1] } },
        })
      )
    );

    expect(invalid.status).toBe("fail");
    expect(invalid.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "fuzz-invalid-seed-matrix" }),
      ])
    );

    const duplicate = await fuzzLane.run(
      laneContext(
        mergeConfig(DEFAULT_CONFIG, {
          test: { fuzz: { cases: 1, seed: 1, seedMatrix: [1, 1] } },
        })
      )
    );

    expect(duplicate.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "fuzz-duplicate-seed" }),
      ])
    );

    const cwd = makeTempDir();
    const failing = await fuzzLane.run(
      laneContext(
        mergeConfig(DEFAULT_CONFIG, {
          test: { fuzz: { cases: 1, seed: 7, seedMatrix: [] } },
        }),
        {
          cwd,
          deobfuscate: async () => "throw new Error('boom');",
        }
      )
    );

    expect(failing.status).toBe("fail");
    expect(failing.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "fuzz-mismatch",
          evidence: expect.objectContaining({
            seed: 7,
            shrinkPath: expect.any(Array),
            minimalCorpus: expect.any(Array),
            evidencePath: expect.stringContaining(
              ".vv/diagnostics/fuzz-failures/"
            ),
          }),
        }),
      ])
    );

    const artifactPath = path.join(cwd, ".vv", "diagnostics", "fuzz-failures");
    const files = fs.readdirSync(artifactPath);

    expect(files).toHaveLength(1);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(artifactPath, files[0] ?? ""), "utf-8")
      )
    ).toMatchObject({
      family: "fuzz",
      seed: 7,
      kind: "fuzz-mismatch",
      minimalCorpus: expect.any(Array),
      shrinkPath: expect.any(Array),
    });
  });

  it("rejects identity and formatting-only transforms for property folding", () => {
    const samples = [
      {
        id: "constant-arithmetic",
        code: "(function () { return ((7 * 2 + 3) | 0); })();",
        expected: "17",
      },
      {
        id: "boolean-condition",
        code: "(function () { return 5 > 3 ? !0 : !1; })();",
        expected: "true",
      },
      {
        id: "string-concatenation",
        code: '(function () { return "ab" + "cd"; })();',
        expected: '"abcd"',
      },
      {
        id: "literal-table",
        code: '(function () { var t = [1,2,3]; return t.length + ":" + t[1]; })();',
        expected: '"3:2"',
      },
    ] as const;

    for (const sample of samples) {
      expect(matchesExpected(sample.id, sample.code, sample.expected)).toBe(
        true
      );
      expect(
        matchesExpected(sample.id, sample.code, sample.expected, (code) => code)
      ).toBe(false);
      expect(
        matchesExpected(sample.id, sample.code, sample.expected, (code) =>
          code.replaceAll(";", ";\n")
        )
      ).toBe(false);
    }
  });

  it("runs a property seed matrix and rejects invalid matrices", async () => {
    const passing = await propertyLane.run(
      laneContext(
        mergeConfig(DEFAULT_CONFIG, {
          test: {
            fuzz: { seed: 5 },
            property: { runs: 1, seedMatrix: [1, 2] },
          },
        })
      )
    );

    expect(passing.status).toBe("pass");
    expect(passing.summary).toMatchObject({
      seeds: [1, 2],
      executed: 8,
      passed: 8,
      coverageOk: true,
    });

    const invalid = await propertyLane.run(
      laneContext(
        mergeConfig(DEFAULT_CONFIG, {
          test: { property: { runs: 1, seedMatrix: [-1] } },
        })
      )
    );

    expect(invalid.status).toBe("fail");
    expect(invalid.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "property-invalid-seed-matrix" }),
      ])
    );

    const duplicate = await propertyLane.run(
      laneContext(
        mergeConfig(DEFAULT_CONFIG, {
          test: { property: { runs: 1, seedMatrix: [2, 2] } },
        })
      )
    );

    expect(duplicate.status).toBe("fail");
    expect(duplicate.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "property-duplicate-seed" }),
      ])
    );
  });
});

describe("cleanup, concurrency and flaky diagnostics harness", () => {
  it("captures and restores env keys including deleted values", async () => {
    const env = {
      CJ_P1D_EXISTING: "old",
      CJ_P1D_NEW: undefined,
    } satisfies Record<string, string | undefined>;
    const snapshot = captureEnvKeys(
      ["CJ_P1D_EXISTING", "CJ_P1D_NEW", "CJ_P1D_OTHER"],
      env
    );

    const run = await withEnvOverrides(
      {
        CJ_P1D_EXISTING: "new",
        CJ_P1D_NEW: "created",
        CJ_P1D_OTHER: "added",
      },
      () => ({ ...env }),
      env
    );

    expect(run.value).toEqual({
      CJ_P1D_EXISTING: "new",
      CJ_P1D_NEW: "created",
      CJ_P1D_OTHER: "added",
    });
    expect(run.cleanup.ok).toBe(true);
    expect(env).toEqual({
      CJ_P1D_EXISTING: "old",
      CJ_P1D_NEW: undefined,
      CJ_P1D_OTHER: undefined,
    });

    await expect(
      withEnvOverrides(
        { CJ_P1D_EXISTING: "boom" },
        () => {
          throw new Error("task exploded");
        },
        env
      )
    ).rejects.toThrow("task exploded");
    expect(env.CJ_P1D_EXISTING).toBe("old");

    const restored = restoreEnvKeys(snapshot, env);

    expect(restored.ok).toBe(true);
  });

  it("creates temp workspaces with cleanup evidence and restores env", async () => {
    const key = "CJ_P1D_TEMP_ENV";
    const previous = process.env[key];
    const workspace = createTempWorkspace({
      prefix: "cj-p1d-ws-",
      envOverrides: { [key]: "inside" },
    });
    const root = workspace.root;

    try {
      expect(fs.existsSync(root)).toBe(true);
      expect(process.env[key]).toBe("inside");

      const report = workspace.cleanup();

      expect(report.ok).toBe(true);
      expect(report.removed).toBe(true);
      expect(report.envRestored).toBe(true);
      expect(fs.existsSync(root)).toBe(false);
      expect(process.env[key]).toBe(previous);
      expect(evaluateCleanupEvidence(report)).toEqual([]);
      expect(workspace.cleanup()).toBe(report);
    } finally {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }

    const second = await withTempWorkspace({ prefix: "cj-p1d-with-" }, (temp) =>
      temp.path("file.txt")
    );

    expect(second.value).toContain("file.txt");
    expect(second.cleanup.ok).toBe(true);
    expect(fs.existsSync(second.cleanup.root)).toBe(false);

    await expect(
      withTempWorkspace({ prefix: "cj-p1d-throw-" }, () => {
        throw new Error("inner failure");
      })
    ).rejects.toThrow("inner failure");

    expect(evaluateCleanupEvidence(null)).toEqual([
      expect.objectContaining({ code: "cleanup-evidence-missing" }),
    ]);
    expect(
      evaluateCleanupEvidence({
        ok: false,
        root: "virtual-leaked-root",
        removed: false,
        envRestored: false,
        envKeys: ["A"],
        errors: ["env:A: failed"],
      })
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "cleanup-temp-not-removed" }),
        expect.objectContaining({ code: "cleanup-env-not-restored" }),
        expect.objectContaining({ code: "cleanup-error" }),
      ])
    );
  });

  it("serializes repeated workspace env overrides when concurrency is 1", async () => {
    const key = "CJ_P1D_SEQUENTIAL_ENV";
    const previous = process.env[key];

    try {
      delete process.env[key];
      const result = await runRepeatedConcurrently({
        runs: 3,
        concurrency: 1,
        workspace: {
          prefix: "cj-p1d-env-sequential-",
          envOverrides: { [key]: "isolated" },
        },
        task: async (_index, _workspace) => {
          const observed = process.env[key];

          await delay(5);

          return {
            observed,
            stillInside: process.env[key],
          };
        },
      });

      expect(result.ok).toBe(true);
      expect(result.identical).toBe(true);
      expect(result.outcomes).toHaveLength(3);
      expect(
        result.outcomes.every(
          (outcome) =>
            outcome.cleanup.ok &&
            outcome.cleanup.envRestored &&
            outcome.cleanup.envKeys.includes(key) &&
            outcome.result?.observed === "isolated" &&
            outcome.result?.stillInside === "isolated"
        )
      ).toBe(true);
      expect(process.env[key]).toBeUndefined();
    } finally {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  });

  it("rejects concurrent repeated runs with process env overrides and leaves env untouched", async () => {
    const key = "CJ_P1D_CONCURRENT_ENV";
    const previous = process.env[key];
    let taskCalls = 0;

    try {
      process.env[key] = "original";
      const result = await runRepeatedConcurrently({
        runs: 2,
        concurrency: 2,
        workspace: {
          prefix: "cj-p1d-env-concurrent-",
          envOverrides: { [key]: "leaked" },
        },
        task: () => {
          taskCalls++;
          return { observed: process.env[key] };
        },
      });

      expect(result.ok).toBe(false);
      expect(result.identical).toBe(false);
      expect(result.outcomes).toEqual([]);
      expect(result.findings).toEqual([
        expect.objectContaining({
          code: "repeat-env-overrides-concurrent",
          evidence: { concurrency: 2, envKeys: [key] },
        }),
      ]);
      expect(taskCalls).toBe(0);
      expect(process.env[key]).toBe("original");
    } finally {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  });

  it("rejects overlapping workspace env override scopes and restores truthful cleanup evidence", () => {
    const key = "CJ_P1D_OVERLAP_ENV";
    const previous = process.env[key];
    const first = createTempWorkspace({
      prefix: "cj-p1d-env-overlap-",
      envOverrides: { [key]: "first" },
    });

    try {
      expect(process.env[key]).toBe("first");
      expect(() =>
        createTempWorkspace({
          prefix: "cj-p1d-env-overlap-",
          envOverrides: { [key]: "second" },
        })
      ).toThrow("already active");
      expect(process.env[key]).toBe("first");

      const report = first.cleanup();

      expect(report.ok).toBe(true);
      expect(report.removed).toBe(true);
      expect(report.envRestored).toBe(true);
      expect(process.env[key]).toBe(previous);
    } finally {
      first.cleanup();

      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  });

  it("runs concurrently repeated workspaces identically and rejects differences", async () => {
    const roots: string[] = [];
    const stable = await runRepeatedConcurrently({
      runs: 4,
      concurrency: 2,
      task: async (_index, workspace) => {
        roots.push(workspace.root);
        fs.writeFileSync(workspace.path("out.txt"), "same\n");
        return { value: 7, files: ["out.txt"] };
      },
    });

    expect(stable.ok).toBe(true);
    expect(stable.identical).toBe(true);
    expect(stable.outcomes.map((outcome) => outcome.index)).toEqual([
      0, 1, 2, 3,
    ]);
    expect(new Set(roots).size).toBe(4);
    expect(roots.every((root) => !fs.existsSync(root))).toBe(true);
    expect(stable.outcomes.every((outcome) => outcome.cleanup.ok)).toBe(true);

    const differing = await runRepeatedConcurrently({
      runs: 2,
      concurrency: 2,
      task: (index) => ({ value: index }),
    });

    expect(differing.ok).toBe(false);
    expect(differing.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "repeat-results-differ" }),
      ])
    );

    const throwing = await runRepeatedConcurrently({
      runs: 1,
      task: () => {
        throw new Error("repeat exploded");
      },
    });

    expect(throwing.ok).toBe(false);
    expect(throwing.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "repeat-run-error" }),
      ])
    );

    const invalid = await runRepeatedConcurrently({
      runs: 0,
      task: () => ({ value: 1 }),
    });

    expect(invalid.findings).toEqual([
      expect.objectContaining({ code: "repeat-invalid-runs" }),
    ]);
  });

  it("retries failures only for diagnostics and never turns failure into pass", async () => {
    let calls = 0;
    const flaky = await runDiagnosticWithRetries({
      retries: 2,
      task: () => {
        calls++;
        return calls === 1
          ? { status: "fail", detail: "first failed" }
          : { status: "pass" };
      },
    });

    expect(flaky.status).toBe("fail");
    expect(flaky.flaky).toBe(true);
    expect(flaky.failedAttempts).toBe(1);
    expect(flaky.attempts).toHaveLength(2);
    expect(flaky.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "diagnostic-attempt-failed" }),
        expect.objectContaining({ code: "diagnostic-flaky" }),
      ])
    );

    const alwaysFail = await runDiagnosticWithRetries({
      retries: 1,
      task: () => ({ status: "fail" }),
    });

    expect(alwaysFail.status).toBe("fail");
    expect(alwaysFail.flaky).toBe(false);
    expect(alwaysFail.attempts).toHaveLength(2);

    const passing = await runDiagnosticWithRetries({
      retries: 2,
      slowThresholdMs: 0,
      task: () => {
        let sum = 0;

        for (let index = 0; index < 200_000; index++) {
          sum += Math.sqrt(index);
        }

        return { status: sum >= 0 ? "pass" : "fail" };
      },
    });

    expect(passing.status).toBe("pass");
    expect(passing.attempts).toHaveLength(1);
    expect(passing.flaky).toBe(false);
    expect(passing.slow).toBe(true);
    expect(passing.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "diagnostic-slow" }),
      ])
    );
  });
});

function classified(overrides: Partial<ClassifiedRun> = {}): ClassifiedRun {
  return {
    kind: "passed",
    executedTests: 2,
    passedTests: 2,
    failedTests: 0,
    skippedTests: 0,
    failedAssertions: [],
    fileErrors: [],
    reason: null,
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    ...overrides,
  };
}

function mutationResult(
  id: string,
  overrides: {
    original?: Partial<ClassifiedRun>;
    mutant?: Partial<ClassifiedRun>;
    detected?: boolean;
  } = {}
): MutationVerificationResult {
  const original = classified(overrides.original);
  const mutant = classified(overrides.mutant);
  const detected =
    overrides.detected ??
    (original.kind === "passed" &&
      mutant.kind === "assertion-failed" &&
      mutant.executedTests > 0);

  return {
    id,
    description: id,
    files: ["packages/core/src/a.ts"],
    targetedTests: ["packages/verification/src/a.test.ts"],
    original,
    mutant,
    detected,
    status: detected
      ? "detected"
      : original.kind === "passed"
        ? "not-detected"
        : "invalid-original",
    reason: detected
      ? "expected assertion failed"
      : "mutant passed targeted tests",
    diagnostic: "",
  };
}

describe("mutation kill-rate and escaped-mutant reporting", () => {
  it("counts only assertion failures from valid runs as kills", () => {
    const killed = mutationResult("mutant/killed", {
      mutant: { kind: "assertion-failed", executedTests: 2, failedTests: 1 },
    });
    const infrastructure = mutationResult("mutant/build-failure", {
      mutant: {
        kind: "infrastructure-failure",
        executedTests: 0,
        passedTests: 0,
      },
      detected: true,
    });
    const notExecuted = mutationResult("mutant/not-executed", {
      mutant: { kind: "no-tests", executedTests: 0, passedTests: 0 },
      detected: true,
    });
    const timeout = mutationResult("mutant/timeout", {
      mutant: { kind: "timed-out", executedTests: 0, passedTests: 0 },
      detected: true,
    });
    const escaped = mutationResult("mutant/escaped");
    const invalidOriginal = mutationResult("mutant/original-broken", {
      original: { kind: "assertion-failed", failedTests: 1 },
      mutant: { kind: "assertion-failed", failedTests: 1 },
    });

    const summary = summarizeMutationKillRate([
      killed,
      infrastructure,
      notExecuted,
      timeout,
      escaped,
      invalidOriginal,
    ]);

    expect(summary.total).toBe(6);
    expect(summary.killed).toBe(1);
    expect(summary.killRate).toBeCloseTo(1 / 6, 6);
    expect(summary.executedKillRate).toBeCloseTo(1 / 2, 6);
    expect(summary.escaped.map((entry) => entry.id)).toEqual([
      "mutant/escaped",
    ]);
    expect(summary.infrastructureFailures.map((entry) => entry.id)).toEqual([
      "mutant/build-failure",
    ]);
    expect(summary.notExecuted.map((entry) => entry.id)).toEqual([
      "mutant/not-executed",
      "mutant/timeout",
    ]);
    expect(summary.invalidOriginals.map((entry) => entry.id)).toEqual([
      "mutant/original-broken",
    ]);
    expect(summary.counts).toMatchObject({
      detected: 1,
      infrastructureFailure: 1,
      noTests: 1,
      timedOut: 1,
      invalidOriginal: 1,
    });

    const evaluation = evaluateMutationKillRate(
      [killed, infrastructure, notExecuted, escaped],
      { minKillRate: 1 }
    );

    expect(evaluation.ok).toBe(false);
    expect(evaluation.findings.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "mutation-kill-rate-below",
        "mutation-escaped",
        "mutation-infrastructure-failure",
        "mutation-not-executed",
      ])
    );

    const report = formatMutationKillRateReport(summary);

    expect(report).toContain("mutation kill-rate: 1/6");
    expect(report).toContain("escaped mutants:");
    expect(report).toContain("mutant/escaped");
    expect(report).toContain("infrastructure failures (not kills):");
    expect(report).toContain("not executed (not kills):");
  });

  it("accepts a fully killed suite and rejects empty/invalid evidence", () => {
    const killed = mutationResult("mutant/killed", {
      mutant: { kind: "assertion-failed", executedTests: 2, failedTests: 1 },
    });
    const complete = evaluateMutationKillRate([killed]);

    expect(complete.ok).toBe(true);
    expect(complete.summary.killRate).toBe(1);
    expect(complete.findings).toEqual([]);

    const empty = evaluateMutationKillRate([]);

    expect(empty.ok).toBe(false);
    expect(empty.findings).toEqual([
      expect.objectContaining({ code: "mutation-empty" }),
    ]);

    const invalidThreshold = evaluateMutationKillRate([killed], {
      minKillRate: 2,
    });

    expect(invalidThreshold.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "mutation-invalid-threshold" }),
      ])
    );
  });

  it("evaluates periodic due windows and reports kill-rate / escaped mutants", () => {
    expect(PERIODIC_MUTATION_POLICY).toEqual({
      intervalDays: 7,
      minKillRate: 1,
    });
    expect(
      isPeriodicMutationDue({
        now: new Date("2026-01-10T00:00:00.000Z"),
        lastRunAt: "2026-01-01T00:00:00.000Z",
      })
    ).toBe(true);
    expect(
      isPeriodicMutationDue({
        now: new Date("2026-01-02T00:00:00.000Z"),
        lastRunAt: "2026-01-01T00:00:00.000Z",
      })
    ).toBe(false);
    expect(
      isPeriodicMutationDue({
        now: new Date("2026-01-02T00:00:00.000Z"),
        lastRunAt: "not-a-date",
      })
    ).toBe(true);
    expect(
      isPeriodicMutationDue({
        now: new Date("2026-01-02T00:00:00.000Z"),
        lastRunAt: null,
      })
    ).toBe(true);

    const killed = mutationResult("mutant/killed", {
      mutant: { kind: "assertion-failed", executedTests: 2, failedTests: 1 },
    });
    const escaped = mutationResult("mutant/escaped");
    const report = evaluatePeriodicMutationRun([killed, escaped], {
      now: new Date("2026-01-10T00:00:00.000Z"),
      lastRunAt: "2026-01-01T00:00:00.000Z",
    });

    expect(report.due).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.summary.killed).toBe(1);
    expect(report.findings.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "mutation-kill-rate-below",
        "mutation-escaped",
        "mutation-partial-kill",
      ])
    );
    expect(report.formatted).toContain("escaped mutants:");
  });
});

function tierRunFixture() {
  const plan = resolveTierPlan({
    tier: "full-vv",
    discoveredTestFiles: ["packages/verification/src/a.test.ts"],
  });
  const lanes: LaneResult[] = plan.lanes.map((laneId) => ({
    id: laneId,
    label: laneId,
    category: "test",
    status: "pass",
    durationMs: 1,
    summary: { cases: 2 },
    findings: [],
  }));
  const telemetry: LaneTelemetry[] = plan.lanes.map((laneId) => ({
    laneId,
    durationMs: 1,
    seed: 7,
    cases: 2,
    skipped: 0,
    coverage: true,
    rssBytes: 1024,
  }));

  return { plan, run: { lanes, missing: [], telemetry } };
}

function validTierReport(): TierReport {
  const { plan, run } = tierRunFixture();
  return validateTierRun(plan, run, { ok: true, findings: [] });
}

function validCoverageReport() {
  const cwd = makeTempDir("cj-p1d-coverage-");
  const sourceInventory = defaultSourceInventory();

  writeSourceInventory(cwd, sourceInventory);
  const directory = path.join(cwd, "coverage");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "coverage-summary.json"),
    JSON.stringify(
      coverageSummaryFixture(undefined, undefined, sourceInventory)
    )
  );

  const result = checkCoverageEvidence(cwd, { sourceInventory });

  if (!result.ok) {
    throw new Error(
      "valid coverage fixture failed trusted evidence validation"
    );
  }

  return result;
}

function evaluateP1dReportsWithFixture(
  bundle: Parameters<typeof evaluateP1dReports>[0]
) {
  return evaluateP1dReports(bundle, {
    coverageEvidence: bundle?.coverage ?? null,
    trustedTierReport: bundle?.tier ?? null,
    trustedPeriodicReport: bundle?.periodic ?? null,
  });
}

function validPeriodicReport() {
  const killed = mutationResult("mutant/unified-killed", {
    mutant: { kind: "assertion-failed", executedTests: 2, failedTests: 1 },
  });

  return evaluatePeriodicMutationRun([killed], {
    now: new Date("2026-01-10T00:00:00.000Z"),
    lastRunAt: "2026-01-01T00:00:00.000Z",
  });
}

function p1dFixture() {
  const tier = validTierReport();
  const coverage = validCoverageReport();
  const periodic = validPeriodicReport();

  return {
    bundle: {
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      tier,
      coverage,
      periodic,
    },
    options: {
      trustedTierReport: tier,
      coverageEvidence: coverage,
      trustedPeriodicReport: periodic,
    },
  };
}

describe("unified P1-D report gate entry point", () => {
  it("accepts a complete valid tier, coverage and periodic report bundle", () => {
    const { bundle, options } = p1dFixture();
    const evaluation = evaluateP1dReports(bundle, options);

    expect(evaluation.ok).toBe(true);
    expect(evaluation.gates).toEqual({
      tier: true,
      coverage: true,
      periodic: true,
    });
    expect(evaluation.findings).toEqual([]);
  });

  it("rejects each missing producer input without failing unrelated gates", () => {
    const { bundle, options } = p1dFixture();

    for (const [gate, missing] of [
      ["tier", { trustedTierReport: null }],
      ["coverage", { coverageEvidence: undefined }],
      ["periodic", { trustedPeriodicReport: undefined }],
    ] as const) {
      const result = evaluateP1dReports(bundle, { ...options, ...missing });

      expect(result.ok, gate).toBe(false);
      expect(result.gates, gate).toEqual({
        tier: gate !== "tier",
        coverage: gate !== "coverage",
        periodic: gate !== "periodic",
      });
      expect(result.findings, gate).toEqual([
        expect.objectContaining({ code: `p1d-${gate}-report-invalid` }),
      ]);
    }
  });

  it("rejects coherent copies even when supplied as their own evidence", () => {
    const { bundle } = p1dFixture();
    const result = evaluateP1dReportsWithFixture({
      ...bundle,
      tier: { ...bundle.tier },
      periodic: { ...bundle.periodic },
    });

    expect(result.ok).toBe(false);
    expect(result.gates).toEqual({
      tier: false,
      coverage: true,
      periodic: false,
    });
    expect(result.findings).toEqual([
      expect.objectContaining({
        code: "p1d-tier-report-invalid",
        message: expect.stringContaining("validateTierRun()"),
      }),
      expect.objectContaining({
        code: "p1d-periodic-report-invalid",
        message: expect.stringContaining("evaluatePeriodicMutationRun()"),
      }),
    ]);
  });

  it("rejects other producer instances even with identical JSON", () => {
    const { bundle, options } = p1dFixture();
    const other = {
      ...bundle,
      tier: validTierReport(),
      periodic: validPeriodicReport(),
    };

    expect(other).toEqual(bundle);
    expect(evaluateP1dReportsWithFixture(other).ok).toBe(true);

    const result = evaluateP1dReports(other, options);

    expect(result.ok).toBe(false);
    expect(result.gates).toEqual({
      tier: false,
      coverage: true,
      periodic: false,
    });
  });

  it("rejects in-place changes even when telemetry and full-kill totals still agree", () => {
    const { bundle, options } = p1dFixture();
    const { tier, periodic } = bundle;
    const lane = tier.lanes[0];
    if (!lane) {
      throw new Error("missing tier fixture lane");
    }

    Reflect.set(lane, "cases", lane.cases + 1);
    Reflect.set(tier.summary, "cases", tier.summary.cases + 1);
    Reflect.set(periodic.summary, "killed", 2);
    Reflect.set(periodic.summary, "total", 2);
    Reflect.set(periodic.summary.counts, "detected", 2);
    Reflect.set(
      periodic,
      "formatted",
      formatMutationKillRateReport(periodic.summary)
    );

    const result = evaluateP1dReports(bundle, options);

    expect(result.ok).toBe(false);
    expect(result.gates).toEqual({
      tier: false,
      coverage: true,
      periodic: false,
    });
    expect(result.findings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("validateTierRun()"),
      }),
      expect.objectContaining({
        message: expect.stringContaining("evaluatePeriodicMutationRun()"),
      }),
    ]);
  });

  it("does not grant trust retroactively when a report becomes serializable", () => {
    const { bundle, options } = p1dFixture();
    const { plan, run } = tierRunFixture();
    const first = run.telemetry[0];
    if (!first) {
      throw new Error("missing tier fixture lane");
    }
    Reflect.set(first, "circular", first);
    const tier = validateTierRun(plan, run, { ok: true });

    expect(tier.ok).toBe(true);

    Reflect.deleteProperty(first, "circular");

    expect(tier).toEqual(bundle.tier);

    const result = evaluateP1dReports(
      { ...bundle, tier },
      { ...options, trustedTierReport: tier }
    );

    expect(result.gates).toEqual({
      tier: false,
      coverage: true,
      periodic: true,
    });
    expect(result.findings).toEqual([
      expect.objectContaining({ code: "p1d-tier-report-invalid" }),
    ]);
  });

  it("does not accept a getter that swaps a copy for the expected instance on reread", () => {
    const { bundle, options } = p1dFixture();
    let reads = 0;
    const result = evaluateP1dReports(
      {
        ...bundle,
        get tier() {
          reads += 1;
          return reads === 1 ? { ...bundle.tier } : bundle.tier;
        },
      },
      options
    );

    expect(reads).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.gates).toEqual({
      tier: false,
      coverage: true,
      periodic: true,
    });
    expect(result.findings).toEqual([
      expect.objectContaining({ code: "p1d-tier-report-invalid" }),
    ]);
  });

  it("rejects a successful report that points at an unverified artifact", () => {
    const { bundle, options } = p1dFixture();
    const forgedCoverage = {
      ...bundle.coverage,
      evidencePath: path.join(
        path.dirname(bundle.coverage.evidencePath ?? ""),
        "coverage-does-not-exist.json"
      ),
    };
    const evaluation = evaluateP1dReports(
      { ...bundle, coverage: forgedCoverage },
      options
    );

    expect(evaluation.ok).toBe(false);
    expect(evaluation.gates.coverage).toBe(false);
    expect(evaluation.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "p1d-coverage-report-invalid" }),
      ])
    );
  });

  it("rejects unknown finding severities in every P1-D report", () => {
    const invalidFinding = {
      severity: "fatal",
      code: "forged-severity",
      message: "unsupported severity must not be ignored",
    };
    const tier = validTierReport();
    const coverage = { ...validCoverageReport() };
    const periodic = validPeriodicReport();

    Reflect.set(tier, "findings", [invalidFinding]);
    Reflect.set(coverage, "findings", [invalidFinding]);
    Reflect.set(periodic, "findings", [invalidFinding]);

    const cases = [
      ["tier", tier, coverage, periodic],
      ["coverage", validTierReport(), coverage, validPeriodicReport()],
      ["periodic", validTierReport(), validCoverageReport(), periodic],
    ] as const;

    for (const [gate, tierReport, coverageReport, periodicReport] of cases) {
      const evaluation = evaluateP1dReportsWithFixture({
        schemaVersion: P1D_REPORT_SCHEMA_VERSION,
        tier: tierReport,
        coverage: coverageReport,
        periodic: periodicReport,
      });

      expect(evaluation.ok, gate).toBe(false);
      expect(evaluation.gates[gate], gate).toBe(false);
      expect(evaluation.findings, gate).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: `p1d-${gate}-report-invalid`,
          }),
        ])
      );
    }
  });

  it("fails closed on missing, unsupported, failed and inconsistent reports", () => {
    const missing = evaluateP1dReportsWithFixture({
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
    });

    expect(missing.ok).toBe(false);
    expect(missing.gates).toEqual({
      tier: false,
      coverage: false,
      periodic: false,
    });
    expect(missing.findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining([
        "p1d-tier-evidence-missing",
        "p1d-coverage-evidence-missing",
        "p1d-periodic-evidence-missing",
      ])
    );

    expect(evaluateP1dReportsWithFixture(null).findings).toEqual([
      expect.objectContaining({ code: "p1d-report-bundle-missing" }),
    ]);

    const unsupported = evaluateP1dReportsWithFixture({
      schemaVersion: 99,
      tier: validTierReport(),
      coverage: validCoverageReport(),
      periodic: validPeriodicReport(),
    });

    expect(unsupported.ok).toBe(false);
    expect(unsupported.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "p1d-schema-unsupported" }),
      ])
    );

    const tier = validTierReport();
    const forgedTier = evaluateP1dReportsWithFixture({
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      tier: { ...tier, summary: { ...tier.summary, cases: 0 } },
      coverage: validCoverageReport(),
      periodic: validPeriodicReport(),
    });

    expect(forgedTier.ok).toBe(false);
    expect(forgedTier.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "p1d-tier-report-invalid" }),
      ])
    );

    const forgedCoverage = evaluateP1dReportsWithFixture({
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      tier: validTierReport(),
      coverage: { ...validCoverageReport(), evidencePath: null },
      periodic: validPeriodicReport(),
    });

    expect(forgedCoverage.ok).toBe(false);
    expect(forgedCoverage.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "p1d-coverage-report-invalid" }),
      ])
    );

    const killed = mutationResult("mutant/unified-killed", {
      mutant: { kind: "assertion-failed", executedTests: 2, failedTests: 1 },
    });
    const escaped = mutationResult("mutant/unified-escaped");
    const failedPeriodic = evaluatePeriodicMutationRun([killed, escaped]);

    const rejectedPeriodic = evaluateP1dReportsWithFixture({
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      tier: validTierReport(),
      coverage: validCoverageReport(),
      periodic: failedPeriodic,
    });

    expect(rejectedPeriodic.ok).toBe(false);
    expect(rejectedPeriodic.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "p1d-periodic-failed" }),
      ])
    );
  });

  it("rejects periodic reports whose full-kill summary is internally contradictory", () => {
    const periodic = validPeriodicReport();
    const contradictory: readonly [string, object][] = [
      [
        "invalid original collection",
        {
          invalidOriginals: [mutationResult("mutant/invalid-original")],
        },
      ],
      [
        "infrastructure failure collection",
        {
          infrastructureFailures: [mutationResult("mutant/infrastructure")],
        },
      ],
      [
        "not executed collection",
        { notExecuted: [mutationResult("mutant/not-executed")] },
      ],
      ["missing executed kill rate", { executedKillRate: null }],
      [
        "contradictory counters",
        {
          counts: {
            ...periodic.summary.counts,
            detected: 0,
            invalidOriginal: 1,
          },
        },
      ],
    ];

    for (const [label, summaryPatch] of contradictory) {
      const evaluation = evaluateP1dReportsWithFixture({
        schemaVersion: P1D_REPORT_SCHEMA_VERSION,
        tier: validTierReport(),
        coverage: validCoverageReport(),
        periodic: {
          ...periodic,
          summary: { ...periodic.summary, ...summaryPatch },
        },
      });

      expect(evaluation.ok, label).toBe(false);
      expect(evaluation.gates.periodic, label).toBe(false);
      expect(evaluation.findings, label).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "p1d-periodic-report-invalid" }),
        ])
      );
    }
  });

  it("accepts complete tier lanes and rejects forged or inconsistent lane lists", () => {
    const tier = validTierReport();
    const definition = getTierDefinition("full-vv");

    expect(definition?.lanes).toBeDefined();
    expect(tier.lanes.map((lane) => lane.laneId)).toEqual([
      ...(definition?.lanes ?? []),
    ]);

    const accepted = evaluateP1dReportsWithFixture({
      schemaVersion: P1D_REPORT_SCHEMA_VERSION,
      tier,
      coverage: validCoverageReport(),
      periodic: validPeriodicReport(),
    });

    expect(accepted.ok).toBe(true);
    expect(accepted.gates.tier).toBe(true);

    const firstLane = tier.lanes[0];
    const secondLane = tier.lanes[1];
    const lastLane = tier.lanes.at(-1);

    if (!firstLane || !secondLane || !lastLane) {
      throw new Error("valid tier report has too few lanes");
    }

    const forgedCases: [string, TierReport][] = [
      ["forged single-lane full-vv bundle", { ...tier, lanes: [firstLane] }],
      [
        "single lane with matching summary total",
        {
          ...tier,
          lanes: [firstLane],
          summary: { ...tier.summary, total: 1, passed: 1 },
        },
      ],
      [
        "missing lane",
        {
          ...tier,
          lanes: tier.lanes.slice(0, -1),
          summary: {
            ...tier.summary,
            total: tier.summary.total - 1,
            passed: tier.summary.passed - 1,
          },
        },
      ],
      [
        "unknown lane",
        {
          ...tier,
          lanes: [
            ...tier.lanes.slice(0, -1),
            { ...lastLane, laneId: "test/unknown" },
          ],
        },
      ],
      [
        "duplicate lane",
        {
          ...tier,
          lanes: [firstLane, { ...secondLane, laneId: firstLane.laneId }],
        },
      ],
    ];

    for (const [label, forged] of forgedCases) {
      const evaluation = evaluateP1dReportsWithFixture({
        schemaVersion: P1D_REPORT_SCHEMA_VERSION,
        tier: forged,
        coverage: validCoverageReport(),
        periodic: validPeriodicReport(),
      });

      expect(evaluation.ok, label).toBe(false);
      expect(evaluation.gates.tier, label).toBe(false);
      expect(evaluation.findings, label).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "p1d-tier-report-invalid" }),
        ])
      );
    }
  });

  it("rejects NaN, infinite, fractional, negative and missing tier telemetry", () => {
    const baseTier = validTierReport();
    const evaluateTier = (
      tier: TierReport,
      schemaVersion = P1D_REPORT_SCHEMA_VERSION
    ) =>
      evaluateP1dReportsWithFixture({
        schemaVersion,
        tier,
        coverage: validCoverageReport(),
        periodic: validPeriodicReport(),
      });

    type SummaryNumberField = "cases" | "rssBytes" | "skipped" | "seed";
    type LaneNumberField =
      | "cases"
      | "rssBytes"
      | "skipped"
      | "seed"
      | "durationMs";
    const summaryFields: readonly SummaryNumberField[] = [
      "cases",
      "rssBytes",
      "skipped",
      "seed",
    ];
    const laneFields: readonly LaneNumberField[] = [
      "cases",
      "rssBytes",
      "skipped",
      "seed",
    ];

    const withSummary = (
      field: SummaryNumberField,
      value: number
    ): TierReport => {
      const summary = { ...baseTier.summary };

      if (field === "seed") {
        summary.seed = value;
      } else if (field === "rssBytes") {
        summary.rssBytes = value;
      } else if (field === "cases") {
        summary.cases = value;
      } else {
        summary.skipped = value;
      }

      return { ...baseTier, summary };
    };

    for (const field of summaryFields) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
        const evaluation = evaluateTier(withSummary(field, value));

        expect(evaluation.ok, `summary.${field}=${String(value)}`).toBe(false);
        expect(evaluation.gates.tier).toBe(false);
        expect(
          evaluation.findings.some(
            (finding) =>
              finding.severity === "error" &&
              finding.code === "p1d-tier-report-invalid"
          )
        ).toBe(true);
      }
    }

    const firstLane = baseTier.lanes[0];

    if (!firstLane) {
      throw new Error("valid tier report has no lane telemetry");
    }

    const withLane = (field: LaneNumberField, value: number): TierReport => {
      const lane = { ...firstLane };

      lane[field] = value;

      return {
        ...baseTier,
        lanes: [lane, ...baseTier.lanes.slice(1)],
      };
    };

    for (const field of laneFields) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
        const evaluation = evaluateTier(withLane(field, value));

        expect(evaluation.ok, `lane.${field}=${String(value)}`).toBe(false);
        expect(evaluation.gates.tier).toBe(false);
      }
    }

    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const evaluation = evaluateTier(withLane("durationMs", value));

      expect(evaluation.ok, `lane.durationMs=${String(value)}`).toBe(false);
      expect(evaluation.gates.tier).toBe(false);
    }

    // SAFETY: intentionally supplies missing telemetry to assert fail-closed validation.
    const summaryWithoutRss = { ...baseTier.summary };
    Reflect.deleteProperty(summaryWithoutRss, "rssBytes");
    const missingSummary = evaluateTier({
      ...baseTier,
      summary: summaryWithoutRss,
    });

    expect(missingSummary.ok).toBe(false);
    expect(missingSummary.gates.tier).toBe(false);

    // SAFETY: intentionally supplies missing telemetry to assert fail-closed validation.
    const laneWithoutRss = { ...firstLane };
    Reflect.deleteProperty(laneWithoutRss, "rssBytes");
    const missingLaneField = evaluateTier({
      ...baseTier,
      lanes: [laneWithoutRss, ...baseTier.lanes.slice(1)],
    });

    expect(missingLaneField.ok).toBe(false);
    expect(missingLaneField.gates.tier).toBe(false);
  });
});

describe("behavior differential comparability", () => {
  it("treats timed-out executions as non-comparable instead of matched", () => {
    const ctx = laneContext({
      ...DEFAULT_CONFIG,
      execute: { ...DEFAULT_CONFIG.execute, timeoutMs: 20 },
    });
    const bothTimedOut = compareBehavior(
      ctx,
      "while (true) {}",
      "while (true) {}"
    );

    expect(bothTimedOut.original.timedOut).toBe(true);
    expect(bothTimedOut.transformed.timedOut).toBe(true);
    expect(bothTimedOut.comparable).toBe(false);
    expect(bothTimedOut.matched).toBe(false);

    const mixedTimeout = compareBehavior(ctx, "while (true) {}", "1;");

    expect(mixedTimeout.comparable).toBe(false);
    expect(mixedTimeout.matched).toBe(false);

    const terminating = compareBehavior(
      ctx,
      "console.log('same'); 1;",
      "console.log('same'); 1;"
    );

    expect(terminating.original.timedOut).toBe(false);
    expect(terminating.transformed.timedOut).toBe(false);
    expect(terminating.comparable).toBe(true);
    expect(terminating.matched).toBe(true);

    const mismatched = compareBehavior(ctx, "1;", "2;");

    expect(mismatched.comparable).toBe(true);
    expect(mismatched.matched).toBe(false);
  });
});
