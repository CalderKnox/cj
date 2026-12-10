import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { truncate } from "./stable.js";

/**
 * 执行测试套件（默认 vitest），并把 JSON reporter 的结果规范成阶段产物。
 *
 * 通过依赖注入可替换：V&V 自身的测试会传入 fake runner，避免在 vitest
 * 内部递归启动 vitest。
 *
 * @param {{
 *   cwd?: string,
 *   timeoutMs?: number,
 *   minTests?: number,
 *   extraArgs?: string[],
 * }} [options]
 */
export function runVitest(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? 300_000;
  const minTests = options.minTests ?? 1;
  const extraArgs = options.extraArgs ?? [];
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

  const command = [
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
      child.error?.code === "ETIMEDOUT" || child.signal === "SIGTERM";

    const stdout = tail(child.stdout ?? "");
    const stderr = tail(child.stderr ?? "");
    const report = readReport(reportPath);

    if (!report) {
      return {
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
        timedOut,
        durationMs,
        stdout,
        stderr,
        error: {
          code: timedOut ? "test-timeout" : "missing-test-report",
          message: timedOut
            ? `Test suite timed out after ${timeoutMs}ms`
            : "Vitest did not produce a JSON report",
        },
      };
    }

    const total = numberOr(report.numTotalTests, 0);
    const passedCount = numberOr(report.numPassedTests, 0);
    const failedCount = numberOr(report.numFailedTests, 0);
    const pending = numberOr(report.numPendingTests, 0);
    const todo = numberOr(report.numTodoTests, 0);

    // Vitest 的 numTotalTests 包含 skipped / todo；它们没有执行任何断言，
    // 不能计入最低测试数，也不能让门禁通过。
    const executed = Math.max(0, total - pending - todo);

    const files = Array.isArray(report.testResults)
      ? report.testResults.length
      : 0;

    const fileResults = normalizeFileResults(report.testResults ?? [], cwd);
    const reportSuccess = report.success === true;
    const enoughTests = executed >= minTests;
    const skipped = pending + todo;

    const ok =
      !timedOut &&
      child.status === 0 &&
      reportSuccess &&
      failedCount === 0 &&
      skipped === 0 &&
      enoughTests;

    return {
      status: ok ? "pass" : "fail",
      summary: {
        total,
        executed,
        passed: passedCount,
        failed: failedCount,
        pending,
        todo,
        files,
        minTests,
        success: reportSuccess,
      },
      failedTests: collectFailedTests(report),
      fileResults,
      command,
      exitCode: child.status,
      timedOut,
      durationMs,
      stdout,
      stderr,
      error: ok
        ? null
        : {
            code:
              skipped > 0
                ? "skipped-tests"
                : enoughTests
                  ? "tests-failed"
                  : "insufficient-tests",
            message:
              skipped > 0
                ? `${skipped} skipped / todo test(s) are not allowed`
                : enoughTests
                  ? `${failedCount} test(s) failed`
                  : `Expected at least ${minTests} executed tests, found ${executed}`,
          },
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function failure(code, { message, minTests, command }) {
  return {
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
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: "",
    error: { code, message },
  };
}

function readReport(file) {
  if (!fs.existsSync(file)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

function collectFailedTests(report) {
  const failures = [];

  for (const file of report.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      if (assertion.status !== "failed") {
        continue;
      }

      failures.push({
        file: file.name ?? file.testFilePath ?? null,
        title: assertion.fullName ?? assertion.title ?? null,
        message: truncate((assertion.failureMessages ?? []).join("\n"), 2000),
      });
    }
  }

  return failures;
}

function normalizeFileResults(files, cwd) {
  return files.map((file) => {
    const rawName = file.name ?? file.testFilePath ?? "";

    const name = path.isAbsolute(rawName)
      ? path.relative(cwd, rawName)
      : rawName;

    const assertions = file.assertionResults ?? [];
    const executedAssertions = assertions.filter(
      (assertion) =>
        assertion.status !== "skipped" &&
        assertion.status !== "pending" &&
        assertion.status !== "todo"
    );

    const failed = executedAssertions.filter(
      (assertion) => assertion.status === "failed"
    ).length;

    return {
      name: name.replaceAll("\\", "/"),
      status: failed > 0 || file.status === "failed" ? "fail" : "pass",
      tests: executedAssertions.length,
      skipped: assertions.length - executedAssertions.length,
      failed,
    };
  });
}

function numberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function tail(text, limit = 4000) {
  return text.length <= limit ? text : text.slice(-limit);
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}
