/* oxlint-disable landmines/no-explicit-return-types, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-object-parameters, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, sonarjs/max-union-size -- engine report verifier and parser validate untrusted probe JSON at one boundary and pin explicit evidence contracts */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { createSandbox } from "@cj/engine";
import { PROBE_SET_HASH, runProbes } from "@cj/engine/verify/index.js";

import { hashJson, sha256 } from "../vv/harness/stable.js";

/**
 * 独立证据生成器：在两个运行时上执行完整探针集，并验证确定性 / 差分 /
 * 环境源码一致性。任何失败都会让进程以非零码退出。
 *
 * 注意：报告中的 SHA-256 摘要与链只能证明“内容与记录一致”。能够重写
 * 全部文件的攻击者可以重新计算摘要；真实性需要签名或外部 provenance。
 */

type Runtime = "quickjs" | "vm";
type ProbeReport = Omit<ReturnType<typeof runProbes>, "proofObligations"> & {
  readonly proofObligations?: ReturnType<typeof runProbes>["proofObligations"];
};

interface ReportFailure {
  runtime?: Runtime;
  id: string;
  reason: string | null;
}

interface RuntimeFailure {
  id: string;
  reason: string | null;
}

interface RuntimeReport {
  status: "pass" | "fail";
  passed: number;
  failed: number;
  total: number;
  digest: string | null;
  environmentHash: string | null;
  configHash: string | null;
  probeSetHash: string | null;
  failures: RuntimeFailure[];
  sharedDigest: string;
  sharedProbes: number;
}

/** 未签名 SHA-256 证据的能力边界说明；写入报告元数据与代码注释。 */
export const UNSIGNED_INTEGRITY_NOTICE =
  "The unsigned SHA-256 digest/chain detects internal inconsistency and accidental or partial tampering only. " +
  "It does not defend against an attacker who can rewrite every file and recompute every hash. " +
  "Authenticity requires signatures or external provenance.";

const INTEGRITY_METADATA = {
  algorithm: "sha256",
  signed: false,
  consistencyOnly: true,
  authenticity: "none",
  notice: UNSIGNED_INTEGRITY_NOTICE,
} as const;

const RUNTIMES: readonly Runtime[] = ["quickjs", "vm"];
const SHARED_CATEGORY = (probe: { category: string }) =>
  probe.category !== "isolation";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DEFAULT_TIMEOUT_MS = 1000;

const REPORT_KEYS = new Set([
  "runtime",
  "configHash",
  "environmentHash",
  "probeSetHash",
  "total",
  "passed",
  "failed",
  "status",
  "durationMs",
  "groups",
  "results",
  "proofObligations",
  "digest",
]);

const PROBE_RESULT_KEYS = new Set([
  "id",
  "category",
  "description",
  "status",
  "expected",
  "actual",
  "valuesHash",
  "reason",
  "durationMs",
  "truncated",
  "timedOut",
  "asyncError",
]);

const EVIDENCE_KEYS = new Set([
  "schemaVersion",
  "status",
  "probeSetHash",
  "environmentHash",
  "configHash",
  "determinism",
  "differential",
  "environment",
  "runtimes",
  "failures",
  "repetition",
  "integrity",
  "digest",
]);

const RUNTIME_REPORT_KEYS = new Set([
  "status",
  "passed",
  "failed",
  "total",
  "digest",
  "environmentHash",
  "configHash",
  "probeSetHash",
  "failures",
  "sharedDigest",
  "sharedProbes",
]);

const FAILURE_KEYS = new Set(["runtime", "id", "reason"]);
const INTEGRITY_KEYS = new Set([
  "algorithm",
  "signed",
  "consistencyOnly",
  "authenticity",
  "notice",
]);

interface NormalizedProbeResult {
  id: string;
  category: string;
  description: string;
  status: "pass" | "fail";
  expected: string;
  actual: string;
  valuesHash: string;
  reason: string | null;
  truncated: boolean;
  timedOut: boolean;
  asyncError: string | null;
}

interface RuntimeAnalysis {
  summary: RuntimeReport;
  normalized: NormalizedProbeResult[];
  shared: NormalizedProbeResult[];
}

interface ExpectedRuntimeHashes {
  runtime?: Runtime;
  configHash?: string;
  environmentHash?: string;
  probeSetHash?: string;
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

/** 原子写出报告：同目录随机 O_EXCL 临时文件写完、fsync 后 rename，并 fsync 目录。 */
function atomicWriteFileSync(outputPath: string, text: string) {
  const resolved = path.resolve(outputPath);
  const directory = path.dirname(resolved);
  const temporary = path.join(
    directory,
    `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`
  );
  let descriptor: number | null = null;

  try {
    descriptor = openSync(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600
    );
    writeFileSync(descriptor, text, "utf-8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, resolved);
    fsyncDirectory(directory);
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Ignore close failures while unwinding the original error.
      }
    }

    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist if open failed.
    }

    throw error;
  }
}

function fsyncDirectory(directory: string) {
  let descriptor: number | null = null;

  try {
    descriptor = openSync(directory, constants.O_RDONLY);
    fsyncSync(descriptor);
  } catch {
    // Directory fsync is best effort on platforms that do not support it.
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Ignore close failures on directory descriptors.
      }
    }
  }
}

/** 汇总单个运行时的探针报告，并拒绝计数 / 状态 / 共享探针不一致。 */
export function summarizeRuntimeReport(
  report: ProbeReport,
  expected?: ExpectedRuntimeHashes
) {
  return analyzeRuntimeReport(report, expected).summary;
}

function analyzeRuntimeReport(
  report: ProbeReport,
  expected?: ExpectedRuntimeHashes
): RuntimeAnalysis {
  const issues: RuntimeFailure[] = [];
  const failures: RuntimeFailure[] = [];
  const normalized: NormalizedProbeResult[] = [];
  const rawEntries = readProbeEntries(report, issues);
  const seenIds = new Set<string>();

  if (
    expected?.runtime !== undefined &&
    isRecordValue(report) &&
    Reflect.get(report, "runtime") !== expected.runtime
  ) {
    issues.push({
      id: "runtime",
      reason: `runtime must be ${expected.runtime}`,
    });
  }

  validateReportEnvelope(report, expected, issues);

  for (let index = 0; index < rawEntries.length; index++) {
    const validation = validateProbeResult(rawEntries[index], index);

    if (!validation.ok) {
      failures.push({ id: validation.id, reason: validation.reason });
      issues.push({ id: validation.id, reason: validation.reason });
      continue;
    }

    if (seenIds.has(validation.entry.id)) {
      const reason = `duplicate probe id: ${validation.entry.id}`;

      failures.push({ id: validation.entry.id, reason });
      issues.push({ id: validation.entry.id, reason });
      continue;
    }

    seenIds.add(validation.entry.id);
    normalized.push(validation.entry);

    if (validation.entry.status !== "pass") {
      failures.push({
        id: validation.entry.id,
        reason: validation.entry.reason,
      });
    }
  }

  validateCounts(report, rawEntries.length, failures, issues);
  validateGroupsConsistency(report, normalized, issues);

  const digest = readDigestField(report, "digest", issues);
  const environmentHash = readDigestField(report, "environmentHash", issues);
  const configHash = readDigestField(report, "configHash", issues);
  const probeSetHash = readDigestField(report, "probeSetHash", issues);

  if (digest !== null) {
    const recomputed = probeDigestFrom(normalized);

    if (digest !== recomputed) {
      issues.push({
        id: "digest",
        reason: `probe digest does not match results (expected ${recomputed})`,
      });
    }
  }

  if (expected !== undefined) {
    compareExpectedHash(issues, "configHash", expected.configHash, configHash);
    compareExpectedHash(
      issues,
      "environmentHash",
      expected.environmentHash,
      environmentHash
    );
    compareExpectedHash(
      issues,
      "probeSetHash",
      expected.probeSetHash,
      probeSetHash
    );
  }

  const shared = normalized.filter(SHARED_CATEGORY);

  if (shared.length === 0) {
    issues.push({
      id: "shared-probes",
      reason: "no shared runtime-independent probes were executed",
    });
  }

  const allFailures = [...failures, ...issues];
  const summary: RuntimeReport = {
    status:
      isRecordValue(report) &&
      Reflect.get(report, "status") === "pass" &&
      allFailures.length === 0
        ? "pass"
        : "fail",
    passed: readCountValue(report, "passed"),
    failed: readCountValue(report, "failed"),
    total: readCountValue(report, "total"),
    digest,
    environmentHash,
    configHash,
    probeSetHash,
    failures: allFailures,
    sharedDigest: sharedDigestFrom(shared),
    sharedProbes: shared.length,
  };

  return { summary, normalized, shared };
}

function readProbeEntries(report: ProbeReport, issues: RuntimeFailure[]) {
  if (!isRecordValue(report)) {
    issues.push({ id: "report", reason: "probe report must be an object" });

    return [] as unknown[];
  }

  const rawResults: unknown = Reflect.get(report, "results");

  if (!Array.isArray(rawResults)) {
    issues.push({ id: "results", reason: "results must be an array" });

    return [] as unknown[];
  }

  return rawResults as unknown[];
}

function validateReportEnvelope(
  report: ProbeReport,
  expected: ExpectedRuntimeHashes | undefined,
  issues: RuntimeFailure[]
) {
  if (!isRecordValue(report)) {
    return;
  }

  for (const key of Object.keys(report)) {
    if (!REPORT_KEYS.has(key)) {
      issues.push({ id: "report", reason: `unknown report field: ${key}` });
    }
  }

  const runtime: unknown = Reflect.get(report, "runtime");

  if (runtime !== "quickjs" && runtime !== "vm") {
    issues.push({
      id: "runtime",
      reason: "runtime must be quickjs or vm",
    });
  } else if (expected?.runtime !== undefined && runtime !== expected.runtime) {
    // expected.runtime mismatch is reported by analyzeRuntimeReport.
  }

  const durationMs: unknown = Reflect.get(report, "durationMs");

  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    issues.push({
      id: "durationMs",
      reason: "durationMs must be a non-negative finite number",
    });
  }

  validateProofObligationsField(
    Reflect.get(report, "proofObligations"),
    issues
  );

  const groups: unknown = Reflect.get(report, "groups");

  if (!isRecordValue(groups)) {
    issues.push({ id: "groups", reason: "groups must be an object" });

    return;
  }

  for (const [category, group] of Object.entries(groups)) {
    if (!isRecordValue(group)) {
      issues.push({
        id: "groups",
        reason: `groups.${category} must be an object`,
      });
      continue;
    }

    for (const key of Object.keys(group)) {
      if (key !== "total" && key !== "passed" && key !== "failed") {
        issues.push({
          id: "groups",
          reason: `groups.${category} has unknown field: ${key}`,
        });
      }
    }

    validateGroupCounts(category, group, issues);
  }
}

function validateProofObligationsField(
  value: unknown,
  issues: RuntimeFailure[]
) {
  if (value === undefined || value === null) {
    return;
  }

  if (!isRecordValue(value)) {
    issues.push({
      id: "proofObligations",
      reason: "proofObligations must be an object or null",
    });
    return;
  }

  const status: unknown = Reflect.get(value, "status");

  if (status !== "pass" && status !== "fail") {
    issues.push({
      id: "proofObligations",
      reason: "proofObligations.status must be pass or fail",
    });
  } else if (status === "fail") {
    issues.push({
      id: "proofObligations",
      reason: "proofObligations.status fail is not allowed in a report",
    });
  }

  if (!Array.isArray(Reflect.get(value, "obligations"))) {
    issues.push({
      id: "proofObligations",
      reason: "proofObligations.obligations must be an array",
    });
  }

  const proofIssues: unknown = Reflect.get(value, "issues");

  if (!Array.isArray(proofIssues)) {
    issues.push({
      id: "proofObligations",
      reason: "proofObligations.issues must be an array",
    });
  } else if (proofIssues.length > 0) {
    issues.push({
      id: "proofObligations",
      reason: "proofObligations.issues must be empty",
    });
  }
}

function validateGroupsConsistency(
  report: ProbeReport,
  normalized: readonly NormalizedProbeResult[],
  issues: RuntimeFailure[]
) {
  if (!isRecordValue(report)) {
    return;
  }

  const groups: unknown = Reflect.get(report, "groups");

  if (!isRecordValue(groups)) {
    return;
  }

  const expected = new Map<
    string,
    { total: number; passed: number; failed: number }
  >();

  for (const entry of normalized) {
    const group = expected.get(entry.category) ?? {
      total: 0,
      passed: 0,
      failed: 0,
    };

    group.total++;

    if (entry.status === "pass") {
      group.passed++;
    } else {
      group.failed++;
    }

    expected.set(entry.category, group);
  }

  for (const [category, counts] of expected) {
    const group: unknown = Reflect.get(groups, category);

    if (!isRecordValue(group)) {
      issues.push({
        id: "groups",
        reason: `groups.${category} is missing for executed results`,
      });
      continue;
    }

    const total: unknown = Reflect.get(group, "total");
    const passed: unknown = Reflect.get(group, "passed");
    const failed: unknown = Reflect.get(group, "failed");

    if (
      total !== counts.total ||
      passed !== counts.passed ||
      failed !== counts.failed
    ) {
      issues.push({
        id: "groups",
        reason: `groups.${category} counts do not match normalized results`,
      });
    }
  }

  for (const category of Object.keys(groups)) {
    if (!expected.has(category)) {
      issues.push({
        id: "groups",
        reason: `groups.${category} has no matching normalized results`,
      });
    }
  }
}

function validateGroupCounts(
  category: string,
  group: object,
  issues: RuntimeFailure[]
) {
  const total: unknown = Reflect.get(group, "total");
  const passed: unknown = Reflect.get(group, "passed");
  const failed: unknown = Reflect.get(group, "failed");

  if (
    !isNonNegativeInteger(total) ||
    !isNonNegativeInteger(passed) ||
    !isNonNegativeInteger(failed)
  ) {
    issues.push({
      id: "groups",
      reason: `groups.${category} counts must be non-negative integers`,
    });
    return;
  }

  if (passed + failed !== total) {
    issues.push({
      id: "groups",
      reason: `groups.${category} passed + failed must equal total`,
    });
  }
}

function validateCounts(
  report: ProbeReport,
  entryCount: number,
  failures: readonly RuntimeFailure[],
  issues: RuntimeFailure[]
) {
  if (!isRecordValue(report)) {
    return;
  }

  const total: unknown = Reflect.get(report, "total");
  const passed: unknown = Reflect.get(report, "passed");
  const failed: unknown = Reflect.get(report, "failed");

  if (!isNonNegativeInteger(total)) {
    issues.push({
      id: "total",
      reason: "total must be a non-negative integer",
    });
  } else if (total !== entryCount) {
    issues.push({
      id: "total",
      reason: `total ${total} does not match ${entryCount} results`,
    });
  }

  if (!isNonNegativeInteger(passed)) {
    issues.push({
      id: "passed",
      reason: "passed must be a non-negative integer",
    });
  }

  if (!isNonNegativeInteger(failed)) {
    issues.push({
      id: "failed",
      reason: "failed must be a non-negative integer",
    });
  }

  if (
    isNonNegativeInteger(total) &&
    isNonNegativeInteger(passed) &&
    isNonNegativeInteger(failed)
  ) {
    if (passed + failed !== total) {
      issues.push({ id: "counts", reason: "passed + failed must equal total" });
    }

    if (failed !== failures.length) {
      issues.push({
        id: "failed",
        reason: `failed ${failed} does not match ${failures.length} failed results`,
      });
    }

    if (passed !== entryCount - failures.length) {
      issues.push({
        id: "passed",
        reason: `passed ${passed} does not match ${entryCount - failures.length} passing results`,
      });
    }

    const expectedStatus = failed === 0 && total > 0 ? "pass" : "fail";
    const status: unknown = Reflect.get(report, "status");

    if (status !== "pass" && status !== "fail") {
      issues.push({
        id: "status",
        reason: "status must be pass or fail",
      });
    } else if (status !== expectedStatus) {
      issues.push({
        id: "status",
        reason: `status ${status} is inconsistent with failed=${failed}`,
      });
    }
  }

  if (isNonNegativeInteger(total) && total <= 0) {
    issues.push({ id: "empty-probes", reason: "probe report has no results" });
  }
}

function readCountValue(report: ProbeReport, key: string) {
  if (!isRecordValue(report)) {
    return 0;
  }

  const value: unknown = Reflect.get(report, key);

  return isNonNegativeInteger(value) ? value : 0;
}

function readDigestField(
  report: ProbeReport,
  key: "digest" | "environmentHash" | "configHash" | "probeSetHash",
  issues: RuntimeFailure[]
) {
  if (!isRecordValue(report)) {
    issues.push({ id: key, reason: `${key} is missing` });
    return null;
  }

  const value: unknown = Reflect.get(report, key);

  if (typeof value !== "string" || value.length === 0) {
    issues.push({ id: key, reason: `${key} is missing` });
    return null;
  }

  if (!isSha256Hex(value)) {
    issues.push({
      id: key,
      reason: `${key} must be a lowercase sha256 hex digest`,
    });
    return null;
  }

  return value;
}

function compareExpectedHash(
  issues: RuntimeFailure[],
  key: "configHash" | "environmentHash" | "probeSetHash",
  expected: string | undefined,
  actual: string | null
) {
  if (expected === undefined) {
    return;
  }

  if (!isSha256Hex(expected)) {
    issues.push({
      id: key,
      reason: `expected ${key} must be a lowercase sha256 hex digest`,
    });
    return;
  }

  if (actual !== expected) {
    issues.push({
      id: key,
      reason: `${key} does not match the recomputed value`,
    });
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- malformed report entries are validated here at the boundary
function validateProbeResult(entry: unknown, index: number) {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return {
      ok: false as const,
      id: `results[${index}]`,
      reason: "probe result must be an object",
    };
  }

  const rawId: unknown = Reflect.get(entry, "id");
  const id =
    typeof rawId === "string" && rawId.length > 0 ? rawId : `results[${index}]`;

  if (typeof rawId !== "string" || rawId.length === 0) {
    return {
      ok: false as const,
      id,
      reason: "probe result id must be a non-empty string",
    };
  }

  for (const key of Object.keys(entry)) {
    if (!PROBE_RESULT_KEYS.has(key)) {
      return {
        ok: false as const,
        id,
        reason: `unknown probe result field: ${key}`,
      };
    }
  }

  const status: unknown = Reflect.get(entry, "status");

  if (status !== "pass" && status !== "fail") {
    return {
      ok: false as const,
      id,
      reason: "probe result status must be pass or fail",
    };
  }

  const category: unknown = Reflect.get(entry, "category");

  if (typeof category !== "string" || category.length === 0) {
    return {
      ok: false as const,
      id,
      reason: "probe result category must be a non-empty string",
    };
  }

  const stringFields: readonly [string, string][] = [
    ["description", "description"],
    ["expected", "expected"],
    ["actual", "actual"],
  ];

  for (const [key, label] of stringFields) {
    if (typeof Reflect.get(entry, key) !== "string") {
      return {
        ok: false as const,
        id,
        reason: `probe result ${label} must be a string`,
      };
    }
  }

  const valuesHash: unknown = Reflect.get(entry, "valuesHash");

  if (typeof valuesHash !== "string" || !isSha256Hex(valuesHash)) {
    return {
      ok: false as const,
      id,
      reason: "probe result valuesHash must be a sha256 hex digest",
    };
  }

  const reason: unknown = Reflect.get(entry, "reason");

  if (reason !== null && typeof reason !== "string") {
    return {
      ok: false as const,
      id,
      reason: "probe result reason must be a string or null",
    };
  }

  const asyncError: unknown = Reflect.get(entry, "asyncError");

  if (asyncError !== null && typeof asyncError !== "string") {
    return {
      ok: false as const,
      id,
      reason: "probe result asyncError must be a string or null",
    };
  }

  const durationMs: unknown = Reflect.get(entry, "durationMs");

  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return {
      ok: false as const,
      id,
      reason: "probe result durationMs must be a non-negative finite number",
    };
  }

  if (
    typeof Reflect.get(entry, "truncated") !== "boolean" ||
    typeof Reflect.get(entry, "timedOut") !== "boolean"
  ) {
    return {
      ok: false as const,
      id,
      reason: "probe result truncated / timedOut must be booleans",
    };
  }

  const normalized: NormalizedProbeResult = {
    id,
    category,
    description: String(Reflect.get(entry, "description")),
    status,
    expected: String(Reflect.get(entry, "expected")),
    actual: String(Reflect.get(entry, "actual")),
    valuesHash,
    reason: reason as string | null,
    truncated: Boolean(Reflect.get(entry, "truncated")),
    timedOut: Boolean(Reflect.get(entry, "timedOut")),
    asyncError: asyncError as string | null,
  };

  return { ok: true as const, entry: normalized };
}

function probeDigestFrom(results: readonly NormalizedProbeResult[]) {
  return hashJson(
    results.map(
      ({
        id,
        status,
        actual,
        reason,
        valuesHash,
        truncated,
        timedOut,
        asyncError,
      }) => ({
        id,
        status,
        actual,
        reason,
        valuesHash,
        truncated,
        timedOut,
        asyncError,
      })
    )
  );
}

function sharedDigestFrom(results: readonly NormalizedProbeResult[]) {
  return hashJson(
    results.map(
      ({
        id,
        category,
        status,
        actual,
        valuesHash,
        reason,
        truncated,
        timedOut,
        asyncError,
      }) => ({
        id,
        category,
        status,
        actual,
        valuesHash,
        reason,
        truncated,
        timedOut,
        asyncError,
      })
    )
  );
}

/** 规范化完整探针结果集合（含 category / description / expected，不含耗时）。 */
export function normalizeRuntimeResults(report: ProbeReport) {
  const issues: RuntimeFailure[] = [];
  const entries = readProbeEntries(report, issues);
  const normalized: NormalizedProbeResult[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < entries.length; index++) {
    const validation = validateProbeResult(entries[index], index);

    if (!validation.ok || seen.has(validation.entry.id)) {
      continue;
    }

    seen.add(validation.entry.id);
    normalized.push(validation.entry);
  }

  return normalized;
}

/** 确定性：两个同运行时报告必须拥有完全一致的规范化结果集合与摘要。 */
export function determinismStatus(left: ProbeReport, right: ProbeReport) {
  const a = analyzeRuntimeReport(left);
  const b = analyzeRuntimeReport(right);
  const hashes = [
    "digest",
    "environmentHash",
    "configHash",
    "probeSetHash",
  ] as const;

  const sameHashes = hashes.every((key) => {
    const leftValue = a.summary[key];
    const rightValue = b.summary[key];

    return (
      leftValue !== null &&
      rightValue !== null &&
      leftValue === rightValue &&
      isSha256Hex(leftValue)
    );
  });

  return a.summary.status === "pass" &&
    b.summary.status === "pass" &&
    sameHashes &&
    a.summary.total > 0 &&
    a.summary.total === b.summary.total &&
    hashJson(a.normalized) === hashJson(b.normalized) &&
    hashJson(a.shared) === hashJson(b.shared)
    ? ("pass" as const)
    : ("fail" as const);
}

/**
 * 差分：共享探针必须拥有完全相同的 ID / category 集合，且结果一致。
 * 缺失任一运行时或任一共享探针都不允许通过。
 */
export function differentialStatus(left: ProbeReport, right: ProbeReport) {
  const a = analyzeRuntimeReport(left);
  const b = analyzeRuntimeReport(right);

  return a.summary.status === "pass" &&
    b.summary.status === "pass" &&
    sharedResultSetsMatch(a.shared, b.shared)
    ? ("pass" as const)
    : ("fail" as const);
}

function sharedResultSetsMatch(
  left: readonly NormalizedProbeResult[],
  right: readonly NormalizedProbeResult[]
) {
  if (left.length === 0 || left.length !== right.length) {
    return false;
  }

  const rightById = new Map(right.map((entry) => [entry.id, entry] as const));

  if (rightById.size !== right.length) {
    return false;
  }

  for (const entry of left) {
    const other = rightById.get(entry.id);

    if (!other || other.category !== entry.category) {
      return false;
    }

    if (hashJson(entry) !== hashJson(other)) {
      return false;
    }
  }

  return true;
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
      runtimeReportConsistent(report, "pass") &&
      report.sharedProbes > 0 &&
      report.passed === report.total &&
      report.failed === 0 &&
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

function runtimeReportConsistent(
  report: RuntimeReport,
  requiredStatus: "pass" | "fail"
) {
  if (report.status !== requiredStatus) {
    return false;
  }

  const countsOk =
    isNonNegativeInteger(report.total) &&
    isNonNegativeInteger(report.passed) &&
    isNonNegativeInteger(report.failed) &&
    report.passed + report.failed === report.total &&
    isNonNegativeInteger(report.sharedProbes) &&
    report.sharedProbes >= 0 &&
    isSha256Hex(report.sharedDigest);

  if (!countsOk) {
    return false;
  }

  const hashFields: readonly (string | null)[] = [
    report.digest,
    report.environmentHash,
    report.configHash,
    report.probeSetHash,
  ];

  if (requiredStatus === "pass") {
    return (
      report.total > 0 &&
      hashFields.every((value) => isSha256Hex(value)) &&
      Array.isArray(report.failures)
    );
  }

  return hashFields.every((value) => value === null || isSha256Hex(value));
}

/** 报告验证问题项。 */
export interface ReportIssue {
  id: string;
  reason: string;
}

/** 独立验证器的可选外部锚点。 */
export interface VerifyEngineReportOptions {
  expectedProbeSetHash?: string;
  expectedConfigHash?: string;
  expectedEnvironmentHash?: string;
}

/** 报告验证结果。 */
export interface EngineReportVerification {
  ok: boolean;
  issues: ReportIssue[];
}

/** 独立验证引擎证据报告；任何字段 / 摘要 / 交叉一致性异常都拒绝。 */
export function verifyEngineReport(
  document: unknown,
  options: VerifyEngineReportOptions = {}
): EngineReportVerification {
  const issues: ReportIssue[] = [];

  if (!isRecordValue(document)) {
    issues.push({ id: "report", reason: "report must be a JSON object" });

    return { ok: false, issues };
  }

  for (const key of Object.keys(document)) {
    if (!EVIDENCE_KEYS.has(key)) {
      issues.push({ id: "report", reason: `unknown report field: ${key}` });
    }
  }

  if (Reflect.get(document, "schemaVersion") !== 1) {
    issues.push({ id: "schemaVersion", reason: "schemaVersion must be 1" });
  }

  const status: unknown = Reflect.get(document, "status");

  if (status !== "pass" && status !== "fail") {
    issues.push({ id: "status", reason: "status must be pass or fail" });
  }

  const determinism = readPhaseField(document, "determinism", issues);
  const differential = readPhaseField(document, "differential", issues);
  const environment = readPhaseField(document, "environment", issues);

  validateTopLevelHashes(document, issues, options);

  const runtimes = validateRuntimes(document, issues);
  const failures = validateFailures(document, issues);
  const repetition = validateRepetition(document, issues);
  const integrity = validateIntegrity(document, issues);
  const digest = validateReportDigest(document, issues);

  if (digest !== null) {
    const body = withoutDigest(document);

    if (digest !== hashJson(body)) {
      issues.push({
        id: "digest",
        reason: "top-level digest does not match report body",
      });
    }
  }

  validateCrossConsistency({
    document,
    status,
    determinism,
    differential,
    environment,
    runtimes,
    failures,
    repetition,
    integrity,
    options,
    issues,
  });

  return { ok: issues.length === 0, issues };
}

/** 验证失败即抛错的严格包装。 */
export function assertValidEngineReport(
  document: unknown,
  options: VerifyEngineReportOptions = {}
) {
  const verification = verifyEngineReport(document, options);

  if (!verification.ok) {
    throw new Error(
      `Invalid engine report: ${verification.issues
        .map((issue) => `${issue.id}: ${issue.reason}`)
        .join("; ")}`
    );
  }

  return document;
}

function readPhaseField(document: object, key: string, issues: ReportIssue[]) {
  const value: unknown = Reflect.get(document, key);

  if (value !== "pass" && value !== "fail") {
    issues.push({ id: key, reason: `${key} must be pass or fail` });
    return null;
  }

  return value;
}

function validateTopLevelHashes(
  document: object,
  issues: ReportIssue[],
  options: VerifyEngineReportOptions
) {
  const keys = ["probeSetHash", "environmentHash", "configHash"] as const;
  const expected: Record<(typeof keys)[number], string | undefined> = {
    probeSetHash: options.expectedProbeSetHash ?? PROBE_SET_HASH,
    environmentHash: options.expectedEnvironmentHash,
    configHash: options.expectedConfigHash,
  };
  const required: Record<(typeof keys)[number], boolean> = {
    probeSetHash: options.expectedProbeSetHash !== undefined,
    environmentHash: options.expectedEnvironmentHash !== undefined,
    configHash: options.expectedConfigHash !== undefined,
  };

  for (const key of keys) {
    const value: unknown = Reflect.get(document, key);

    if (value !== null && !isSha256Hex(value)) {
      issues.push({
        id: key,
        reason: `${key} must be a sha256 hex digest or null`,
      });
      continue;
    }

    const expectedValue = expected[key];

    if (
      expectedValue !== undefined &&
      ((value === null && required[key]) ||
        (value !== null && value !== expectedValue))
    ) {
      issues.push({
        id: key,
        reason: `${key} does not match the expected value`,
      });
    }
  }
}

function validateRuntimes(document: object, issues: ReportIssue[]) {
  const raw: unknown = Reflect.get(document, "runtimes");
  const runtimes: Partial<Record<Runtime, RuntimeReport>> = {};

  if (!isRecordValue(raw)) {
    issues.push({ id: "runtimes", reason: "runtimes must be an object" });

    return runtimes;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (key !== "quickjs" && key !== "vm") {
      issues.push({
        id: "runtimes",
        reason: `unknown runtime entry: ${key}`,
      });
      continue;
    }

    const report = validateRuntimeReport(value, key, issues);

    if (report) {
      runtimes[key] = report;
    }
  }

  return runtimes;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted report values are validated here
function validateRuntimeReport(
  value: unknown,
  label: string,
  issues: ReportIssue[]
): RuntimeReport | null {
  if (!isRecordValue(value)) {
    issues.push({
      id: label,
      reason: `${label} report must be an object`,
    });
    return null;
  }

  for (const key of Object.keys(value)) {
    if (!RUNTIME_REPORT_KEYS.has(key)) {
      issues.push({
        id: label,
        reason: `${label} has unknown field: ${key}`,
      });
    }
  }

  const status: unknown = Reflect.get(value, "status");

  if (status !== "pass" && status !== "fail") {
    issues.push({ id: label, reason: `${label}.status must be pass or fail` });
  }

  const total: unknown = Reflect.get(value, "total");
  const passed: unknown = Reflect.get(value, "passed");
  const failed: unknown = Reflect.get(value, "failed");
  const sharedProbes: unknown = Reflect.get(value, "sharedProbes");

  for (const [key, count] of [
    ["total", total],
    ["passed", passed],
    ["failed", failed],
    ["sharedProbes", sharedProbes],
  ] as const) {
    if (!isNonNegativeInteger(count)) {
      issues.push({
        id: label,
        reason: `${label}.${key} must be a non-negative integer`,
      });
    }
  }

  if (
    isNonNegativeInteger(total) &&
    isNonNegativeInteger(passed) &&
    isNonNegativeInteger(failed) &&
    passed + failed !== total
  ) {
    issues.push({
      id: label,
      reason: `${label}.passed + failed must equal total`,
    });
  }

  const sharedDigest: unknown = Reflect.get(value, "sharedDigest");

  if (!isSha256Hex(sharedDigest)) {
    issues.push({
      id: label,
      reason: `${label}.sharedDigest must be a sha256 hex digest`,
    });
  }

  const hashValues = {
    digest: readNullableHash(value, "digest", label, issues),
    environmentHash: readNullableHash(value, "environmentHash", label, issues),
    configHash: readNullableHash(value, "configHash", label, issues),
    probeSetHash: readNullableHash(value, "probeSetHash", label, issues),
  };

  const failures = validateRuntimeFailures(value, label, issues);
  const statusIsPass = status === "pass";

  if (statusIsPass) {
    if (
      isNonNegativeInteger(total) &&
      (total <= 0 ||
        passed !== total ||
        failed !== 0 ||
        failures.length !== 0 ||
        !isNonNegativeInteger(sharedProbes) ||
        sharedProbes <= 0)
    ) {
      issues.push({
        id: label,
        reason: `${label} pass status is inconsistent with counts/failures`,
      });
    }

    for (const key of [
      "digest",
      "environmentHash",
      "configHash",
      "probeSetHash",
    ] as const) {
      if (hashValues[key] === null) {
        issues.push({
          id: label,
          reason: `${label}.${key} is required when status is pass`,
        });
      }
    }
  }

  // SAFETY: every field is validated above; the summary shape is preserved
  // for downstream consistency checks.
  return {
    status: status === "pass" ? "pass" : "fail",
    passed: isNonNegativeInteger(passed) ? passed : 0,
    failed: isNonNegativeInteger(failed) ? failed : 0,
    total: isNonNegativeInteger(total) ? total : 0,
    digest: hashValues.digest,
    environmentHash: hashValues.environmentHash,
    configHash: hashValues.configHash,
    probeSetHash: hashValues.probeSetHash,
    failures,
    sharedDigest: isSha256Hex(sharedDigest) ? sharedDigest : "",
    sharedProbes: isNonNegativeInteger(sharedProbes) ? sharedProbes : 0,
  };
}

function readNullableHash(
  value: object,
  key: string,
  label: string,
  issues: ReportIssue[]
) {
  const hash: unknown = Reflect.get(value, key);

  if (hash === null) {
    return null;
  }

  if (!isSha256Hex(hash)) {
    issues.push({
      id: label,
      reason: `${label}.${key} must be a sha256 hex digest or null`,
    });
    return null;
  }

  return hash;
}

function validateRuntimeFailures(
  value: object,
  label: string,
  issues: ReportIssue[]
) {
  const raw: unknown = Reflect.get(value, "failures");
  const failures: RuntimeFailure[] = [];

  if (!Array.isArray(raw)) {
    issues.push({
      id: label,
      reason: `${label}.failures must be an array`,
    });
    return failures;
  }

  for (const [index, entry] of raw.entries()) {
    const failure = validateFailureRecord(
      entry,
      `${label}.failures[${index}]`,
      issues,
      false
    );

    if (failure) {
      failures.push({ id: failure.id, reason: failure.reason });
    }
  }

  return failures;
}

function validateFailures(document: object, issues: ReportIssue[]) {
  const raw: unknown = Reflect.get(document, "failures");

  if (!Array.isArray(raw)) {
    issues.push({ id: "failures", reason: "failures must be an array" });
    return [] as ReportFailure[];
  }

  const failures: ReportFailure[] = [];

  for (const [index, entry] of raw.entries()) {
    const failure = validateFailureRecord(
      entry,
      `failures[${index}]`,
      issues,
      true
    );

    if (failure) {
      failures.push(failure);
    }
  }

  return failures;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted failure records are validated here
function validateFailureRecord(
  entry: unknown,
  label: string,
  issues: ReportIssue[],
  allowRuntime: boolean
): ReportFailure | null {
  if (!isRecordValue(entry)) {
    issues.push({ id: label, reason: `${label} must be an object` });
    return null;
  }

  for (const key of Object.keys(entry)) {
    if (!FAILURE_KEYS.has(key) || (!allowRuntime && key === "runtime")) {
      issues.push({
        id: label,
        reason: `${label} has unknown field: ${key}`,
      });
    }
  }

  const runtime: unknown = Reflect.get(entry, "runtime");

  if (allowRuntime && runtime !== undefined) {
    if (runtime !== "quickjs" && runtime !== "vm") {
      issues.push({
        id: label,
        reason: `${label}.runtime must be quickjs or vm`,
      });
    }
  }

  const id: unknown = Reflect.get(entry, "id");
  const reason: unknown = Reflect.get(entry, "reason");

  if (typeof id !== "string" || id.length === 0) {
    issues.push({
      id: label,
      reason: `${label}.id must be a non-empty string`,
    });
    return null;
  }

  if (reason !== null && typeof reason !== "string") {
    issues.push({
      id: label,
      reason: `${label}.reason must be a string or null`,
    });
    return null;
  }

  return {
    ...(allowRuntime && (runtime === "quickjs" || runtime === "vm")
      ? { runtime }
      : {}),
    id,
    reason,
  };
}

function validateRepetition(document: object, issues: ReportIssue[]) {
  const raw: unknown = Reflect.get(document, "repetition");

  if (raw === undefined || raw === null) {
    return null;
  }

  return validateRuntimeReport(raw, "repetition", issues);
}

function validateIntegrity(document: object, issues: ReportIssue[]) {
  const raw: unknown = Reflect.get(document, "integrity");

  if (raw === undefined) {
    return null;
  }

  if (!isRecordValue(raw)) {
    issues.push({ id: "integrity", reason: "integrity must be an object" });
    return null;
  }

  for (const key of Object.keys(raw)) {
    if (!INTEGRITY_KEYS.has(key)) {
      issues.push({
        id: "integrity",
        reason: `integrity has unknown field: ${key}`,
      });
    }
  }

  if (Reflect.get(raw, "signed") !== false) {
    issues.push({
      id: "integrity",
      reason: "integrity.signed must be false for an unsigned report",
    });
  }

  if (Reflect.get(raw, "consistencyOnly") !== true) {
    issues.push({
      id: "integrity",
      reason: "integrity.consistencyOnly must be true",
    });
  }

  const notice: unknown = Reflect.get(raw, "notice");

  if (typeof notice !== "string" || notice.length === 0) {
    issues.push({
      id: "integrity",
      reason: "integrity.notice must describe the unsigned limitation",
    });
  }

  return raw;
}

function validateReportDigest(document: object, issues: ReportIssue[]) {
  const digest: unknown = Reflect.get(document, "digest");

  if (!isSha256Hex(digest)) {
    issues.push({
      id: "digest",
      reason: "digest must be a sha256 hex digest",
    });
    return null;
  }

  return digest;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- strips one known field from a validated report object
function withoutDigest(document: object) {
  const entries: [string, unknown][] = [];

  for (const key of Object.keys(document)) {
    if (key === "digest") {
      continue;
    }

    entries.push([key, Reflect.get(document, key)]);
  }

  return Object.fromEntries(entries);
}

interface CrossConsistencyInput {
  document: object;
  status: unknown;
  determinism: string | null;
  differential: string | null;
  environment: string | null;
  runtimes: Partial<Record<Runtime, RuntimeReport>>;
  failures: readonly ReportFailure[];
  repetition: RuntimeReport | null;
  integrity: object | null;
  options: VerifyEngineReportOptions;
  issues: ReportIssue[];
}

function validateCrossConsistency({
  document,
  status,
  determinism,
  differential,
  environment,
  runtimes,
  failures,
  repetition,
  options,
  issues,
}: CrossConsistencyInput) {
  const quickjs = runtimes.quickjs;
  const vm = runtimes.vm;

  if (status === "pass") {
    if (failures.length > 0) {
      issues.push({
        id: "status",
        reason: "status pass requires an empty failures array",
      });
    }

    if (
      determinism !== "pass" ||
      differential !== "pass" ||
      environment !== "pass"
    ) {
      issues.push({
        id: "status",
        reason:
          "status pass requires determinism, differential and environment to pass",
      });
    }

    if (!quickjs || !vm) {
      issues.push({
        id: "status",
        reason: "status pass requires both quickjs and vm runtime reports",
      });
    }
  }

  if (determinism === "pass") {
    if (!quickjs || quickjs.status !== "pass") {
      issues.push({
        id: "determinism",
        reason: "determinism pass requires a passing quickjs runtime",
      });
    }

    if (repetition === null) {
      issues.push({
        id: "determinism",
        reason: "determinism pass requires a recorded repetition report",
      });
    } else if (
      repetition.status !== "pass" ||
      quickjs === undefined ||
      repetition.digest !== quickjs.digest ||
      repetition.configHash !== quickjs.configHash ||
      repetition.environmentHash !== quickjs.environmentHash ||
      repetition.probeSetHash !== quickjs.probeSetHash ||
      repetition.sharedDigest !== quickjs.sharedDigest ||
      repetition.sharedProbes !== quickjs.sharedProbes ||
      repetition.total !== quickjs.total
    ) {
      issues.push({
        id: "determinism",
        reason:
          "determinism pass requires the repetition report to match quickjs",
      });
    }
  }

  if (differential === "pass") {
    if (
      !quickjs ||
      !vm ||
      quickjs.status !== "pass" ||
      vm.status !== "pass" ||
      quickjs.sharedProbes <= 0 ||
      quickjs.sharedProbes !== vm.sharedProbes ||
      quickjs.sharedDigest !== vm.sharedDigest
    ) {
      issues.push({
        id: "differential",
        reason:
          "differential pass requires matching shared probe sets on both runtimes",
      });
    }
  }

  if (environment === "pass") {
    if (
      !quickjs ||
      !vm ||
      quickjs.status !== "pass" ||
      vm.status !== "pass" ||
      !runtimeHashesEqual(quickjs, vm) ||
      (repetition !== null && !runtimeHashesEqual(quickjs, repetition))
    ) {
      issues.push({
        id: "environment",
        reason:
          "environment pass requires matching config/environment/probe-set hashes",
      });
    }
  }

  if (status === "pass") {
    for (const key of [
      "probeSetHash",
      "environmentHash",
      "configHash",
    ] as const) {
      const top: unknown = Reflect.get(document, key);

      if (!isSha256Hex(top)) {
        issues.push({
          id: key,
          reason: `${key} must be a sha256 hex digest when status is pass`,
        });
        continue;
      }

      if (quickjs && top !== quickjs[key] && quickjs[key] !== null) {
        issues.push({
          id: key,
          reason: `${key} must match the quickjs runtime report`,
        });
      }

      if (vm && top !== vm[key] && vm[key] !== null) {
        issues.push({
          id: key,
          reason: `${key} must match the vm runtime report`,
        });
      }
    }
  }

  const expectedProbeSetHash = options.expectedProbeSetHash ?? PROBE_SET_HASH;

  for (const [label, report] of [
    ["quickjs", quickjs],
    ["vm", vm],
    ["repetition", repetition],
  ] as const) {
    if (report?.probeSetHash && report.probeSetHash !== expectedProbeSetHash) {
      issues.push({
        id: label,
        reason: `${label}.probeSetHash does not match the probe set`,
      });
    }
  }

  if (quickjs && vm && quickjs.status === "pass" && vm.status === "pass") {
    if (!runtimeHashesEqual(quickjs, vm)) {
      issues.push({
        id: "environment",
        reason: "quickjs and vm config/environment hashes must match",
      });
    }
  }

  const computedStatus = computeDocumentStatus({
    status,
    quickjs,
    vm,
    failures,
    determinism,
    differential,
    environment,
    options,
    document,
  });

  if ((status === "pass" || status === "fail") && computedStatus !== status) {
    issues.push({
      id: "status",
      reason: `status ${String(status)} is inconsistent with report content`,
    });
  }
}

function runtimeHashesEqual(left: RuntimeReport, right: RuntimeReport) {
  return (
    left.environmentHash !== null &&
    left.configHash !== null &&
    left.probeSetHash !== null &&
    left.environmentHash === right.environmentHash &&
    left.configHash === right.configHash &&
    left.probeSetHash === right.probeSetHash
  );
}

function computeDocumentStatus(input: {
  status: unknown;
  quickjs: RuntimeReport | undefined;
  vm: RuntimeReport | undefined;
  failures: readonly ReportFailure[];
  determinism: string | null;
  differential: string | null;
  environment: string | null;
  options: VerifyEngineReportOptions;
  document: object;
}) {
  const { quickjs, vm, failures } = input;
  const topProbeSetHash: unknown = Reflect.get(input.document, "probeSetHash");
  const expectedProbeSetHash =
    input.options.expectedProbeSetHash ?? PROBE_SET_HASH;
  const probeSetMatches =
    topProbeSetHash === null ||
    topProbeSetHash === undefined ||
    topProbeSetHash === expectedProbeSetHash;

  return quickjs !== undefined &&
    vm !== undefined &&
    failures.length === 0 &&
    input.determinism === "pass" &&
    input.differential === "pass" &&
    input.environment === "pass" &&
    runtimeReportConsistent(quickjs, "pass") &&
    runtimeReportConsistent(vm, "pass") &&
    runtimeHashesEqual(quickjs, vm) &&
    probeSetMatches
    ? "pass"
    : "fail";
}

/** 证据生成依赖注入点，供离线测试模拟沙箱 / repeat 创建失败。 */
export interface EngineReportDependencies {
  createSandbox?: typeof createSandbox;
  runProbes?: typeof runProbes;
  timeoutMs?: number;
}

interface CollectedRuntime {
  report: RuntimeReport | null;
  normalized: NormalizedProbeResult[];
  shared: NormalizedProbeResult[];
  failures: ReportFailure[];
}

/**
 * 生成完整引擎证据（含结构化失败）。沙箱创建、repeat 运行时创建与
 * 异常退出都不会静默丢弃，而是写入 failures。
 */
export async function generateEngineEvidence(
  deps: EngineReportDependencies = {}
) {
  const create = deps.createSandbox ?? createSandbox;
  const probe = deps.runProbes ?? runProbes;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stepFailures: ReportFailure[] = [];

  const quickjs = await collectRuntime(
    "quickjs",
    "runtime",
    create,
    probe,
    timeoutMs,
    stepFailures
  );
  const vm = await collectRuntime(
    "vm",
    "runtime",
    create,
    probe,
    timeoutMs,
    stepFailures
  );
  const repetition = await collectRuntime(
    "quickjs",
    "repeat",
    create,
    probe,
    timeoutMs,
    stepFailures
  );

  const runtimes: Partial<Record<Runtime, RuntimeReport>> = {};

  if (quickjs.report) {
    runtimes.quickjs = quickjs.report;
  }

  if (vm.report) {
    runtimes.vm = vm.report;
  }

  const repeatReport = repetition.report;

  const determinism =
    quickjs.report &&
    repeatReport &&
    quickjs.report.status === "pass" &&
    repeatReport.status === "pass" &&
    quickjs.report.total > 0 &&
    quickjs.normalized.length === repetition.normalized.length &&
    hashJson(quickjs.normalized) === hashJson(repetition.normalized) &&
    quickjs.report.digest !== null &&
    quickjs.report.digest === repeatReport.digest &&
    quickjs.report.configHash === repeatReport.configHash &&
    quickjs.report.environmentHash === repeatReport.environmentHash &&
    quickjs.report.probeSetHash === repeatReport.probeSetHash
      ? "pass"
      : "fail";

  const differential =
    quickjs.report &&
    vm.report &&
    quickjs.report.status === "pass" &&
    vm.report.status === "pass" &&
    sharedResultSetsMatch(quickjs.shared, vm.shared)
      ? "pass"
      : "fail";

  const environment =
    quickjs.report &&
    vm.report &&
    hashesAreStrict(quickjs.report) &&
    hashesAreStrict(vm.report) &&
    runtimeHashesEqual(quickjs.report, vm.report) &&
    (repeatReport === null ||
      (hashesAreStrict(repeatReport) &&
        runtimeHashesEqual(quickjs.report, repeatReport)))
      ? "pass"
      : "fail";

  const failures: ReportFailure[] = [...stepFailures];

  for (const runtime of RUNTIMES) {
    const report = runtimes[runtime];

    if (!report) {
      continue;
    }

    for (const failure of report.failures) {
      failures.push({ runtime, ...failure });
    }
  }

  if (repeatReport) {
    for (const failure of repeatReport.failures) {
      failures.push({
        runtime: "quickjs",
        id: `repeat:${failure.id}`,
        reason: failure.reason,
      });
    }
  }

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
    repetition: repeatReport,
    integrity: INTEGRITY_METADATA,
  };

  const evidence = { ...body, digest: hashJson(body) };
  const verification = verifyEngineReport(evidence);

  if (!verification.ok) {
    const fallback = failureEvidence([
      ...failures,
      {
        id: "report-verification",
        reason: verification.issues
          .map((issue) => `${issue.id}: ${issue.reason}`)
          .join("; "),
      },
    ]);

    return { evidence: fallback, status: "fail" as const };
  }

  return { evidence, status };
}

async function collectRuntime(
  runtime: Runtime,
  label: "runtime" | "repeat",
  create: typeof createSandbox,
  probe: typeof runProbes,
  timeoutMs: number,
  failures: ReportFailure[]
): Promise<CollectedRuntime> {
  const creationId =
    label === "repeat" ? "repeat-runtime-creation" : "sandbox-creation";
  const runId = label === "repeat" ? "repeat-probe-run" : "probe-run";
  const disposeId =
    label === "repeat" ? "repeat-sandbox-dispose" : "sandbox-dispose";
  const ownFailures: ReportFailure[] = [];
  let sandbox: Awaited<ReturnType<typeof createSandbox>>;

  try {
    sandbox = await create({ runtime, limits: { timeoutMs } });
  } catch (error) {
    const failure: ReportFailure = {
      runtime,
      id: creationId,
      reason: errorMessage(error),
    };

    failures.push(failure);
    return { report: null, normalized: [], shared: [], failures: [failure] };
  }

  try {
    const raw = probe(sandbox);
    const expected = expectedHashes(sandbox, runtime);
    const analysis = analyzeRuntimeReport(raw, expected);

    return {
      report: analysis.summary,
      normalized: analysis.normalized,
      shared: analysis.shared,
      failures: ownFailures,
    };
  } catch (error) {
    const failure: ReportFailure = {
      runtime,
      id: runId,
      reason: errorMessage(error),
    };

    failures.push(failure);
    return { report: null, normalized: [], shared: [], failures: [failure] };
  } finally {
    try {
      await sandbox.dispose();
    } catch (error) {
      const failure: ReportFailure = {
        runtime,
        id: disposeId,
        reason: errorMessage(error),
      };

      failures.push(failure);
    }
  }
}

function expectedHashes(
  sandbox: Awaited<ReturnType<typeof createSandbox>>,
  runtime: Runtime
): ExpectedRuntimeHashes {
  const expected: ExpectedRuntimeHashes = {
    runtime,
    probeSetHash: PROBE_SET_HASH,
  };
  const sandboxWithSource = sandbox as typeof sandbox & {
    environmentSource?: () => string;
    config?: unknown;
    limits?: Record<string, unknown>;
  };

  if (isSha256Hex(sandbox.environmentHash)) {
    expected.environmentHash = sandbox.environmentHash;
  }

  if (typeof sandboxWithSource.environmentSource === "function") {
    try {
      const source = sandboxWithSource.environmentSource();

      if (typeof source === "string") {
        expected.environmentHash = sha256(source);
      }
    } catch {
      // Fall back to the sandbox-advertised hash when source is unavailable.
    }
  }

  if (isSha256Hex(sandbox.configHash)) {
    expected.configHash = sandbox.configHash;
  }

  if (
    sandboxWithSource.config !== undefined &&
    sandboxWithSource.limits !== undefined
  ) {
    try {
      expected.configHash = hashJson({
        config: sandboxWithSource.config,
        limits: { ...sandboxWithSource.limits },
      });
    } catch {
      // Fall back to the sandbox-advertised hash when config is uncloneable.
    }
  }

  return expected;
}

function hashesAreStrict(report: RuntimeReport) {
  return (
    isSha256Hex(report.digest) &&
    isSha256Hex(report.environmentHash) &&
    isSha256Hex(report.configHash) &&
    isSha256Hex(report.probeSetHash) &&
    isSha256Hex(report.sharedDigest)
  );
}

function failureEvidence(failures: readonly ReportFailure[]) {
  const body = {
    schemaVersion: 1,
    status: "fail" as const,
    probeSetHash: null,
    environmentHash: null,
    configHash: null,
    determinism: "fail" as const,
    differential: "fail" as const,
    environment: "fail" as const,
    runtimes: {},
    failures: [...failures],
    repetition: null,
    integrity: INTEGRITY_METADATA,
  };

  return { ...body, digest: hashJson(body) };
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted report values are checked for object shape
function isRecordValue(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 生成并写出 / 打印引擎验证证据。 */
async function main() {
  const parsed = parseReportArgs(process.argv.slice(2));

  if (!parsed.ok) {
    process.stderr.write(`cj-engine-report: ${parsed.error}\n`);
    process.exitCode = 2;

    return;
  }

  let result: Awaited<ReturnType<typeof generateEngineEvidence>>;

  try {
    result = await generateEngineEvidence();
  } catch (error) {
    result = {
      evidence: failureEvidence([
        { id: "unexpected-error", reason: errorMessage(error) },
      ]),
      status: "fail",
    };
  }

  const text = `${JSON.stringify(result.evidence, null, 2)}\n`;

  if (parsed.outputPath) {
    atomicWriteFileSync(parsed.outputPath, text);
  } else {
    process.stdout.write(text);
  }

  process.exitCode = result.status === "pass" ? 0 : 1;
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
