import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  applyMutationEdits,
  assertOriginalPassed,
  classifyVitestReport,
  createIsolatedWorkspace,
  evaluateMutationOutcome,
  formatMutationReport,
  InvalidMutationError,
} from "./harness.js";
import type {
  ClassifiedRun,
  ExpectedFailure,
  MutationVerificationResult,
  RunMeta,
  TargetedMutation,
} from "./harness.js";

const PASS_META = {
  exitCode: 0,
  timedOut: false,
  durationMs: 12,
} satisfies RunMeta;

const FAIL_META = {
  exitCode: 1,
  timedOut: false,
  durationMs: 12,
} satisfies RunMeta;

function assertion(
  status: string,
  title: string,
  failureMessages: readonly string[] = []
) {
  return {
    ancestorTitles: ["suite"],
    fullName: `suite ${title}`,
    status,
    title,
    failureMessages,
  };
}

function testReport(
  files: readonly {
    readonly name: string;
    readonly status: "passed" | "failed";
    readonly message?: string;
    readonly assertions: readonly ReturnType<typeof assertion>[];
  }[],
  success: boolean
) {
  const assertions = files.flatMap((file) => file.assertions);

  return {
    success,
    numTotalTests: assertions.length,
    numPassedTests: assertions.filter((item) => item.status === "passed")
      .length,
    numFailedTests: assertions.filter((item) => item.status === "failed")
      .length,
    numPendingTests: assertions.filter(
      (item) => item.status === "pending" || item.status === "skipped"
    ).length,
    testResults: files.map((file) => ({
      name: file.name,
      status: file.status,
      message: file.message ?? "",
      assertionResults: file.assertions,
    })),
  };
}

const TARGET = "packages/verification/src/sample.test.ts";
const EXPECTED = {
  file: TARGET,
  testName: /expected refusal/,
  message: /expected false to be true/,
} satisfies ExpectedFailure;

function classified(overrides: Partial<ClassifiedRun> = {}) {
  return {
    kind: "passed",
    executedTests: 3,
    passedTests: 3,
    failedTests: 0,
    skippedTests: 0,
    failedAssertions: [],
    fileErrors: [],
    reason: null,
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    ...overrides,
  } satisfies ClassifiedRun;
}

describe("mutation harness classification", () => {
  it("classifies a clean passing run and requires executed tests", () => {
    const report = testReport(
      [
        {
          name: `/repo/${TARGET}`,
          status: "passed",
          assertions: [
            assertion("passed", "keeps behavior"),
            assertion("passed", "expected refusal"),
          ],
        },
      ],
      true
    );
    const run = classifyVitestReport(report, PASS_META);

    expect(run.kind).toBe("passed");
    expect(run.executedTests).toBe(2);
    expect(run.passedTests).toBe(2);
    expect(run.failedTests).toBe(0);

    const empty = classifyVitestReport(testReport([], true), PASS_META);

    expect(empty.kind).toBe("no-tests");
    expect(empty.executedTests).toBe(0);
  });

  it("recognizes only the expected assertion failure as detection", () => {
    const report = testReport(
      [
        {
          name: `/repo/${TARGET}`,
          status: "failed",
          assertions: [
            assertion("passed", "keeps behavior"),
            assertion("failed", "expected refusal", [
              "AssertionError: expected false to be true",
            ]),
          ],
        },
      ],
      false
    );
    const mutant = classifyVitestReport(report, FAIL_META);
    const outcome = evaluateMutationOutcome(classified(), mutant, EXPECTED);

    expect(mutant.kind).toBe("assertion-failed");
    expect(outcome.detected).toBe(true);
    expect(outcome.status).toBe("detected");

    const wrongMessage = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "failed",
            assertions: [
              assertion("failed", "expected refusal", [
                "AssertionError: expected 1 to be 2",
              ]),
            ],
          },
        ],
        false
      ),
      FAIL_META
    );

    expect(
      evaluateMutationOutcome(classified(), wrongMessage, EXPECTED).detected
    ).toBe(false);

    const wrongTest = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "failed",
            assertions: [
              assertion("failed", "unrelated test", [
                "AssertionError: expected false to be true",
              ]),
            ],
          },
        ],
        false
      ),
      FAIL_META
    );

    expect(
      evaluateMutationOutcome(classified(), wrongTest, EXPECTED).detected
    ).toBe(false);
  });

  it("never counts build, transform, syntax or import failures as detection", () => {
    const transformError = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "failed",
            message:
              "Transform failed with 1 error: SyntaxError: Unexpected token",
            assertions: [],
          },
        ],
        false
      ),
      FAIL_META
    );

    expect(transformError.kind).toBe("infrastructure-failure");
    expect(transformError.executedTests).toBe(0);
    expect(
      evaluateMutationOutcome(classified(), transformError, EXPECTED).detected
    ).toBe(false);

    const importError = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "failed",
            message: "Failed to load url ./missing.js (ERR_MODULE_NOT_FOUND)",
            assertions: [],
          },
        ],
        false
      ),
      FAIL_META
    );

    expect(importError.kind).toBe("infrastructure-failure");
    expect(
      evaluateMutationOutcome(classified(), importError, EXPECTED).detected
    ).toBe(false);
  });

  it("rejects zero-test, timed-out and equivalent no-op mutants", () => {
    const noTests = classifyVitestReport(testReport([], false), FAIL_META);

    expect(noTests.kind).toBe("no-tests");
    expect(
      evaluateMutationOutcome(classified(), noTests, EXPECTED).detected
    ).toBe(false);

    const timedOut = classifyVitestReport(testReport([], false), {
      ...PASS_META,
      exitCode: null,
      timedOut: true,
    });

    expect(timedOut.kind).toBe("timed-out");
    expect(
      evaluateMutationOutcome(classified(), timedOut, EXPECTED).detected
    ).toBe(false);

    const noop = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "passed",
            assertions: [assertion("passed", "expected refusal")],
          },
        ],
        true
      ),
      PASS_META
    );
    const outcome = evaluateMutationOutcome(classified(), noop, EXPECTED);

    expect(noop.kind).toBe("passed");
    expect(outcome.detected).toBe(false);
    expect(outcome.reason).toMatch(/equivalent or no-op/);
  });

  it("never accepts passed runs that contain skipped or pending assertions", () => {
    const mixed = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "passed",
            assertions: [
              assertion("passed", "keeps behavior"),
              assertion("pending", "expected refusal"),
              assertion("skipped", "another targeted check"),
            ],
          },
        ],
        true
      ),
      PASS_META
    );

    expect(mixed.kind).not.toBe("passed");
    expect(mixed.kind).toBe("invalid-report");
    expect(mixed.executedTests).toBe(1);
    expect(mixed.skippedTests).toBe(2);
    expect(() => assertOriginalPassed("wp-skipped", mixed)).toThrow(
      InvalidMutationError
    );
    expect(
      evaluateMutationOutcome(
        mixed,
        classified({ kind: "assertion-failed", failedTests: 1 }),
        EXPECTED
      )
    ).toMatchObject({ status: "invalid-original", detected: false });

    const otherFileExecuted = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "passed",
            assertions: [assertion("pending", "expected refusal")],
          },
          {
            name: "/repo/packages/verification/src/other.test.ts",
            status: "passed",
            assertions: [assertion("passed", "unrelated test")],
          },
        ],
        true
      ),
      PASS_META
    );

    expect(otherFileExecuted.kind).toBe("invalid-report");
    expect(otherFileExecuted.executedTests).toBe(1);
    expect(otherFileExecuted.skippedTests).toBe(1);
    expect(() =>
      assertOriginalPassed("wp-other-file", otherFileExecuted)
    ).toThrow(InvalidMutationError);

    const forgedOriginal = classified({ skippedTests: 1 });

    expect(() => assertOriginalPassed("wp-forged", forgedOriginal)).toThrow(
      InvalidMutationError
    );
    expect(
      evaluateMutationOutcome(
        forgedOriginal,
        classified({ kind: "assertion-failed", failedTests: 1 }),
        EXPECTED
      )
    ).toMatchObject({ status: "invalid-original", detected: false });
  });

  it("aborts as invalid when the original targeted tests fail", () => {
    const original = classifyVitestReport(
      testReport(
        [
          {
            name: `/repo/${TARGET}`,
            status: "failed",
            assertions: [
              assertion("failed", "expected refusal", [
                "AssertionError: baseline broken",
              ]),
            ],
          },
        ],
        false
      ),
      FAIL_META
    );
    const outcome = evaluateMutationOutcome(
      original,
      classified({
        kind: "assertion-failed",
        failedTests: 1,
        passedTests: 2,
      }),
      EXPECTED
    );

    expect(outcome.status).toBe("invalid-original");
    expect(outcome.detected).toBe(false);
    expect(() => assertOriginalPassed("wp-test", original)).toThrow(
      InvalidMutationError
    );

    try {
      assertOriginalPassed("wp-test", original);
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidMutationError);

      if (error instanceof InvalidMutationError) {
        expect(error.code).toBe("invalid-run");
        expect(error.message).toMatch(/wp-test/);
      }
    }
  });

  it("applies exact mutation edits once and rejects missing or no-op anchors", () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "cj-mutation-unit-")
    );

    try {
      const target = path.join(workspace, "target.ts");
      fs.writeFileSync(target, "const value = 1;\n", "utf-8");

      const mutation: TargetedMutation = {
        id: "unit-patch",
        description: "unit patch",
        files: ["target.ts"],
        edits: [
          {
            file: "target.ts",
            find: "const value = 1;",
            replace: "const value = 2;",
          },
        ],
        targetedTests: ["target.test.ts"],
        expectedFailure: { file: "target.test.ts" },
      };

      applyMutationEdits(workspace, mutation);

      expect(fs.readFileSync(target, "utf-8")).toBe("const value = 2;\n");

      expect(() => applyMutationEdits(workspace, mutation)).toThrow(
        InvalidMutationError
      );

      try {
        applyMutationEdits(workspace, mutation);
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidMutationError);

        if (error instanceof InvalidMutationError) {
          expect(error.code).toBe("application");
        }
      }

      expect(() =>
        applyMutationEdits(workspace, {
          ...mutation,
          edits: [
            {
              file: "target.ts",
              find: "const value = 2;",
              replace: "const value = 2;",
            },
          ],
        })
      ).toThrow(/did not change content/);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("copies tracked files into an isolated workspace without mutating the source", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cj-mutation-repo-"));

    try {
      const repo = path.join(root, "repo");
      const workspace = path.join(root, "workspace");
      fs.mkdirSync(path.join(repo, "src"), { recursive: true });
      fs.mkdirSync(path.join(repo, "node_modules", "dep"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(repo, "src", "tracked.ts"),
        "export const x = 1;\n"
      );
      fs.writeFileSync(
        path.join(repo, "node_modules", "dep", "index.js"),
        "export default 1;\n"
      );
      // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
      execFileSync("git", ["init", "-q"], { cwd: repo });
      // oxlint-disable-next-line sonarjs/no-os-command-from-path -- fixture requires the local git binary
      execFileSync("git", ["add", "src/tracked.ts"], { cwd: repo });

      createIsolatedWorkspace(repo, workspace);

      expect(
        fs.readFileSync(path.join(workspace, "src", "tracked.ts"), "utf-8")
      ).toBe("export const x = 1;\n");
      expect(fs.existsSync(path.join(workspace, ".git"))).toBe(false);
      expect(
        fs.lstatSync(path.join(workspace, "node_modules")).isDirectory()
      ).toBe(true);
      expect(
        fs
          .lstatSync(path.join(workspace, "node_modules", "dep"))
          .isSymbolicLink()
      ).toBe(true);

      fs.writeFileSync(path.join(workspace, "src", "tracked.ts"), "mutated\n");

      expect(
        fs.readFileSync(path.join(repo, "src", "tracked.ts"), "utf-8")
      ).toBe("export const x = 1;\n");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders diagnostic fields for acceptance evidence", () => {
    const original = classified();
    const mutant = classified({
      kind: "assertion-failed",
      exitCode: 1,
      passedTests: 2,
      failedTests: 1,
      failedAssertions: [
        {
          file: `/repo/${TARGET}`,
          fullName: "suite expected refusal",
          title: "expected refusal",
          messages: ["AssertionError: expected false to be true"],
        },
      ],
    });
    const outcome = evaluateMutationOutcome(original, mutant, EXPECTED);
    const result: MutationVerificationResult = {
      id: "unit",
      description: "unit mutation",
      files: ["src/file.ts"],
      targetedTests: [TARGET],
      original,
      mutant,
      detected: outcome.detected,
      status: outcome.status,
      reason: outcome.reason,
      diagnostic: "",
    };
    const text = formatMutationReport(result);

    expect(text).toContain("DETECTED unit");
    expect(text).toContain("files: src/file.ts");
    expect(text).toContain("targeted tests:");
    expect(text).toContain("original: passed");
    expect(text).toContain("mutant: assertion-failed");
    expect(text).toContain("expected false to be true");
  });
});
