import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { CheckContext, CheckLane } from "./vv/checks/shared.js";
import { DEFAULT_CONFIG, mergeConfig } from "./vv/config.js";
import { createAnalyzer } from "./vv/harness/static-analysis.js";
import { createTransformCache } from "./vv/harness/transform.js";
import {
  emptyLaneRun,
  laneHasFailures,
  runLane,
  runLaneSet,
  summarizeLaneResults,
} from "./vv/lanes.js";
import type { TestLaneContext } from "./vv/test-lanes/helpers.js";

// SAFETY: the mocked command result is mutated per test with the exact
// CommandResult error shape; the assertion pins the nullable field type.
const commandState = vi.hoisted(() => ({
  result: {
    ok: false,
    status: 0,
    stdout: "",
    stderr: "",
    error: null as { code: string; message: string } | null,
    durationMs: 0,
  },
}));

vi.mock(import("./vv/harness/commands.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    runNodeBin: () => commandState.result,
  };
});

import { apiCompatLane, captureApi } from "./vv/checks/api-compat.js";
import { codeSmellLane } from "./vv/checks/code-smell.js";
import { complexityLane } from "./vv/checks/complexity.js";
import { deadCodeLane } from "./vv/checks/dead-code.js";
import { documentationLane } from "./vv/checks/documentation.js";
import { duplicateLane } from "./vv/checks/duplicate.js";
import { hasValidLintReport, lintLane } from "./vv/checks/lint.js";
import { outputLintLane } from "./vv/checks/output-lint.js";
import { staticLane } from "./vv/checks/static.js";
import { syntaxLane } from "./vv/checks/syntax.js";
import { compilationLane } from "./vv/test-lanes/compilation.js";
import {
  checkCorpusFloor,
  loadCorpusFloor,
} from "./vv/test-lanes/corpus-floor.js";
import { differentialLane } from "./vv/test-lanes/differential.js";
import { fuzzLane } from "./vv/test-lanes/fuzz.js";
import { propertyLane } from "./vv/test-lanes/property.js";
import { analysisLane, moduleLane } from "./vv/test-lanes/suite-groups.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-wave7-vv-gates-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);

  return dir;
}

function writeFile(cwd: string, relative: string, content: string) {
  const file = path.join(cwd, relative);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf-8");

  return file;
}

type MergeOverride = Parameters<typeof mergeConfig>[1];

function makeConfig(override: MergeOverride = {}) {
  return mergeConfig(DEFAULT_CONFIG, override);
}

function makeLaneContext(
  overrides: {
    config?: ReturnType<typeof makeConfig>;
    cases?: TestLaneContext["cases"];
    suiteResult?: TestLaneContext["suiteResult"];
  } = {}
) {
  const config = overrides.config ?? makeConfig();
  const context = {
    config,
    cases: overrides.cases ?? [],
    transforms: createTransformCache({
      deobfuscateAsync: async (code) => code,
    }),
    analyze: createAnalyzer(),
    suiteResult: overrides.suiteResult,
  };

  return context satisfies TestLaneContext;
}

describe("output-lint fail-closed coverage", () => {
  it("fails when every case transform is skipped", async () => {
    const cases = [
      { id: "fails", code: "var a = 1;" },
      { id: "throws", code: "var b = 2;" },
    ];
    const context = {
      cwd: process.cwd(),
      config: makeConfig(),
      cases,
      transforms: {
        async get(testCase: { id: string }) {
          if (testCase.id === "throws") {
            throw new Error("transform exploded");
          }

          return {
            ok: false as const,
            error: { name: "Error", message: "transform failed" },
          };
        },
      },
    };
    const result = await outputLintLane.run(context);

    expect(result.status).toBe("fail");
    expect(result.summary).toMatchObject({ linted: 0, skipped: 2 });
    expect(result.findings).toEqual([
      expect.objectContaining({ code: "output-lint-no-lintable-outputs" }),
    ]);
  });

  it("fails when no corpus cases are available", async () => {
    const context = {
      cwd: process.cwd(),
      config: makeConfig(),
      cases: [],
      transforms: {
        async get() {
          return { ok: true as const, output: "var a = 1;" };
        },
      },
    };
    const result = await outputLintLane.run(context);

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual([
      expect.objectContaining({ code: "output-lint-no-cases" }),
    ]);
  });
});

describe("api-compat baseline and arity hardening", () => {
  function apiContext(cwd: string) {
    return {
      cwd,
      config: makeConfig({ check: { apiBaseline: "api.json" } }),
    } satisfies CheckContext;
  }

  it("fails closed on empty surfaces, empty exports and invalid arities", async () => {
    const cwd = makeTempDir();
    const documents = [
      '{"schemaVersion":1,"surfaces":{}}',
      '{"schemaVersion":1,"surfaces":{"library":{}}}',
      '{"schemaVersion":1,"surfaces":{"library":{"f":{"type":"function","arity":1.5}}}}',
      '{"schemaVersion":1,"surfaces":{"library":{"f":{"type":"function","arity":-1}}}}',
      '{"schemaVersion":1,"surfaces":{"library":{"f":{"type":"function","arity":1e999}}}}',
      '{"schemaVersion":1,"surfaces":{"library":{"f":{"type":"function","arity":null}}}}',
      '{"schemaVersion":1,"surfaces":{"library":{"f":{"type":"number","arity":0}}}}',
    ];

    for (const document of documents) {
      writeFile(cwd, "api.json", document);

      const result = await apiCompatLane.run(apiContext(cwd));

      expect(result.status, document).toBe("fail");
      expect(result.findings, document).toEqual([
        expect.objectContaining({ code: "api-baseline-invalid" }),
      ]);
    }
  });

  it("fails when a required surface is missing from the baseline", async () => {
    const cwd = makeTempDir();
    const snapshot = await captureApi();

    writeFile(
      cwd,
      "api.json",
      JSON.stringify({
        schemaVersion: 1,
        surfaces: { library: snapshot.surfaces.library },
      })
    );

    const result = await apiCompatLane.run(apiContext(cwd));

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "api-baseline-surface-missing" }),
      ])
    );
  });
});

describe("lint report and exit hardening", () => {
  it("validates diagnostic entries and severities", () => {
    expect(hasValidLintReport({ diagnostics: [] })).toBe(true);
    expect(
      hasValidLintReport({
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
    expect(hasValidLintReport({ diagnostics: [null] })).toBe(false);
    expect(hasValidLintReport({ diagnostics: ["bad"] })).toBe(false);
    expect(hasValidLintReport({ diagnostics: [{}] })).toBe(false);
    expect(hasValidLintReport({ diagnostics: [{ severity: "fatal" }] })).toBe(
      false
    );
    expect(
      hasValidLintReport({
        diagnostics: [{ severity: "error", code: 1 }],
      })
    ).toBe(false);
    expect(
      hasValidLintReport({
        diagnostics: [{ severity: "error", labels: "bad" }],
      })
    ).toBe(false);
    expect(
      hasValidLintReport({
        diagnostics: [{ severity: "error", labels: [{ span: { line: 1.5 } }] }],
      })
    ).toBe(false);
  });

  it("fails when a nonzero exit is not accounted for by diagnostics", async () => {
    const config = makeConfig({
      check: {
        lint: { roots: [], maxErrors: 0, maxWarnings: 5, timeoutMs: 1000 },
      },
    });
    commandState.result = {
      ...commandState.result,
      status: 2,
      stdout: JSON.stringify({
        diagnostics: [{ severity: "warning", code: "rule", message: "warn" }],
      }),
    };

    const result = await lintLane.run({ cwd: process.cwd(), config });

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "lint-exit-unaccounted" }),
      ])
    );
  });

  it("fails a clean exit that still reports errors", async () => {
    const config = makeConfig({
      check: {
        lint: { roots: [], maxErrors: 2, maxWarnings: 2, timeoutMs: 1000 },
      },
    });
    commandState.result = {
      ...commandState.result,
      status: 0,
      stdout: JSON.stringify({
        diagnostics: [{ severity: "error", code: "rule", message: "err" }],
      }),
    };

    const result = await lintLane.run({ cwd: process.cwd(), config });

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "lint-exit-unaccounted" }),
      ])
    );
  });
});

describe("quality lane parse failures", () => {
  it("fails closed instead of skipping unparseable source files", async () => {
    const cwd = makeTempDir();

    writeFile(cwd, "packages/app/src/broken.ts", "function (");

    const runs: {
      name: string;
      lane: CheckLane;
      override: MergeOverride;
    }[] = [
      {
        name: "static",
        lane: staticLane,
        override: {
          check: {
            static: { includeTests: false, maxErrors: 100, maxWarnings: 1000 },
          },
        },
      },
      {
        name: "dead-code",
        lane: deadCodeLane,
        override: {
          check: {
            deadCode: {
              includeTests: false,
              maxErrors: 100,
              maxWarnings: 1000,
            },
          },
        },
      },
      {
        name: "documentation",
        lane: documentationLane,
        override: {
          check: {
            docs: { required: [], roots: [], codeRoots: ["packages"] },
          },
        },
      },
      {
        name: "duplicate",
        lane: duplicateLane,
        override: {
          check: {
            duplicate: { roots: ["packages"], minNodes: 1, maxGroups: 100 },
          },
        },
      },
      {
        name: "complexity",
        lane: complexityLane,
        override: {
          check: {
            complexity: {
              roots: ["packages"],
              cyclomatic: 100,
              cognitive: 100,
              maxViolations: 100,
            },
          },
        },
      },
      {
        name: "code-smell",
        lane: codeSmellLane,
        override: {
          check: {
            smell: {
              roots: ["packages"],
              softFunctionLines: 1000,
              hardFunctionLines: 1000,
              softParams: 100,
              hardParams: 100,
              softNesting: 100,
              hardNesting: 100,
              softFileLines: 1000,
              hardFileLines: 1000,
            },
          },
        },
      },
    ];

    for (const entry of runs) {
      const result = await entry.lane.run({
        cwd,
        config: makeConfig(entry.override),
      });

      expect(result.status, entry.name).toBe("fail");
      expect(
        result.findings.some((finding) => finding.code === "parse-error"),
        entry.name
      ).toBe(true);
    }
  });
});

describe("syntax JSON containment and BOM handling", () => {
  it("accepts UTF-8 BOM JSON files", async () => {
    const cwd = makeTempDir();

    writeFile(cwd, "config.json", '﻿{"ok":true}\n');

    const result = await syntaxLane.run({
      cwd,
      config: makeConfig({
        check: { syntax: { roots: [], jsonFiles: ["config.json"] } },
      }),
    });

    expect(result.status).toBe("pass");
  });

  it("rejects JSON paths that escape the working directory", async () => {
    const root = makeTempDir();
    const cwd = path.join(root, "repo");

    fs.mkdirSync(cwd, { recursive: true });
    writeFile(root, "outside.json", '{"ok":true}');

    const traversal = await syntaxLane.run({
      cwd,
      config: makeConfig({
        check: { syntax: { roots: [], jsonFiles: ["../outside.json"] } },
      }),
    });

    expect(traversal.status).toBe("fail");
    expect(traversal.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "json-file-outside-cwd" }),
      ])
    );

    const link = path.join(cwd, "linked.json");

    fs.symlinkSync(path.join(root, "outside.json"), link);

    const symlink = await syntaxLane.run({
      cwd,
      config: makeConfig({
        check: { syntax: { roots: [], jsonFiles: ["linked.json"] } },
      }),
    });

    expect(symlink.status).toBe("fail");
    expect(symlink.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "json-file-outside-cwd" }),
      ])
    );
  });
});

describe("test lane coverage floors", () => {
  it("fails differential when cases are below the minimum or invalid", async () => {
    const empty = await differentialLane.run(
      makeLaneContext({
        config: makeConfig({ verify: { minDifferentialCases: 2 } }),
      })
    );

    expect(empty.status).toBe("fail");
    expect(empty.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "differential-insufficient-coverage",
        }),
      ])
    );

    const invalid = await differentialLane.run(
      makeLaneContext({
        config: makeConfig({ verify: { minDifferentialCases: Number.NaN } }),
      })
    );

    expect(invalid.status).toBe("fail");
    expect(invalid.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "differential-invalid-minimum" }),
      ])
    );

    const tooFew = await differentialLane.run(
      makeLaneContext({
        config: makeConfig({ verify: { minDifferentialCases: 2 } }),
        cases: [{ id: "one", code: "(function () { return 1; })();" }],
      })
    );

    expect(tooFew.status).toBe("fail");
    expect(tooFew.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "differential-insufficient-coverage",
        }),
      ])
    );
  });

  it("fails compilation with zero cases", async () => {
    const result = await compilationLane.run(makeLaneContext());

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "compile-no-cases" }),
      ])
    );
  });

  it("fails fuzz when configured cases are zero or non-finite", async () => {
    for (const cases of [0, Number.NaN]) {
      const result = await fuzzLane.run(
        makeLaneContext({
          config: makeConfig({ test: { fuzz: { cases, seed: 1 } } }),
        })
      );

      expect(result.status, String(cases)).toBe("fail");
      expect(result.findings, String(cases)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "fuzz-invalid-cases" }),
        ])
      );
    }
  });

  it("fails property when runs are zero or non-finite", async () => {
    for (const runs of [0, Number.NaN]) {
      const result = await propertyLane.run(
        makeLaneContext({
          config: makeConfig({ test: { property: { runs } } }),
        })
      );

      expect(result.status, String(runs)).toBe("fail");
      expect(result.findings, String(runs)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "property-invalid-runs" }),
        ])
      );
    }
  });
});

describe("corpus floor vacuous gate hardening", () => {
  function writeFloor(cwd: string, content: string) {
    writeFile(
      cwd,
      "packages/verification/src/vv/baselines/test-files.json",
      content
    );
  }

  it("rejects empty baselines and zero counts", () => {
    const emptyCwd = makeTempDir();

    writeFloor(emptyCwd, '{"schemaVersion":1,"files":{}}');

    const empty = loadCorpusFloor(emptyCwd);

    expect(empty.available).toBe(false);
    expect(empty.reason).toBe("test-baseline-empty");

    const zeroCwd = makeTempDir();

    writeFloor(
      zeroCwd,
      '{"schemaVersion":1,"files":{"packages/verification/src/expression.test.ts":0}}'
    );

    const zero = loadCorpusFloor(zeroCwd);

    expect(zero.available).toBe(false);
    expect(zero.reason).toBe("test-baseline-invalid");
  });

  it("fails closed when an empty or invalid floor reaches the checker", () => {
    const empty = checkCorpusFloor([], {
      available: true,
      files: {},
      reason: null,
    });

    expect(empty).toEqual([
      expect.objectContaining({ code: "test-baseline-empty" }),
    ]);

    const invalid = checkCorpusFloor([], {
      available: true,
      files: { "a.test.ts": 0 },
      reason: null,
    });

    expect(invalid).toEqual([
      expect.objectContaining({ code: "test-baseline-invalid" }),
    ]);
  });
});

describe("suite lane exact path matching", () => {
  it("accepts normalized exact configured paths and rejects nested impostors", async () => {
    const exact = await moduleLane.run(
      makeLaneContext({
        suiteResult: {
          fileResults: [
            {
              name: "./packages/verification/src/semantics-random.test.ts",
              status: "pass",
              tests: 2,
              failed: 0,
            },
            {
              name: "packages\\verification\\src\\target.test.ts",
              status: "pass",
              tests: 2,
              failed: 0,
            },
          ],
        },
      })
    );

    expect(exact.status).toBe("pass");

    const nested = await moduleLane.run(
      makeLaneContext({
        suiteResult: {
          fileResults: [
            {
              name: "evil/packages/verification/src/semantics-random.test.ts",
              status: "pass",
              tests: 2,
              failed: 0,
            },
            {
              name: "evil/packages/verification/src/target.test.ts",
              status: "pass",
              tests: 2,
              failed: 0,
            },
          ],
        },
      })
    );

    expect(nested.status).toBe("fail");
    expect(nested.summary).toMatchObject({ matched: 0 });
    expect(nested.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-test-files" }),
      ])
    );
  });

  it("requires exact analysis test paths", async () => {
    const result = await analysisLane.run(
      makeLaneContext({
        suiteResult: {
          fileResults: [
            {
              name: "evil/packages/verification/src/analysis/cfg.test.ts",
              status: "pass",
              tests: 500,
              failed: 0,
            },
          ],
        },
      })
    );

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-analysis-test",
          message: expect.stringContaining("cfg.test.ts"),
        }),
      ])
    );
  });
});

describe("lane runner and summary hardening", () => {
  it("turns null, undefined and malformed lane bodies into failures", async () => {
    const bodies = [null, undefined];

    for (const body of bodies) {
      const result = await runLane(
        {
          id: "test/bad-body",
          label: "bad",
          category: "test",
          // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- intentionally invalid lane result
          run: async () => body as never,
        },
        {}
      );

      expect(result.status).toBe("fail");
      expect(result.findings).toEqual([
        expect.objectContaining({ code: "lane-invalid-result" }),
      ]);
    }

    const malformed = await runLane(
      {
        id: "test/bad-findings",
        label: "bad",
        category: "test",
        run: async () => ({
          status: "pass",
          // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- intentionally malformed finding
          findings: [null] as never,
        }),
      },
      {}
    );

    expect(malformed.status).toBe("fail");
    expect(malformed.findings).toEqual([
      expect.objectContaining({ code: "lane-invalid-result" }),
    ]);

    const badStatus = await runLane(
      {
        id: "test/bad-status",
        label: "bad",
        category: "test",
        run: async () => ({ status: "maybe" }),
      },
      {}
    );

    expect(badStatus.status).toBe("fail");
    expect(badStatus.findings).toEqual([
      expect.objectContaining({ code: "lane-invalid-result" }),
    ]);
  });

  it("counts legacy warning severity and fails closed on missing/empty summaries", async () => {
    const summary = summarizeLaneResults([
      {
        id: "test/warning",
        label: "warning",
        category: "test",
        status: "pass",
        durationMs: 0,
        summary: {},
        findings: [{ severity: "warning", code: "legacy", message: "legacy" }],
      },
    ]);

    expect(summary.findings.warn).toBe(1);

    expect(laneHasFailures(undefined)).toBe(true);
    expect(laneHasFailures(null)).toBe(true);
    expect(laneHasFailures({})).toBe(true);
    expect(laneHasFailures(emptyLaneRun().summary)).toBe(false);
    expect(
      laneHasFailures({
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        missing: 0,
      })
    ).toBe(true);
    expect(
      laneHasFailures({
        total: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        missing: 0,
      })
    ).toBe(false);

    const emptySet = await runLaneSet(
      [
        {
          id: "test/healthy",
          label: "healthy",
          category: "test",
          run: async () => ({ status: "pass", summary: { ok: true } }),
        },
      ],
      {},
      { enabled: [] }
    );

    expect(emptySet.lanes).toHaveLength(0);
    expect(laneHasFailures(emptySet.summary)).toBe(true);
  });
});
