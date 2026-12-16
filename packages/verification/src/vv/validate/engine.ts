import { createSandbox, hashJson, runProbes } from "@cj/engine";

import { truncate } from "../harness/stable.js";
import { messageOf } from "../lanes.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";

const RUNTIMES = ["quickjs", "vm"] as const;

type Runtime = (typeof RUNTIMES)[number];
/** engine lane 单个运行时的探针报告。 */
export type EngineProbeReport = ReturnType<typeof runProbes>;
/** engine lane 的探针报告映射。 */
export type EngineReports = Partial<Record<Runtime, EngineProbeReport>>;
type ProbeResult = EngineProbeReport["results"][number];
type Sandbox = Awaited<ReturnType<typeof createSandbox>>;

/** engine lane 的逐检查结果。 */
export interface EngineCheck {
  id: string;
  kind: string;
  status: string;
  expected: string;
  actual: string;
  digest?: string;
  environmentHash?: string;
}

function sharedCategory(probe: ProbeResult) {
  return probe.category !== "isolation";
}

/**
 * 引擎对抗性验证：
 * - 每个运行时执行完整探针集；
 * - 同一运行时重复执行，证据摘要必须逐字节一致；
 * - 跨运行时在「与隔离能力无关」的类别上必须完全一致；
 * - 两个运行时必须使用同一份环境源码。
 */

export const engineLane = {
  id: "validate/engine",
  label: "引擎对抗性验证",
  category: "validate",
  async run(ctx: StageContext) {
    const findings: LaneFinding[] = [];
    const checks: EngineCheck[] = [];
    const reports: EngineReports = {};
    const timeoutMs = ctx.config.execute.timeoutMs ?? 1000;

    for (const runtime of RUNTIMES) {
      let sandbox: Sandbox | null = null;

      try {
        sandbox = await createSandbox({ runtime, limits: { timeoutMs } });
        const report = runProbes(sandbox);
        reports[runtime] = report;

        checks.push({
          id: `engine/${runtime}/probes`,
          kind: "probe-suite",
          status: report.status,
          expected: "pass",
          actual: `${report.passed}/${report.total}`,
          digest: report.digest,
          environmentHash: report.environmentHash,
        });

        for (const result of report.results.filter(
          (entry) => entry.status !== "pass"
        )) {
          findings.push({
            severity: "error",
            code: "engine-probe-failed",
            file: `${runtime}:${result.id}`,
            message: result.reason ?? "probe failed",
            evidence: { actual: truncate(result.actual, 300) },
          });
        }
      } catch (error) {
        findings.push({
          severity: "error",
          code: "engine-lane-error",
          file: runtime,
          message: truncate(messageOf(error), 1000),
        });
      } finally {
        if (sandbox) {
          await sandbox.dispose();
        }
      }
    }

    const determinism = await checkDeterminism(
      timeoutMs,
      reports,
      findings,
      checks
    );

    const differential = checkDifferential(reports, findings, checks);
    const environment = checkEnvironmentIdentity(reports, findings, checks);
    const failedChecks = checks.filter(
      (check) => check.status === "fail"
    ).length;

    return {
      status: findings.length > 0 || failedChecks > 0 ? "fail" : "pass",
      summary: {
        runtimes: RUNTIMES,
        probeSetHash: reports.quickjs?.probeSetHash ?? null,
        determinism,
        differential,
        environment,
        failedChecks,
      },
      checks,
      findings,
    };
  },
};

async function checkDeterminism(
  timeoutMs: number,
  reports: EngineReports,
  findings: LaneFinding[],
  checks: EngineCheck[]
) {
  let overall = "skipped";

  for (const runtime of RUNTIMES) {
    const baseline = reports[runtime];

    if (!baseline) {
      continue;
    }

    let sandbox: Sandbox | null = null;

    try {
      sandbox = await createSandbox({
        runtime,
        limits: { timeoutMs },
      });
      const repeat = runProbes(sandbox);
      const stable =
        repeat.digest === baseline.digest &&
        repeat.probeSetHash === baseline.probeSetHash &&
        repeat.environmentHash === baseline.environmentHash;
      checks.push({
        id:
          runtime === "quickjs"
            ? "engine/determinism"
            : `engine/determinism/${runtime}`,
        kind: "determinism",
        status: stable ? "pass" : "fail",
        expected: baseline.digest,
        actual: repeat.digest,
      });

      if (!stable) {
        findings.push({
          severity: "error",
          code: "engine-nondeterministic",
          file: runtime,
          message: "同一配置的两次探针运行摘要不一致",
        });
        overall = "fail";
      } else if (overall === "skipped") {
        overall = "pass";
      }
    } catch (error) {
      findings.push({
        severity: "error",
        code: "engine-determinism-error",
        file: runtime,
        message: truncate(messageOf(error), 1000),
      });

      if (overall !== "fail") {
        overall = "error";
      }
    } finally {
      if (sandbox) {
        await sandbox.dispose();
      }
    }
  }

  return overall;
}

/** 比较两个运行时在共享探针上的结果并记录分歧。 */
export function checkDifferential(
  reports: EngineReports,
  findings: LaneFinding[],
  checks: EngineCheck[]
) {
  if (!reports.quickjs || !reports.vm) {
    return "skipped";
  }

  const quickjs = sharedDigest(reports.quickjs);
  const vm = sharedDigest(reports.vm);
  const matched = quickjs.digest === vm.digest;

  checks.push({
    id: "engine/differential",
    kind: "differential",
    status: matched ? "pass" : "fail",
    expected: quickjs.digest,
    actual: vm.digest,
  });

  if (!matched) {
    const quickShared = reports.quickjs.results.filter(sharedCategory);
    const vmShared = reports.vm.results.filter(sharedCategory);
    const vmById = new Map(vmShared.map((entry) => [entry.id, entry]));
    const quickIds = new Set(quickShared.map((entry) => entry.id));
    let reported = false;

    for (const entry of quickShared) {
      const other = vmById.get(entry.id);

      if (!other) {
        reported = true;
        findings.push({
          severity: "error",
          code: "engine-runtime-divergence",
          file: entry.id,
          message: "运行时无关的探针在 vm 中缺失",
          evidence: { quickjs: truncate(entry.actual, 200) },
        });
        continue;
      }

      if (
        entry.status === other.status &&
        entry.actual === other.actual &&
        entry.reason === other.reason
      ) {
        continue;
      }

      reported = true;
      findings.push({
        severity: "error",
        code: "engine-runtime-divergence",
        file: entry.id,
        message: "运行时无关的探针在两个运行时结果不一致",
        evidence: {
          quickjs: truncate(entry.actual, 200),
          vm: truncate(other.actual, 200),
        },
      });
    }

    for (const other of vmShared) {
      if (quickIds.has(other.id)) {
        continue;
      }

      reported = true;
      findings.push({
        severity: "error",
        code: "engine-runtime-divergence",
        file: other.id,
        message: "运行时无关的探针在 quickjs 中缺失",
        evidence: { vm: truncate(other.actual, 200) },
      });
    }

    if (!reported) {
      findings.push({
        severity: "error",
        code: "engine-runtime-divergence",
        message: "共享探针摘要不一致",
        evidence: { quickjs: quickjs.digest, vm: vm.digest },
      });
    }
  }

  return matched ? "pass" : "fail";
}

function checkEnvironmentIdentity(
  reports: EngineReports,
  findings: LaneFinding[],
  checks: EngineCheck[]
) {
  if (!reports.quickjs || !reports.vm) {
    return "skipped";
  }

  const matched =
    reports.quickjs.environmentHash === reports.vm.environmentHash;

  checks.push({
    id: "engine/environment-identity",
    kind: "environment-identity",
    status: matched ? "pass" : "fail",
    expected: reports.quickjs.environmentHash,
    actual: reports.vm.environmentHash,
  });

  if (!matched) {
    findings.push({
      severity: "error",
      code: "engine-environment-divergence",
      message: "两个运行时使用的环境源码指纹不同",
    });
  }

  return matched ? "pass" : "fail";
}

function sharedDigest(report: EngineProbeReport) {
  return {
    digest: hashJson(
      report.results
        .filter(sharedCategory)
        .map(({ id, status, actual }) => ({ id, status, actual }))
    ),
  };
}
