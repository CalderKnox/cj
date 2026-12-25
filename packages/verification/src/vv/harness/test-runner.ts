import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";

import { truncate } from "./stable.js";

type JsonRecord = Record<string, JsonSerializable | undefined>;

/** `runVitest` 的可选参数。 */
export interface RunVitestOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly minTests?: number;
  readonly extraArgs?: readonly string[];
}

/** 测试套件 summary；各 runner 只需提供自己知道的字段。 */
export interface TestRunnerSummary {
  total?: number;
  executed?: number;
  passed?: number;
  failed?: number;
  pending?: number;
  todo?: number;
  files?: number;
  minTests?: number;
  success?: boolean;
  [key: string]: JsonSerializable | undefined;
}

/** 单文件测试结果。 */
export interface TestFileResult {
  name: string;
  status: string;
  tests: number;
  failed: number;
  skipped?: number;
}

/** 单条失败测试记录。 */
export interface TestFileFailure {
  file: string | null;
  title: string | null;
  message: string;
}

/** runner 的统一结果；`runVitest` 与注入的 fake runner 共享该契约。 */
export interface TestRunnerResult {
  status: string;
  summary: TestRunnerSummary;
  failedTests?: readonly TestFileFailure[];
  fileResults?: readonly TestFileResult[];
  command?: readonly string[] | null;
  exitCode?: number | null;
  exitSignal?: string | null;
  spawnError?: { code: string; message: string } | null;
  timedOut?: boolean;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  error?: { code: string; message: string } | null;
}

/** 测试套件执行器；可注入以避免 V&V 自测递归启动 vitest。 */
export type TestRunner = (
  options?: RunVitestOptions
) => Promise<TestRunnerResult>;

/**
 * 执行测试套件（默认 vitest），并把 JSON reporter 的结果规范成阶段产物。
 *
 * 通过依赖注入可替换：V&V 自身的测试会传入 fake runner，避免在 vitest
 * 内部递归启动 vitest。
 */
export function runVitest(options: RunVitestOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? 300_000;
  const minTests = options.minTests ?? 1;
  const extraArgs = options.extraArgs ?? [];
  const invalidOption = isPositiveSafeInteger(timeoutMs)
    ? isPositiveSafeInteger(minTests)
      ? !Array.isArray(extraArgs) ||
        !extraArgs.every((argument) => typeof argument === "string")
        ? "extraArgs must be an array of strings"
        : null
      : `minTests must be a positive safe integer: ${String(minTests)}`
    : `timeoutMs must be a positive safe integer: ${String(timeoutMs)}`;

  if (invalidOption !== null) {
    return failure("invalid-test-options", {
      message: invalidOption,
      minTests: isPositiveSafeInteger(minTests) ? minTests : 1,
      command: null,
    });
  }

  const vitestEntry = path.join(cwd, "node_modules", "vitest", "vitest.mjs");

  if (!fs.existsSync(vitestEntry)) {
    return failure("vitest-not-found", {
      message: `Vitest entry not found at ${vitestEntry}; run the package install first`,
      minTests,
      command: null,
    });
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cj-vv-test-"));
  const reportPath = path.join(tempDir, "vitest.json");

  const command: [string, ...string[]] = [
    process.execPath,
    vitestEntry,
    "run",
    "--reporter=json",
    `--outputFile=${reportPath}`,
    ...extraArgs,
  ];

  try {
    const started = performance.now();

    const child = spawnSync(command[0], command.slice(1), {
      cwd,
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
    });

    const durationMs = roundMs(performance.now() - started);
    const timedOut =
      spawnErrorCode(child.error) === "ETIMEDOUT" || child.signal === "SIGTERM";
    const exitSignal = child.signal ?? null;
    const spawnError = child.error
      ? {
          code: spawnErrorCode(child.error) ?? "spawn-error",
          message: child.error.message,
        }
      : null;

    const stdout = tail(child.stdout ?? "");
    const stderr = tail(child.stderr ?? "");
    const report = readReport(reportPath);

    if (!report) {
      const missingReason = timedOut
        ? `Test suite timed out after ${timeoutMs}ms`
        : exitSignal === null
          ? spawnError === null
            ? "Vitest did not produce a JSON report"
            : `Vitest failed to start (${spawnError.code}): ${spawnError.message}`
          : `Vitest terminated by signal ${exitSignal}`;
      const missing: TestRunnerResult = {
        status: "fail",
        summary: {
          total: 0,
          passed: 0,
          failed: 0,
          pending: 0,
          todo: 0,
          files: 0,
          minTests,
          success: false,
        },
        failedTests: [],
        command,
        exitCode: child.status,
        exitSignal,
        spawnError,
        timedOut,
        durationMs,
        stdout,
        stderr,
        error: {
          code: timedOut
            ? "test-timeout"
            : exitSignal === null
              ? spawnError === null
                ? "missing-test-report"
                : "test-runner-failed"
              : "test-abnormal-exit",
          message: missingReason,
        },
      };

      return missing;
    }

    const counts = readReportCounts(report);
    const fieldIssues = validateReportFields(report);
    const invalidReasons = [...counts.issues, ...fieldIssues];
    const total = counts.total;
    const passedCount = counts.passed;
    const failedCount = counts.failed;
    const pending = counts.pending;
    const todo = counts.todo;

    // worker 中断时，尚未开始的测试可能计入 total 却不计入 pending。
    // 只有明确通过或失败的测试才能计入执行数。
    const executed = passedCount + failedCount;

    const fileResults = normalizeFileResults(
      Array.isArray(report.testResults) ? report.testResults : [],
      cwd
    );
    const reportSuccess = report.success === true;
    const skipped = pending + todo;
    const enoughTests = executed >= minTests;
    const complete =
      total === executed &&
      fileResults.every(
        (file) => file.status === "pass" && file.skipped === 0
      ) &&
      fileResults.reduce((sum, file) => sum + file.tests, 0) === total;

    let error: TestRunnerResult["error"] = null;
    if (invalidReasons.length > 0) {
      error = {
        code: "invalid-test-report",
        message: `Vitest report is malformed: ${invalidReasons.join("; ")}`,
      };
    } else if (skipped > 0) {
      error = {
        code: "skipped-tests",
        message: `${skipped} skipped / todo test(s) are not allowed`,
      };
    } else if (
      reportSuccess &&
      (!complete || pending !== 0 || todo !== 0 || failedCount !== 0)
    ) {
      error = {
        code: "invalid-test-report",
        message: "Vitest totals do not match completed assertions",
      };
    } else if (!enoughTests) {
      error = {
        code: "insufficient-tests",
        message: `Expected at least ${minTests} executed tests, found ${executed}`,
      };
    } else if (timedOut) {
      error = {
        code: "test-timeout",
        message: `Test suite timed out after ${timeoutMs}ms`,
      };
    } else if (exitSignal !== null) {
      error = {
        code: "test-abnormal-exit",
        message: `Vitest terminated by signal ${exitSignal}`,
      };
    } else if (spawnError !== null) {
      error = {
        code: "test-runner-failed",
        message: `Vitest failed to start (${spawnError.code}): ${spawnError.message}`,
      };
    } else if (child.status !== 0 || !reportSuccess) {
      error = {
        code: "tests-failed",
        message: `${failedCount} test(s) failed`,
      };
    }

    const result: TestRunnerResult = {
      status: error ? "fail" : "pass",
      summary: {
        total,
        executed,
        passed: passedCount,
        failed: failedCount,
        pending,
        todo,
        files: fileResults.length,
        minTests,
        success: reportSuccess,
      },
      failedTests: collectFailedTests(report),
      fileResults,
      command,
      exitCode: child.status,
      exitSignal,
      spawnError,
      timedOut,
      durationMs,
      stdout,
      stderr,
      error,
    };

    return result;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function failure(
  code: string,
  {
    message,
    minTests,
    command,
  }: {
    message: string;
    minTests: number;
    command: readonly string[] | null;
  }
) {
  const result: TestRunnerResult = {
    status: "fail",
    summary: {
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      todo: 0,
      files: 0,
      minTests,
      success: false,
    },
    failedTests: [],
    fileResults: [],
    command,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: "",
    error: { code, message },
  };

  return result;
}

function readReportCounts(report: JsonRecord) {
  const fields = {
    total: "numTotalTests",
    passed: "numPassedTests",
    failed: "numFailedTests",
    pending: "numPendingTests",
    todo: "numTodoTests",
  } as const;
  const values = { total: 0, passed: 0, failed: 0, pending: 0, todo: 0 };
  const issues: string[] = [];

  for (const [key, field] of Object.entries(fields)) {
    const value = report[field];

    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      issues.push(`${field} must be a non-negative integer`);
      continue;
    }

    // SAFETY: fields enumerates the same keys as values, so the assignment stays within the count record.
    values[key as keyof typeof values] = value;
  }

  if (typeof report.success !== "boolean") {
    issues.push("success must be a boolean");
  }

  return { ...values, issues };
}

function validateReportFields(report: JsonRecord) {
  const issues: string[] = [];
  const files = report.testResults;

  if (!Array.isArray(files)) {
    issues.push("testResults must be an array");
    return issues;
  }

  for (const [fileIndex, file] of files.entries()) {
    if (!isRecord(file)) {
      issues.push(`testResults[${fileIndex}] must be an object`);
      continue;
    }

    if (
      typeof file.name !== "string" &&
      typeof file.testFilePath !== "string"
    ) {
      issues.push(
        `testResults[${fileIndex}] must include a string name or testFilePath`
      );
    }

    if (!Array.isArray(file.assertionResults)) {
      issues.push(
        `testResults[${fileIndex}].assertionResults must be an array`
      );
      continue;
    }

    for (const [assertionIndex, assertion] of file.assertionResults.entries()) {
      if (!isRecord(assertion) || typeof assertion.status !== "string") {
        issues.push(
          `testResults[${fileIndex}].assertionResults[${assertionIndex}] must be an object with string status`
        );
      }
    }
  }

  return issues;
}

function readReport(file: string) {
  if (!fs.existsSync(file)) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

    const report: JsonRecord | null = isRecord(parsed) ? parsed : null;

    return report;
  } catch {
    return null;
  }
}

function collectFailedTests(report: JsonRecord) {
  const failures: TestFileFailure[] = [];

  const files: readonly JsonSerializable[] = Array.isArray(report.testResults)
    ? report.testResults
    : [];

  for (const fileValue of files) {
    const file = recordOf(fileValue);
    const assertions: readonly JsonSerializable[] = Array.isArray(
      file.assertionResults
    )
      ? file.assertionResults
      : [];

    for (const assertionValue of assertions) {
      const assertion = recordOf(assertionValue);

      if (assertion.status !== "failed") {
        continue;
      }

      const messages: readonly JsonSerializable[] = Array.isArray(
        assertion.failureMessages
      )
        ? assertion.failureMessages
        : [];

      failures.push({
        file: stringOrNull(file.name) ?? stringOrNull(file.testFilePath),
        title:
          stringOrNull(assertion.fullName) ?? stringOrNull(assertion.title),
        message: truncate(
          messages
            .map((entry) => (typeof entry === "string" ? entry : String(entry)))
            .join("\n"),
          2000
        ),
      });
    }
  }

  return failures;
}

function normalizeFileResults(files: readonly JsonSerializable[], cwd: string) {
  const results: TestFileResult[] = files.map((fileValue) => {
    const file = recordOf(fileValue);
    const rawName =
      stringOrNull(file.name) ?? stringOrNull(file.testFilePath) ?? "";

    const name = path.isAbsolute(rawName)
      ? path.relative(cwd, rawName)
      : rawName;

    const assertions: readonly JsonSerializable[] = Array.isArray(
      file.assertionResults
    )
      ? file.assertionResults
      : [];

    const executedAssertions = assertions.filter((assertionValue) => {
      const status = assertionStatus(assertionValue);

      return status === "passed" || status === "failed";
    });

    const failed = executedAssertions.filter(
      (assertionValue) => assertionStatus(assertionValue) === "failed"
    ).length;

    return {
      name: name.replaceAll("\\", "/"),
      status: failed > 0 || file.status === "failed" ? "fail" : "pass",
      tests: executedAssertions.length,
      skipped: assertions.length - executedAssertions.length,
      failed,
    };
  });

  return results;
}

function assertionStatus(value: JsonSerializable) {
  const assertion = recordOf(value);

  return typeof assertion.status === "string" ? assertion.status : null;
}

function stringOrNull(value: JsonSerializable | undefined) {
  return typeof value === "string" ? value : null;
}

function recordOf(value: JsonSerializable) {
  const record: JsonRecord = isJsonObject(value) ? value : {};

  return record;
}

function isJsonObject(value: JsonSerializable): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.parse output is unparsed JSON by definition
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function spawnErrorCode(error: Error | undefined) {
  return error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

function tail(text: string, limit = 4000) {
  return text.length <= limit ? text : text.slice(-limit);
}

function isPositiveSafeInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function roundMs(value: number) {
  return Math.round(value * 1000) / 1000;
}
