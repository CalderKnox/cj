import { writeFileSync } from "node:fs";
import process from "node:process";

import { createSandbox, runProbes } from "@cj/engine";

import { hashJson } from "../vv/harness/stable.js";

/**
 * 独立证据生成器：在两个运行时上执行完整探针集，并验证确定性 / 差分 /
 * 环境源码一致性。任何失败都会让进程以非零码退出。
 */

type Runtime = "quickjs" | "vm";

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
}

const RUNTIMES: readonly Runtime[] = ["quickjs", "vm"];
const SHARED_CATEGORY = (probe: { category: string }) =>
  probe.category !== "isolation";

const args = process.argv.slice(2);
const outputIndex = args.indexOf("--output");
const outputPath = outputIndex === -1 ? null : args[outputIndex + 1];
const timeoutMs = 1000;

const runtimes: Partial<Record<Runtime, RuntimeReport>> = {};

for (const runtime of RUNTIMES) {
  const sandbox = await createSandbox({ runtime, limits: { timeoutMs } });

  try {
    const report = runProbes(sandbox);
    runtimes[runtime] = {
      status: report.status === "pass" ? "pass" : "fail",
      passed: report.passed,
      failed: report.failed,
      total: report.total,
      digest: report.digest,
      environmentHash: report.environmentHash,
      configHash: report.configHash,
      probeSetHash: report.probeSetHash,
      failures: report.results
        .filter((entry) => entry.status !== "pass")
        .map((entry) => ({ id: entry.id, reason: entry.reason })),
      sharedDigest: sharedDigest(report),
    };
  } finally {
    await sandbox.dispose();
  }
}

const repeat = await createSandbox({
  runtime: "quickjs",
  limits: { timeoutMs },
});

let repeatDigest: string | undefined;

try {
  repeatDigest = runProbes(repeat).digest;
} finally {
  await repeat.dispose();
}

const determinism =
  runtimes.quickjs && repeatDigest === runtimes.quickjs.digest
    ? "pass"
    : "fail";

const differential =
  runtimes.quickjs &&
  runtimes.vm &&
  runtimes.quickjs.sharedDigest === runtimes.vm.sharedDigest
    ? "pass"
    : "fail";

const environment =
  runtimes.quickjs &&
  runtimes.vm &&
  runtimes.quickjs.environmentHash === runtimes.vm.environmentHash
    ? "pass"
    : "fail";

const failures = Object.entries(runtimes).flatMap(([runtime, report]) =>
  report.failures.map((failure) => ({ runtime, ...failure }))
);

const status =
  failures.length === 0 &&
  determinism === "pass" &&
  differential === "pass" &&
  environment === "pass"
    ? "pass"
    : "fail";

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

if (outputPath) {
  writeFileSync(outputPath, text, "utf-8");
} else {
  process.stdout.write(text);
}

process.exitCode = status === "pass" ? 0 : 1;

function sharedDigest(report: ReturnType<typeof runProbes>) {
  return hashJson(
    report.results
      .filter(SHARED_CATEGORY)
      .map(({ id, status: probeStatus, actual }) => ({
        id,
        status: probeStatus,
        actual,
      }))
  );
}
