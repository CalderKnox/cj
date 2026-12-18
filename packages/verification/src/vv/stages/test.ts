import { performance } from "node:perf_hooks";

import { runVitest } from "../harness/test-runner.js";
import type { TestRunnerResult } from "../harness/test-runner.js";
import { emptyLaneRun, laneHasFailures, runLaneSet } from "../lanes.js";
import {
  checkCorpusFloor,
  discoverTestFiles,
  loadCorpusFloor,
  resolveCorpusFloorMode,
} from "../test-lanes/corpus-floor.js";
import type { TestLaneContext } from "../test-lanes/helpers.js";
import { TEST_LANES } from "../test-lanes/index.js";
import { roundNumber } from "./helpers.js";
import type { TestStageContext } from "./helpers.js";

/**
 * 测试（Testing）
 *
 * 先执行项目测试套件（unit / module / interface 的原始来源），再运行
 * differential / metamorphic / combinatorial / fuzz / property / boundary /
 * compilation 七类 lane。runner 可注入，避免 V&V 自测递归启动 vitest。
 */
export async function runTest(ctx: TestStageContext) {
  const config = ctx.config.test;
  const runner = ctx.testRunner ?? runVitest;
  const { minTests } = config;
  const validMinTests = Number.isInteger(minTests) && minTests > 0;

  // 在启动套件前固定逐文件下限，避免运行期间的基线更新改变本次判定。
  const floor = validMinTests
    ? loadCorpusFloor(ctx.cwd)
    : { available: true, files: {}, reason: null };
  const floorMode = ctx.corpusFloorMode ?? resolveCorpusFloorMode(process.env);
  let discoveredTestFiles: readonly string[] | null = null;
  let discoveryError: string | null = null;

  if (validMinTests && floor.available) {
    if (ctx.discoveredTestFiles) {
      discoveredTestFiles = ctx.discoveredTestFiles;
    } else {
      try {
        discoveredTestFiles = discoverTestFiles(ctx.cwd);
      } catch (error) {
        discoveryError = caughtMessage(error);
      }
    }
  }

  const started = performance.now();

  let result: TestRunnerResult;

  try {
    result = await runner({
      cwd: ctx.cwd,
      timeoutMs: config.timeoutMs,
      minTests,
      extraArgs: config.extraArgs,
    });
  } catch (error) {
    result = {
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
      command: null,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      error: { code: "runner-threw", message: caughtMessage(error) },
    };
  }

  const durationMs = roundNumber(performance.now() - started, 3);
  const total = result.summary?.total ?? 0;
  const executed =
    typeof result.summary?.executed === "number"
      ? result.summary.executed
      : total;
  const failed = result.summary?.failed ?? 0;
  const enoughTests = validMinTests && executed >= minTests;
  const floorFindings = validMinTests
    ? [
        ...checkCorpusFloor(result.fileResults ?? [], floor, {
          mode: floorMode,
          discovered: discoveredTestFiles ?? [],
        }),
        ...(discoveryError === null
          ? []
          : [
              {
                severity: "error" as const,
                code: "test-discovery-failed",
                message: `cannot discover test files: ${discoveryError}`,
              },
            ]),
      ]
    : [];

  const suiteStatus =
    result.status === "pass" &&
    result.error == null &&
    !result.timedOut &&
    failed === 0 &&
    enoughTests &&
    floorFindings.length === 0
      ? "pass"
      : "fail";

  // 单元 / 模块 / 接口 lane 复用本次 vitest 的结果，不重复执行套件。
  ctx.suiteResult = result;
  const lanes = Array.isArray(config.lanes) ? config.lanes : [];
  const lanesConfigured = lanes.length > 0;
  const laneRun = lanesConfigured
    ? // SAFETY: runStage passes the single shared run context; TestLaneContext
      // models only the subset of fields the test lanes read from it.
      await runLaneSet(TEST_LANES, ctx as TestLaneContext, { enabled: lanes })
    : emptyLaneRun();

  const status =
    suiteStatus === "pass" &&
    lanesConfigured &&
    !laneHasFailures(laneRun.summary)
      ? "pass"
      : "fail";

  return {
    status,
    lanes: laneRun.lanes,
    summary: {
      ...result.summary,
      executed,
      minTests,
      minTestsValid: validMinTests,
      enoughTests,
      corpusFloor: {
        enabled: validMinTests,
        mode: floorMode,
        files: Object.keys(floor.files).length,
        discovered: discoveredTestFiles?.length ?? 0,
        missing: floorFindings.filter(
          (entry) => entry.code === "missing-test-file"
        ).length,
        unregistered: floorFindings.filter(
          (entry) => entry.code === "unregistered-test-file"
        ).length,
        below: floorFindings.filter(
          (entry) => entry.code === "test-file-budget"
        ).length,
      },
      durationMs,
      suiteStatus,
      lanes: {
        ...laneRun.summary,
        enabled: true,
        configured: lanes.length,
        missingLanes: laneRun.missing,
      },
    },
    failedTests: result.failedTests ?? [],
    fileResults: result.fileResults ?? [],
    findings: floorFindings,
    command: result.command ?? null,
    exitCode: result.exitCode ?? null,
    timedOut: Boolean(result.timedOut),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: status === "pass" ? null : (result.error ?? { code: "test-failed" }),
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function caughtMessage(error: unknown) {
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? Reflect.get(error, "message")
      : undefined;

  return message == null ? String(error) : String(message);
}
