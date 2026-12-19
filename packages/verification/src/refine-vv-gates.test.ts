import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { JsonObject } from "@cj/engine/hash.js";
import {
  PINNED_PROBE_IDS,
  PINNED_PROBE_SET_HASH,
  PROOF_OBLIGATIONS,
} from "@cj/engine/verify/index.js";
import { afterAll, describe, expect, it } from "vitest";

import { hashJson } from "./vv/harness/stable.js";
import {
  CORPUS_FLOOR_PATH,
  checkCorpusFloor,
  loadCorpusFloor,
  parseVitestFileCounts,
  refreshCorpusFloorManifest,
} from "./vv/test-lanes/corpus-floor.js";
import { parseCoverageReport } from "./vv/test-lanes/coverage.js";
import { adjudicationFindings } from "./vv/validate/adjudication.js";
import {
  checkEngineProofObligations,
  proofObligationMetadataMatches,
} from "./vv/validate/engine.js";
import type { EngineProbeReport } from "./vv/validate/engine.js";
import { rebuildContractPassed } from "./vv/validate/rebuild.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cj-refine-vv-gates-"));
  tempDirs.push(dir);
  return dir;
}

function writeBaseline(cwd: string, files: { [name: string]: number }) {
  const target = path.join(cwd, CORPUS_FLOOR_PATH);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${JSON.stringify({ schemaVersion: 1, files })}\n`,
    "utf-8"
  );
}

describe("adjudication span symmetry and range", () => {
  const binding = { inputHash: "sha256:input" };

  function makeDecision(start: number | null, end: number | null) {
    const location = {
      pass: "restore",
      kind: "statement",
      nodeType: "ExpressionStatement",
      start,
      end,
      ordinal: 0,
    };

    return {
      anchorId: hashJson(location),
      ...location,
      verdict: "accept",
      check: "safe",
      code: null,
    };
  }

  function makeAudit(decisions: ReturnType<typeof makeDecision>[]) {
    const summary = {
      total: decisions.length,
      accept: decisions.length,
      reject: 0,
      defer: 0,
      conflicts: 0,
      suppressed: 0,
      truncated: false,
    };

    return {
      schemaVersion: 1,
      summary,
      hash: `sha256:${hashJson({
        schemaVersion: 1,
        summary,
        decisions,
        binding,
      })}`,
      decisions,
    };
  }

  it("accepts null/null and ordered non-negative spans", () => {
    for (const [start, end] of [
      [null, null],
      [0, 0],
      [0, 1],
      [1, 5],
    ] as const) {
      const audit = makeAudit([makeDecision(start, end)]);

      expect(
        adjudicationFindings(audit, { mode: "full", binding }),
        `${String(start)}..${String(end)}`
      ).toEqual([]);
    }
  });

  it("rejects asymmetric, negative, and inverted spans", () => {
    for (const [start, end] of [
      [null, 0],
      [0, null],
      [-1, 0],
      [0, -1],
      [2, 1],
    ] as const) {
      const audit = makeAudit([makeDecision(start, end)]);

      expect(
        adjudicationFindings(audit, { mode: "full", binding }),
        `${String(start)}..${String(end)}`
      ).toEqual([
        expect.objectContaining({
          code: "adjudication-span",
          severity: "error",
        }),
      ]);
    }
  });
});

describe("coverage-final structural validation", () => {
  function finalReport(file: {
    statementMap: JsonObject;
    s: JsonObject;
    f?: JsonObject;
    b?: JsonObject;
  }) {
    return {
      "packages/core/src/a.ts": {
        statementMap: file.statementMap,
        s: file.s,
        f: file.f ?? {},
        b: file.b ?? {},
      },
    };
  }

  type FinalReport = ReturnType<typeof finalReport>;

  it("derives exact line coverage for valid reports including long spans", () => {
    const parsed = parseCoverageReport(
      finalReport({
        statementMap: {
          "0": { start: { line: 1 }, end: { line: 2 } },
          "1": { start: { line: 3 }, end: { line: 3 } },
        },
        s: { "0": 1, "1": 0 },
        f: { "0": 2 },
        b: { "0": [1, 0, 1] },
      }),
      "istanbul"
    );

    expect(parsed.kind).toBe("final");
    expect(parsed.files["packages/core/src/a.ts"]).toEqual({
      lines: { covered: 2, total: 3 },
      branches: { covered: 2, total: 3 },
      functions: { covered: 1, total: 1 },
      statements: { covered: 1, total: 2 },
    });

    const longSpan = parseCoverageReport(
      finalReport({
        statementMap: {
          "0": { start: { line: 1 }, end: { line: 1000 } },
        },
        s: { "0": 1 },
      }),
      "istanbul"
    );

    expect(longSpan.files["packages/core/src/a.ts"]?.lines).toEqual({
      covered: 1000,
      total: 1000,
    });
  });

  it("rejects malformed maps, locations, and non-integer hit counts", () => {
    const cases: {
      label: string;
      report: FinalReport;
      message: RegExp;
    }[] = [
      {
        label: "missing statementMap location",
        report: finalReport({ statementMap: {}, s: { "0": 1 } }),
        message: /missing statementMap location/u,
      },
      {
        label: "unknown statementMap entry",
        report: finalReport({
          statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
          s: {},
        }),
        message: /references unknown statement/u,
      },
      {
        label: "malformed statement location",
        report: finalReport({
          statementMap: { "0": "bad-location" },
          s: { "0": 1 },
        }),
        message: /invalid statement location/u,
      },
      {
        label: "negative line range",
        report: finalReport({
          statementMap: { "0": { start: { line: -1 }, end: { line: 1 } } },
          s: { "0": 1 },
        }),
        message: /invalid statement line range/u,
      },
      {
        label: "inverted line range",
        report: finalReport({
          statementMap: { "0": { start: { line: 5 }, end: { line: 4 } } },
          s: { "0": 1 },
        }),
        message: /invalid statement line range/u,
      },
      {
        label: "negative statement hits",
        report: finalReport({
          statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
          s: { "0": -1 },
        }),
        message: /invalid statement count/u,
      },
      {
        label: "fractional branch hits",
        report: finalReport({
          statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
          s: { "0": 1 },
          b: { "0": [1, 0.5] },
        }),
        message: /invalid branch count/u,
      },
      {
        label: "string function hits",
        report: finalReport({
          statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
          s: { "0": 1 },
          f: { "0": "2" },
        }),
        message: /invalid function count/u,
      },
    ];

    for (const { label, report, message } of cases) {
      expect(() => parseCoverageReport(report, "istanbul"), label).toThrow(
        message
      );
    }
  });
});

describe("test manifest validation", () => {
  const A = "packages/verification/src/a.test.ts";
  const B = "packages/verification/src/b.test.ts";

  it("rejects duplicate normalized baseline entries", () => {
    const cwd = makeTempDir();

    writeBaseline(cwd, { [A]: 1 });
    expect(loadCorpusFloor(cwd)).toEqual({
      available: true,
      files: { [A]: 1 },
      reason: null,
    });

    for (const files of [
      { [A]: 1, [`./${A}`]: 1 },
      { [A]: 1, [A.replaceAll("/", "\\")]: 1 },
    ]) {
      writeBaseline(cwd, files);
      expect(loadCorpusFloor(cwd), JSON.stringify(files)).toEqual({
        available: false,
        files: {},
        reason: "test-baseline-invalid",
      });
    }
  });

  it("rejects duplicated, outside-root, or malformed vitest report entries", () => {
    const cwd = makeTempDir();
    const outside = path.join(cwd, "packages/other/a.test.ts");

    expect(() =>
      parseVitestFileCounts(
        {
          testResults: [
            { name: A, assertionResults: [{ status: "passed" }] },
            { name: path.join(cwd, A), assertionResults: [] },
          ],
        },
        cwd
      )
    ).toThrow(/duplicate vitest testResults entry/u);

    expect(() =>
      parseVitestFileCounts({ testResults: [{ name: outside }] }, cwd)
    ).toThrow(/outside packages\/verification\/src/u);

    expect(() =>
      parseVitestFileCounts({ testResults: [{ name: A }] }, cwd)
    ).toThrow(/missing assertionResults/u);

    expect(() =>
      parseVitestFileCounts(
        {
          testResults: [{ name: A, assertionResults: [{ status: 1 }] }],
        },
        cwd
      )
    ).toThrow(/malformed assertionResults/u);

    expect(
      parseVitestFileCounts(
        {
          testResults: [
            {
              name: path.join(cwd, A),
              assertionResults: [
                { status: "passed" },
                { status: "failed" },
                { status: "pending" },
              ],
            },
            { name: B, assertionResults: [{ status: "passed" }] },
          ],
        },
        cwd
      )
    ).toEqual({ [A]: 2, [B]: 1 });
  });

  it("rejects unsafe or duplicate discovered paths and invalid floor names", () => {
    const cwd = makeTempDir();

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: [A, A],
        counts: { [A]: 1 },
      })
    ).toThrow(/duplicate discovered test file/u);

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: ["../outside.test.ts"],
        counts: { "../outside.test.ts": 1 },
      })
    ).toThrow(/outside packages\/verification\/src/u);

    expect(
      checkCorpusFloor(
        [{ name: A, tests: 1 }],
        {
          available: true,
          files: { [A]: 1, [`./${A}`]: 1 },
          reason: null,
        },
        { discovered: [A] }
      )
    ).toEqual([
      expect.objectContaining({
        code: "test-baseline-invalid",
        file: `./${A}`,
      }),
    ]);
  });
});

describe("engine proof-obligation metadata", () => {
  function obligationMetadata() {
    return PROOF_OBLIGATIONS.map(({ id, title, probes, testFiles, lanes }) => ({
      id,
      title,
      probes: probes.map(({ id: probeId, category }) => ({
        id: probeId,
        category,
      })),
      testFiles: [...testFiles],
      lanes: [...lanes],
    }));
  }

  function reportFor(obligations: ReturnType<typeof obligationMetadata>) {
    return {
      runtime: "quickjs",
      configHash: "fixture",
      environmentHash: "fixture",
      probeSetHash: PINNED_PROBE_SET_HASH,
      total: PINNED_PROBE_IDS.length,
      passed: PINNED_PROBE_IDS.length,
      failed: 0,
      status: "pass",
      durationMs: 0,
      groups: {},
      results: [],
      proofObligations: {
        status: "pass" as const,
        obligations,
        issues: [],
      },
      digest: "fixture",
    } satisfies EngineProbeReport;
  }

  function runCheck(report: EngineProbeReport) {
    const findings: Parameters<typeof checkEngineProofObligations>[2] = [];
    const checks: Parameters<typeof checkEngineProofObligations>[3] = [];
    const ok = checkEngineProofObligations("quickjs", report, findings, checks);

    return { ok, findings, checks };
  }

  it("accepts exact metadata matching PROOF_OBLIGATIONS", () => {
    const metadata = obligationMetadata();

    expect(proofObligationMetadataMatches(metadata)).toBe(true);
    const result = runCheck(reportFor(metadata));

    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        id: "engine/quickjs/proof-obligations",
        status: "pass",
      })
    );
  });

  it("rejects forged metadata with the same obligation count", () => {
    const mutations: {
      label: string;
      mutate: (obligations: ReturnType<typeof obligationMetadata>) => void;
    }[] = [
      {
        label: "title",
        mutate: (obligations) => {
          const first = obligations[0];

          if (first) {
            first.title = "forged title";
          }
        },
      },
      {
        label: "probe id",
        mutate: (obligations) => {
          const probe = obligations[0]?.probes[0];

          if (probe) {
            probe.id = "forged.probe";
          }
        },
      },
      {
        label: "test files",
        mutate: (obligations) => {
          const first = obligations[0];

          if (first) {
            first.testFiles.push("packages/forged.test.ts");
          }
        },
      },
      {
        label: "order",
        mutate: (obligations) => {
          const [first, second, ...rest] = obligations;

          if (first && second) {
            obligations.splice(0, 2, second, first, ...rest);
          }
        },
      },
    ];

    for (const { label, mutate } of mutations) {
      const metadata = obligationMetadata();
      mutate(metadata);

      expect(proofObligationMetadataMatches(metadata), label).toBe(false);
      const result = runCheck(reportFor(metadata));

      expect(result.ok, label).toBe(false);
      expect(result.findings, label).toContainEqual(
        expect.objectContaining({
          severity: "error",
          code: "engine-proof-obligation-failed",
        })
      );
    }
  });
});

describe("rebuild contract completeness", () => {
  it("accepts complete passing contracts", () => {
    expect(
      rebuildContractPassed({
        parse: "pass",
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "pass",
      })
    ).toBe(true);
    expect(
      rebuildContractPassed({
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "pass",
      })
    ).toBe(true);
    expect(
      rebuildContractPassed({
        parse: "pass",
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "pass",
        internalBindings: "pass",
      })
    ).toBe(true);
  });

  it("rejects empty, incomplete, failing, or malformed contracts", () => {
    for (const contract of [
      {},
      { parse: "pass", moduleLinkage: "pass", programBindings: "pass" },
      {
        parse: "pass",
        directives: "fail",
        moduleLinkage: "pass",
        programBindings: "pass",
      },
      {
        parse: "pass",
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "pass",
        internalBindings: "fail",
      },
      null,
      [],
      "pass",
    ]) {
      expect(rebuildContractPassed(contract), JSON.stringify(contract)).toBe(
        false
      );
    }
  });
});
