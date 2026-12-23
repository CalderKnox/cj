import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import {
  PINNED_PROBE_IDS,
  PINNED_PROBE_SET_HASH,
  PROOF_OBLIGATIONS,
} from "@cj/engine/verify/index.js";
import { isValidLintReport } from "@cj/restore/output-lint.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { formatLane } from "./vv/checks/format.js";
import { lintLane } from "./vv/checks/lint.js";
import { ontologyLane } from "./vv/checks/ontology.js";
import { outputLintLane } from "./vv/checks/output-lint.js";
import { DEFAULT_CONFIG, mergeConfig } from "./vv/config.js";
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

interface CommandStubResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  error: { code: string; message: string } | null;
  durationMs: number;
  signal: string | null;
}

const commandState = vi.hoisted(() => {
  const result: CommandStubResult = {
    ok: true,
    status: 0,
    stdout: '{"diagnostics":[]}',
    stderr: "",
    error: null,
    durationMs: 1,
    signal: null,
  };

  return { result };
});

vi.mock(import("./vv/harness/commands.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    runNodeBin: () => commandState.result,
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  setCommandResult();
});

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

function setCommandResult(overrides: Partial<CommandStubResult> = {}) {
  commandState.result = {
    ok: true,
    status: 0,
    stdout: JSON.stringify({ diagnostics: [] }),
    stderr: "",
    error: null,
    durationMs: 1,
    signal: null,
    ...overrides,
  };
  commandState.result.ok =
    commandState.result.status === 0 &&
    !commandState.result.error &&
    !commandState.result.signal;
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

interface OntologyBatchOverrides {
  validate?: JsonObject | null;
  lint?: JsonObject | null;
  shacl?: JsonObject | null;
}

function ontologyBatchStdout(overrides: OntologyBatchOverrides = {}) {
  const cell = (value: JsonObject | null | undefined, fallback: JsonObject) => {
    if (value === null) {
      return {};
    }

    return { result: value ?? fallback };
  };
  const lines = [
    { result: { version: "test" } },
    { result: { ok: true, triples_loaded: 1 } },
    cell(overrides.validate, { ok: true, triples: 1 }),
    cell(overrides.lint, { ok: true, issue_count: 0, issues: [] }),
    cell(overrides.shacl, {
      conforms: true,
      focus_nodes: 1,
      violation_count: 0,
      violations: [],
    }),
    { result: { results: [{ file: JSON.stringify("present.js") }] } },
    ...Array.from({ length: 14 }, () => ({ result: { result: true } })),
  ];

  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

async function runOntologyBatch(overrides: OntologyBatchOverrides = {}) {
  const cwd = makeTempDir();
  const constraintsDir = path.join(cwd, "ontology", "shapes");
  fs.mkdirSync(constraintsDir, { recursive: true });
  fs.writeFileSync(path.join(constraintsDir, "cj-shapes.ttl"), "");
  fs.writeFileSync(
    path.join(constraintsDir, "cj-invariants.sparql"),
    "ASK {\n}\n".repeat(14)
  );
  fs.writeFileSync(path.join(cwd, "present.js"), "");
  const binary = path.join(cwd, "ontology-stub");
  const stdout = ontologyBatchStdout(overrides);
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\n`,
    { mode: 0o755 }
  );
  const config = mergeConfig(DEFAULT_CONFIG, {
    check: { ontology: { binary, timeoutMs: 5000 } },
  });

  return ontologyLane.run({ cwd, config });
}

describe("ontology lane batch result hardening", () => {
  it("accepts a well-formed clean batch", async () => {
    const result = await runOntologyBatch();

    expect(result.status).toBe("pass");
    expect(result.findings).toEqual([]);
    expect(result.summary).toMatchObject({
      conforms: true,
      lintIssues: 0,
      violations: 0,
    });
  });

  it("accepts the open-ontologies lint shape without an ok field", async () => {
    const result = await runOntologyBatch({
      lint: { issue_count: 0, issues: [], suppressed_count: 0 },
    });

    expect(result.status).toBe("pass");
    expect(result.findings).toEqual([]);
    expect(result.summary).toMatchObject({ lintIssues: 0 });
  });

  it("fails closed on malformed or contradictory batch results", async () => {
    const cases: {
      label: string;
      overrides: OntologyBatchOverrides;
      code: string;
    }[] = [
      {
        label: "missing shacl result",
        overrides: { shacl: null },
        code: "ontology-shacl-result-invalid",
      },
      {
        label: "empty shacl result",
        overrides: { shacl: {} },
        code: "ontology-shacl-result-invalid",
      },
      {
        label: "missing conforms",
        overrides: { shacl: { focus_nodes: 1, violations: [] } },
        code: "ontology-shacl-result-invalid",
      },
      {
        label: "malformed violations",
        overrides: { shacl: { conforms: true, violations: "bad" } },
        code: "ontology-shacl-result-invalid",
      },
      {
        label: "conforms false without violations",
        overrides: { shacl: { conforms: false } },
        code: "ontology-shacl-nonconforming",
      },
      {
        label: "conforms false with empty violations",
        overrides: { shacl: { conforms: false, violations: [] } },
        code: "ontology-shacl-nonconforming",
      },
      {
        label: "lint ok false with issues",
        overrides: {
          lint: { ok: false, issue_count: 1, issues: [{ message: "bad" }] },
        },
        code: "ontology-lint",
      },
      {
        label: "lint ok false without issues",
        overrides: { lint: { ok: false, issue_count: 0, issues: [] } },
        code: "ontology-lint",
      },
      {
        label: "lint missing issue_count",
        overrides: { lint: { ok: true, issues: [] } },
        code: "ontology-lint-result-invalid",
      },
      {
        label: "lint missing issues",
        overrides: { lint: { ok: true, issue_count: 0 } },
        code: "ontology-lint-result-invalid",
      },
      {
        label: "lint missing result",
        overrides: { lint: null },
        code: "ontology-lint-result-invalid",
      },
      {
        label: "validate missing ok",
        overrides: { validate: { triples: 1 } },
        code: "ontology-invalid",
      },
    ];

    for (const { label, overrides, code } of cases) {
      const result = await runOntologyBatch(overrides);

      expect(result.status, label).toBe("fail");
      expect(result.findings, label).toContainEqual(
        expect.objectContaining({ severity: "error", code })
      );
    }
  });

  it("still reports SHACL violations when conforms is true", async () => {
    const result = await runOntologyBatch({
      shacl: {
        conforms: true,
        focus_nodes: 1,
        violation_count: 1,
        violations: [{ message: "broken" }],
      },
    });

    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "ontology-shacl-violation",
        message: "broken",
      })
    );
  });

  it("rejects contradictory or malformed SHACL violation metadata", async () => {
    const rejected: {
      code: string;
      label: string;
      shacl: JsonObject;
    }[] = [
      {
        label: "conforms true with violation_count but no details",
        code: "ontology-shacl-violation",
        shacl: {
          conforms: true,
          focus_nodes: 1,
          violation_count: 1,
          violations: [],
        },
      },
      {
        label: "conforms true with violation_count and omitted details",
        code: "ontology-shacl-violation",
        shacl: { conforms: true, focus_nodes: 1, violation_count: 2 },
      },
      {
        label: "malformed violation_count",
        code: "ontology-shacl-result-invalid",
        shacl: {
          conforms: true,
          focus_nodes: 1,
          violation_count: "1",
          violations: [],
        },
      },
      {
        label: "malformed focus_nodes",
        code: "ontology-shacl-result-invalid",
        shacl: {
          conforms: true,
          focus_nodes: -1,
          violation_count: 0,
          violations: [],
        },
      },
    ];

    for (const entry of rejected) {
      const result = await runOntologyBatch({ shacl: entry.shacl });

      expect(result.status, entry.label).toBe("fail");
      expect(result.findings, entry.label).toContainEqual(
        expect.objectContaining({ severity: "error", code: entry.code })
      );
    }

    const accepted = await runOntologyBatch({
      shacl: {
        conforms: true,
        focus_nodes: 2,
        violation_count: 0,
        violations: [],
      },
    });

    expect(accepted.status).toBe("pass");
    expect(accepted.findings).toEqual([]);
  });
});

describe("output-lint report validation and exit accounting", () => {
  const diagnostic = {
    severity: "error",
    code: "eslint(no-debugger)",
    message: "bad",
    labels: [{ span: { line: 1 } }],
  };

  function outputLintContext() {
    const code = "var value = 1;\n";
    const outputs = new Map([["clean", "let value = 1;\n"]]);

    return {
      cwd: process.cwd(),
      config: mergeConfig(DEFAULT_CONFIG, {
        check: { lint: { timeoutMs: 5000 } },
      }),
      cases: [{ id: "clean", code }],
      transforms: {
        async get(testCase: { id: string }) {
          const output = outputs.get(testCase.id);

          if (output === undefined) {
            throw new Error("missing lint output");
          }

          return { ok: true as const, output };
        },
      },
    };
  }

  it("rejects malformed diagnostic entries", () => {
    expect(isValidLintReport({ diagnostics: [] })).toBe(true);
    expect(
      isValidLintReport({
        diagnostics: [
          {
            severity: "error",
            code: "eslint(no-debugger)",
            message: "bad",
            labels: [{ span: { line: 2 } }],
          },
        ],
      })
    ).toBe(true);
    expect(
      isValidLintReport({
        diagnostics: [{ severity: "warning", message: "Unexpected token" }],
      })
    ).toBe(true);
    expect(isValidLintReport({ diagnostics: [{ code: "rule" }] })).toBe(true);

    const malformed: JsonSerializable[] = [
      null,
      [],
      "bad",
      {},
      { diagnostics: "bad" },
      { diagnostics: [null] },
      { diagnostics: ["bad"] },
      { diagnostics: [{}] },
      {
        diagnostics: [{ severity: "fatal", code: "rule", message: "bad" }],
      },
      {
        diagnostics: [{ severity: "error", code: 1, message: "bad" }],
      },
      {
        diagnostics: [{ severity: "error", code: "rule", message: 2 }],
      },
      {
        diagnostics: [{ severity: "error", labels: [{ span: { line: 1 } }] }],
      },
      {
        diagnostics: [{ severity: "error", code: "rule", labels: "bad" }],
      },
      {
        diagnostics: [{ severity: "error", code: "rule", labels: [null] }],
      },
      {
        diagnostics: [
          {
            severity: "error",
            code: "rule",
            labels: [{ span: { line: 1.5 } }],
          },
        ],
      },
      {
        diagnostics: [
          {
            severity: "error",
            code: "rule",
            labels: [{ span: { line: -1 } }],
          },
        ],
      },
    ];

    for (const report of malformed) {
      expect(isValidLintReport(report), JSON.stringify(report)).toBe(false);
    }
  });

  it("passes status 0 without diagnostics and status 1 with diagnostics", async () => {
    setCommandResult({
      status: 0,
      stdout: JSON.stringify({ diagnostics: [] }),
    });
    const clean = await outputLintLane.run(outputLintContext());

    expect(clean.status).toBe("pass");
    expect(clean.findings).toEqual([]);

    setCommandResult({
      status: 1,
      stdout: JSON.stringify({ diagnostics: [diagnostic] }),
    });
    const inherited = await outputLintLane.run(outputLintContext());

    expect(inherited.status).toBe("pass");
    expect(inherited.summary).toMatchObject({
      diagnostics: 1,
      inherited: 1,
      errors: 0,
      warnings: 0,
    });
    expect(inherited.findings).toContainEqual(
      expect.objectContaining({
        severity: "info",
        code: "output-lint-inherited",
      })
    );
  });

  it("fails when exit status, error, or signal contradicts the report", async () => {
    const cases: { label: string; overrides: Partial<CommandStubResult> }[] = [
      {
        label: "status 0 with diagnostics",
        overrides: {
          status: 0,
          stdout: JSON.stringify({ diagnostics: [diagnostic] }),
        },
      },
      {
        label: "status 1 without diagnostics",
        overrides: {
          status: 1,
          stdout: JSON.stringify({ diagnostics: [] }),
        },
      },
      {
        label: "status 2 without diagnostics",
        overrides: {
          status: 2,
          stdout: JSON.stringify({ diagnostics: [] }),
        },
      },
      {
        label: "status null",
        overrides: {
          status: null,
          stdout: JSON.stringify({ diagnostics: [] }),
        },
      },
      {
        label: "spawn error",
        overrides: {
          status: 0,
          stdout: JSON.stringify({ diagnostics: [] }),
          error: { code: "ETIMEDOUT", message: "timed out" },
        },
      },
      {
        label: "signal",
        overrides: {
          status: 0,
          stdout: JSON.stringify({ diagnostics: [] }),
          signal: "SIGKILL",
        },
      },
    ];

    for (const { label, overrides } of cases) {
      setCommandResult(overrides);
      const result = await outputLintLane.run(outputLintContext());

      expect(result.status, label).toBe("fail");
      expect(result.findings, label).toContainEqual(
        expect.objectContaining({
          severity: "error",
          code: "output-lint-tool-error",
        })
      );
    }
  });

  it("fails closed when diagnostics are malformed in a status 0 report", async () => {
    setCommandResult({
      status: 0,
      stdout: JSON.stringify({ diagnostics: [{}] }),
    });
    const result = await outputLintLane.run(outputLintContext());

    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "output-lint-report-missing",
      })
    );
  });
});

describe("format and lint scan root validation", () => {
  function scanConfig(roots: string[]) {
    return mergeConfig(DEFAULT_CONFIG, {
      check: {
        format: { roots, timeoutMs: 1000 },
        lint: { roots, maxErrors: 0, maxWarnings: 0, timeoutMs: 1000 },
      },
    });
  }

  it("fails format and lint lanes when a configured root is missing", async () => {
    const cwd = makeTempDir();
    const config = scanConfig(["missing-root"]);

    for (const lane of [formatLane, lintLane]) {
      const result = await lane.run({ cwd, config });

      expect(result.status, lane.id).toBe("fail");
      expect(result.findings, lane.id).toContainEqual(
        expect.objectContaining({
          severity: "error",
          code: "check-root-missing",
          file: "missing-root",
        })
      );
    }
  });

  it("passes format and lint lanes when configured roots exist", async () => {
    const cwd = makeTempDir();

    fs.mkdirSync(path.join(cwd, "src"));
    setCommandResult({
      status: 0,
      stdout: JSON.stringify({ diagnostics: [] }),
    });
    const config = scanConfig(["src"]);

    for (const lane of [formatLane, lintLane]) {
      const result = await lane.run({ cwd, config });

      expect(result.status, lane.id).toBe("pass");
      expect(result.summary.missingRoots, lane.id).toBe(0);
    }
  });
});
