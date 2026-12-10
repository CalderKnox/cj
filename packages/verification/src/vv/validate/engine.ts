import { createSandbox, hashJson, runProbes } from "@cj/engine";

import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";

const RUNTIMES = ["quickjs", "vm"] as const;

type Runtime = (typeof RUNTIMES)[number];
type ProbeReport = ReturnType<typeof runProbes>;
type ProbeResult = ProbeReport["results"][number];
type Reports = Partial<Record<Runtime, ProbeReport>>;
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
function messageOf<T>(error: T) {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;

    if (message !== undefined && message !== null) {
      return String(message);
    }
  }

  return String(error);
}

export const engineLane = {
  id: "validate/engine",
  label: "引擎对抗性验证",
  category: "validate",
  async run(ctx: StageContext) {
    const findings: LaneFinding[] = [];
    const checks: EngineCheck[] = [];
    const reports: Reports = {};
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

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        runtimes: RUNTIMES,
        probeSetHash: reports.quickjs?.probeSetHash ?? null,
        determinism,
        differential,
        environment,
      },
      checks,
      findings,
    };
  },
};

async function checkDeterminism(
  timeoutMs: number,
  reports: Reports,
  findings: LaneFinding[],
  checks: EngineCheck[]
) {
  const baseline = reports.quickjs;

  if (!baseline) {
    return "skipped";
  }

  let sandbox: Sandbox | null = null;

  try {
    sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs },
    });
    const repeat = runProbes(sandbox);
    const stable = repeat.digest === baseline.digest;
    checks.push({
      id: "engine/determinism",
      kind: "determinism",
      status: stable ? "pass" : "fail",
      expected: baseline.digest,
      actual: repeat.digest,
    });

    if (!stable) {
      findings.push({
        severity: "error",
        code: "engine-nondeterministic",
        message: "同一配置的两次探针运行摘要不一致",
      });
    }

    return stable ? "pass" : "fail";
  } catch (error) {
    findings.push({
      severity: "error",
      code: "engine-determinism-error",
      message: truncate(messageOf(error), 1000),
    });

    return "error";
  } finally {
    if (sandbox) {
      await sandbox.dispose();
    }
  }
}

function checkDifferential(
  reports: Reports,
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
    const vmById = Object.fromEntries(
      reports.vm.results.map((entry) => [entry.id, entry])
    );

    for (const entry of reports.quickjs.results) {
      const other = vmById[entry.id];

      if (!other) {
        continue;
      }

      if (entry.status === other.status && entry.actual === other.actual) {
        continue;
      }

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
  }

  return matched ? "pass" : "fail";
}

function checkEnvironmentIdentity(
  reports: Reports,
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

function sharedDigest(report: ProbeReport) {
  return {
    digest: hashJson(
      report.results
        .filter(sharedCategory)
        .map(({ id, status, actual }) => ({ id, status, actual }))
    ),
  };
}
