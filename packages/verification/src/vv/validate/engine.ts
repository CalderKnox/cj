import { createSandbox, hashJson } from "@cj/engine";
import {
  PINNED_PROBE_IDS,
  PINNED_PROBE_SET_HASH,
  PROOF_OBLIGATIONS,
  runProbes,
} from "@cj/engine/verify/index.js";

import { stableStringify, truncate } from "../harness/stable.js";
import { messageOf } from "../lanes.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";

const RUNTIMES = ["quickjs", "vm"] as const;

type Runtime = (typeof RUNTIMES)[number];
/** engine lane 单个运行时的探针报告。 */
export type EngineProbeReport = Omit<
  ReturnType<typeof runProbes>,
  "proofObligations"
> & {
  readonly proofObligations?: ReturnType<typeof runProbes>["proofObligations"];
};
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

        checkEngineProofObligations(runtime, report, findings, checks);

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

/**
 * Engine lane 的 proof-obligation 门禁：完整内置套件必须给出 pass 的
 * `proofObligations`、空问题列表、固定探针数量与固定探针集合哈希。
 * 缺失 / 部分结果 / 哈希漂移都失败关闭。
 */
export function checkEngineProofObligations(
  runtime: Runtime,
  report: EngineProbeReport,
  findings: LaneFinding[],
  checks: EngineCheck[]
) {
  const problems: string[] = [];
  const proof = report.proofObligations;

  if (!proof || typeof proof !== "object") {
    problems.push("proofObligations is missing");
  } else {
    if (proof.status !== "pass") {
      problems.push(`proofObligations.status is ${String(proof.status)}`);
    }

    if (!Array.isArray(proof.issues) || proof.issues.length > 0) {
      const count = Array.isArray(proof.issues) ? proof.issues.length : "?";
      problems.push(`proofObligations.issues has ${String(count)} entries`);
    }

    if (
      !Array.isArray(proof.obligations) ||
      proof.obligations.length !== PROOF_OBLIGATIONS.length
    ) {
      const count = Array.isArray(proof.obligations)
        ? proof.obligations.length
        : "?";
      problems.push(
        `proofObligations.obligations has ${String(count)} entries (expected ${PROOF_OBLIGATIONS.length})`
      );
    } else if (!proofObligationMetadataMatches(proof.obligations)) {
      problems.push(
        "proofObligations.obligations metadata does not match PROOF_OBLIGATIONS"
      );
    }
  }

  if (report.probeSetHash !== PINNED_PROBE_SET_HASH) {
    problems.push(
      `probeSetHash ${report.probeSetHash} does not match pinned ${PINNED_PROBE_SET_HASH}`
    );
  }

  if (report.total !== PINNED_PROBE_IDS.length) {
    problems.push(
      `probe count ${report.total} does not match pinned ${PINNED_PROBE_IDS.length}`
    );
  }

  const status = problems.length === 0 ? "pass" : "fail";

  checks.push({
    id: `engine/${runtime}/proof-obligations`,
    kind: "proof-obligations",
    status,
    expected: "pass",
    actual: problems.length === 0 ? "pass" : problems.join("; "),
  });

  for (const problem of problems) {
    findings.push({
      severity: "error",
      code: "engine-proof-obligation-failed",
      file: `${runtime}:proofObligations`,
      message: truncate(problem, 1000),
    });
  }

  return status === "pass";
}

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
        repeat.probeSetHash === PINNED_PROBE_SET_HASH &&
        repeat.proofObligations?.status === "pass" &&
        Array.isArray(repeat.proofObligations.issues) &&
        repeat.proofObligations.issues.length === 0 &&
        Array.isArray(repeat.proofObligations.obligations) &&
        proofObligationMetadataMatches(repeat.proofObligations.obligations) &&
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

type ProofObligationMetadata = NonNullable<
  EngineProbeReport["proofObligations"]
>["obligations"];

/**
 * 校验证明义务元数据与引擎内置 `PROOF_OBLIGATIONS` 的精确映射一致，
 * 防止伪造数量相同但内容漂移的义务清单通过 V&V 门禁。
 *
 * @param obligations - 待校验的义务元数据
 * @returns 是否与内置映射逐字段一致
 */
export function proofObligationMetadataMatches(
  obligations: ProofObligationMetadata
) {
  const expected = PROOF_OBLIGATIONS.map(
    ({ id, title, probes, testFiles, lanes }) => ({
      id,
      title,
      probes: probes.map(({ id: probeId, category }) => ({
        id: probeId,
        category,
      })),
      testFiles: [...testFiles],
      lanes: [...lanes],
    })
  );

  try {
    return stableStringify(obligations) === stableStringify(expected);
  } catch {
    return false;
  }
}
