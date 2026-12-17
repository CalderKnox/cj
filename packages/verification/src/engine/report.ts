import { realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { createSandbox, runProbes } from "@cj/engine";

import { hashJson } from "../vv/harness/stable.js";

/**
 * 独立证据生成器：在两个运行时上执行完整探针集，并验证确定性 / 差分 /
 * 环境源码一致性。任何失败都会让进程以非零码退出。
 */

type Runtime = "quickjs" | "vm";
type ProbeReport = ReturnType<typeof runProbes>;

interface ReportFailure {
  runtime?: Runtime;
  id: string;
  reason: string | null;
}

interface RuntimeReport {
  status: "pass" | "fail";
  passed: number;
  failed: number;
  total: number;
  digest: string;
  environmentHash: string;
  configHash: string;
  probeSetHash: string;
  failures: { id: string; reason: string | null }[];
  sharedDigest: string;
  sharedProbes: number;
}

/** 报告 CLI 的解析结果。 */
export type ReportArgs =
  | { ok: true; outputPath: string | null }
  | { ok: false; error: string };

/** 解析报告命令的 CLI 参数；缺少值的 `--output` 失败关闭。 */
export function parseReportArgs(argv: readonly string[]) {
  let outputPath: string | null = null;
  let sawOutput = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";

    if (arg === "--output") {
      if (sawOutput) {
        return parseError("--output specified more than once");
      }

      const value = argv[index + 1];

      if (value === undefined || value === "" || value.startsWith("--")) {
        return parseError("--output requires a path value");
      }

      sawOutput = true;
      outputPath = value;
      index++;
      continue;
    }

    if (arg.startsWith("--output=")) {
      if (sawOutput) {
        return parseError("--output specified more than once");
      }

      const value = arg.slice("--output=".length);

      if (value === "") {
        return parseError("--output requires a path value");
      }

      sawOutput = true;
      outputPath = value;
      continue;
    }

    return parseError(`unknown argument: ${arg}`);
  }

  const success: ReportArgs = { ok: true, outputPath };

  return success;
}

function parseError(error: string) {
  const failure: ReportArgs = { ok: false, error };

  return failure;
}

/** 汇总单个运行时的探针报告，并拒绝计数 / 状态 / 共享探针不一致。 */
export function summarizeRuntimeReport(report: ProbeReport) {
  const results = Array.isArray(report.results) ? report.results : [];
  const failures = results
    .filter((entry) => entry.status !== "pass")
    .map((entry) => ({ id: entry.id, reason: entry.reason ?? null }));
  const issues: { id: string; reason: string | null }[] = [];

  if (!isNonNegativeInteger(report.total)) {
    issues.push({
      id: "total",
      reason: "total must be a non-negative integer",
    });
  } else if (report.total !== results.length) {
    issues.push({
      id: "total",
      reason: `total ${report.total} does not match ${results.length} results`,
    });
  }

  if (!isNonNegativeInteger(report.passed)) {
    issues.push({
      id: "passed",
      reason: "passed must be a non-negative integer",
    });
  }

  if (!isNonNegativeInteger(report.failed)) {
    issues.push({
      id: "failed",
      reason: "failed must be a non-negative integer",
    });
  }

  if (
    isNonNegativeInteger(report.passed) &&
    isNonNegativeInteger(report.failed) &&
    isNonNegativeInteger(report.total)
  ) {
    if (report.passed + report.failed !== report.total) {
      issues.push({
        id: "counts",
        reason: "passed + failed must equal total",
      });
    }

    if (report.failed !== failures.length) {
      issues.push({
        id: "failed",
        reason: `failed ${report.failed} does not match ${failures.length} failed results`,
      });
    }

    if (report.passed !== results.length - failures.length) {
      issues.push({
        id: "passed",
        reason: `passed ${report.passed} does not match ${results.length - failures.length} passing results`,
      });
    }

    const expectedStatus =
      report.failed === 0 && report.total > 0 ? "pass" : "fail";

    if (report.status !== expectedStatus) {
      issues.push({
        id: "status",
        reason: `status ${report.status} is inconsistent with failed=${report.failed}`,
      });
    }
  }

  if (report.total <= 0) {
    issues.push({ id: "empty-probes", reason: "probe report has no results" });
  }

  if (typeof report.digest !== "string" || report.digest.length === 0) {
    issues.push({ id: "digest", reason: "probe digest is missing" });
  }

  if (
    typeof report.environmentHash !== "string" ||
    report.environmentHash.length === 0
  ) {
    issues.push({
      id: "environmentHash",
      reason: "environment hash is missing",
    });
  }

  if (typeof report.configHash !== "string" || report.configHash.length === 0) {
    issues.push({ id: "configHash", reason: "config hash is missing" });
  }

  if (
    typeof report.probeSetHash !== "string" ||
    report.probeSetHash.length === 0
  ) {
    issues.push({ id: "probeSetHash", reason: "probe set hash is missing" });
  }

  const shared = results.filter(SHARED_CATEGORY);

  if (shared.length === 0) {
    issues.push({
      id: "shared-probes",
      reason: "no shared runtime-independent probes were executed",
    });
  }

  const allFailures = [...failures, ...issues];
  const summary: RuntimeReport = {
    status:
      report.status === "pass" && allFailures.length === 0 ? "pass" : "fail",
    passed: report.passed,
    failed: report.failed,
    total: report.total,
    digest: report.digest,
    environmentHash: report.environmentHash,
    configHash: report.configHash,
    probeSetHash: report.probeSetHash,
    failures: allFailures,
    sharedDigest: sharedDigestFrom(shared),
    sharedProbes: shared.length,
  };

  return summary;
}

/** 综合运行时状态、探针一致性与三个绑定检查得出总状态。 */
export function computeOverallStatus(input: {
  readonly runtimes: Partial<Record<Runtime, RuntimeReport>>;
  readonly failures: readonly ReportFailure[];
  readonly determinism: string;
  readonly differential: string;
  readonly environment: string;
}) {
  const runtimesOk = RUNTIMES.every((runtime) => {
    const report = input.runtimes[runtime];

    return (
      report !== undefined &&
      report.status === "pass" &&
      report.total > 0 &&
      report.sharedProbes > 0 &&
      report.passed === report.total &&
      report.failed === 0 &&
      report.passed + report.failed === report.total &&
      report.failures.length === 0
    );
  });

  return runtimesOk &&
    input.failures.length === 0 &&
    input.determinism === "pass" &&
    input.differential === "pass" &&
    input.environment === "pass"
    ? "pass"
    : "fail";
}

/** 生成并写出 / 打印引擎验证证据。 */
async function main() {
  const parsed = parseReportArgs(process.argv.slice(2));

  if (!parsed.ok) {
    process.stderr.write(`cj-engine-report: ${parsed.error}\n`);
    process.exitCode = 2;

    return;
  }

  const runtimes: Partial<Record<Runtime, RuntimeReport>> = {};

  for (const runtime of RUNTIMES) {
    const sandbox = await createSandbox({ runtime, limits: { timeoutMs } });

    try {
      runtimes[runtime] = summarizeRuntimeReport(runProbes(sandbox));
    } finally {
      await sandbox.dispose();
    }
  }

  const repeat = await createSandbox({
    runtime: "quickjs",
    limits: { timeoutMs },
  });

  let repeatReport: RuntimeReport | undefined;

  try {
    repeatReport = summarizeRuntimeReport(runProbes(repeat));
  } finally {
    await repeat.dispose();
  }

  const quickjs = runtimes.quickjs;
  const determinism =
    quickjs &&
    repeatReport &&
    quickjs.status === "pass" &&
    repeatReport.status === "pass" &&
    quickjs.digest.length > 0 &&
    repeatReport.digest === quickjs.digest
      ? "pass"
      : "fail";

  const vm = runtimes.vm;
  const differential =
    quickjs &&
    vm &&
    quickjs.sharedProbes > 0 &&
    vm.sharedProbes > 0 &&
    quickjs.sharedProbes === vm.sharedProbes &&
    quickjs.sharedDigest === vm.sharedDigest
      ? "pass"
      : "fail";

  const environment =
    quickjs &&
    vm &&
    quickjs.environmentHash.length > 0 &&
    quickjs.environmentHash === vm.environmentHash
      ? "pass"
      : "fail";

  const failures: ReportFailure[] = RUNTIMES.flatMap((runtime) => {
    const report = runtimes[runtime];

    return report
      ? report.failures.map((failure) => ({ runtime, ...failure }))
      : [{ runtime, id: "runtime-missing", reason: "runtime report missing" }];
  });

  const status = computeOverallStatus({
    runtimes,
    failures,
    determinism,
    differential,
    environment,
  });

  const body = {
    schemaVersion: 1,
    status,
    probeSetHash: runtimes.quickjs?.probeSetHash ?? null,
    environmentHash: runtimes.quickjs?.environmentHash ?? null,
    configHash: runtimes.quickjs?.configHash ?? null,
    determinism,
    differential,
    environment,
    runtimes,
    failures,
  };

  const evidence = { ...body, digest: hashJson(body) };
  const text = `${JSON.stringify(evidence, null, 2)}\n`;

  if (parsed.outputPath) {
    writeFileSync(parsed.outputPath, text, "utf-8");
  } else {
    process.stdout.write(text);
  }

  process.exitCode = status === "pass" ? 0 : 1;
}

const RUNTIMES: readonly Runtime[] = ["quickjs", "vm"];
const SHARED_CATEGORY = (probe: { category: string }) =>
  probe.category !== "isolation";
const timeoutMs = 1000;

function isNonNegativeInteger(value: number) {
  return Number.isInteger(value) && value >= 0;
}

function sharedDigestFrom(
  results: readonly {
    id: string;
    status: string;
    actual: string;
  }[]
) {
  return hashJson(
    results.map(({ id, status, actual }) => ({ id, status, actual }))
  );
}

function isMainModule() {
  const entry = process.argv[1];

  if (!entry) {
    return false;
  }

  try {
    return realpathSync(entry) === realpathSync(import.meta.filename);
  } catch {
    return path.resolve(entry) === path.resolve(import.meta.filename);
  }
}

if (isMainModule()) {
  await main();
}
