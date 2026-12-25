/* oxlint-disable landmines/no-explicit-return-types -- coverage evidence gate pins explicit validation contracts */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";

import type { LaneFinding } from "../lanes.js";

/**
 * Coverage evidence gate (P1-D).
 *
 * `vitest.config.ts` mirrors the same per-package policy for `vitest --coverage`
 * (`@vitest/coverage-v8`). The dependency is intentionally not required at run
 * time: when coverage evidence is absent or malformed this gate fails closed so
 * a missing report cannot be mistaken for full coverage. Thresholds are set per
 * critical package and per branch instead of one global total, so a highly
 * covered package cannot hide a semantic gap in another package.
 */

export const COVERAGE_PROVIDERS = ["v8", "istanbul"] as const;
export const COVERAGE_PROVIDER = "v8";
export const COVERAGE_REPORT_DIRECTORY = "coverage";
export const COVERAGE_SUMMARY_FILE = "coverage-summary.json";
export const COVERAGE_FINAL_FILE = "coverage-final.json";
export const COVERAGE_EVIDENCE_SCHEMA_VERSION = 1;

/** 单个指标阈值：计数为 0-100 的百分比，允许 0 但要求显式配置。 */
export interface CoverageThresholds {
  readonly lines: number;
  readonly branches: number;
  readonly functions: number;
  readonly statements: number;
}

/** 关键包覆盖率策略；`prefix` 同时用于 glob 阈值与证据路径匹配。 */
export interface CriticalCoveragePackage {
  readonly package: string;
  readonly prefix: string;
  readonly thresholds: CoverageThresholds;
  readonly rationale: string;
}

/**
 * 关键包 / 关键分支阈值。
 *
 * 理由：这几个包承载发布入口、执行引擎与变换语义；分支阈值比行阈值低 10
 * 个百分点，因为拒绝分支需要专门的负向样例。按包独立设阈值，避免用总覆盖率
 * 掩盖某个包的语义缺口。阈值随基线更新只能提高或有证据地显式校准。
 */
export const CRITICAL_COVERAGE_THRESHOLDS: readonly CriticalCoveragePackage[] =
  [
    {
      package: "core",
      prefix: "packages/core/src/",
      thresholds: { lines: 85, branches: 75, functions: 85, statements: 85 },
      rationale:
        "shared AST/scope/fixpoint primitives back every transform and pass",
    },
    {
      package: "engine",
      prefix: "packages/engine/src/",
      thresholds: { lines: 85, branches: 75, functions: 85, statements: 85 },
      rationale:
        "closed runtime and equivalence evidence are the semantic trust anchor",
    },
    {
      package: "analysis",
      prefix: "packages/analysis/src/",
      thresholds: { lines: 80, branches: 70, functions: 80, statements: 80 },
      rationale:
        "read-only CFG/dataflow/CPG/IR analyses gate restore decisions",
    },
    {
      package: "restore",
      prefix: "packages/restore/src/",
      thresholds: { lines: 80, branches: 70, functions: 80, statements: 80 },
      rationale:
        "guarded transforms and fail-closed restoration are production paths",
    },
    {
      package: "cj",
      prefix: "packages/cj/src/",
      thresholds: { lines: 75, branches: 65, functions: 80, statements: 75 },
      rationale: "public library barrel and CLI entry/argument surface",
    },
  ];

/** `vitest.config.ts` 的 coverage.include，保证只统计关键包源码。 */
export const COVERAGE_INCLUDE_PATTERNS = CRITICAL_COVERAGE_THRESHOLDS.map(
  (entry) => `${entry.prefix}**/*.ts`
);

/** 生成与 `vitest.config.ts` 对齐的 glob 阈值表（便于测试比对配置文本）。 */
export function coverageThresholdGlobs() {
  const globs: Record<string, CoverageThresholds> = {};

  for (const entry of CRITICAL_COVERAGE_THRESHOLDS) {
    globs[`${entry.prefix}**/*.ts`] = entry.thresholds;
  }

  return globs;
}

/** 计数归一化后的单个指标对。 */
export interface MetricCounts {
  readonly covered: number;
  readonly total: number;
}

/** 计数归一化后的单个文件覆盖率。 */
export interface CoverageCounts {
  readonly lines: MetricCounts;
  readonly branches: MetricCounts;
  readonly functions: MetricCounts;
  readonly statements: MetricCounts;
}

/** 解析覆盖率证据。 */
export interface ParsedCoverageReport {
  readonly kind: "summary" | "final";
  readonly provider: string;
  readonly files: Readonly<Record<string, CoverageCounts>>;
}

/** 支持最终覆盖率格式的源码文件扩展名过滤，与 `vitest.config.ts` 排除项一致。 */
function isCoverageSourceFile(name: string) {
  return (
    name.endsWith(".ts") &&
    !name.endsWith(".test.ts") &&
    !name.endsWith(".d.ts")
  );
}

function collectSourceFiles(
  repoRoot: string,
  directory: string,
  out: string[]
) {
  let entries: fs.Dirent[];

  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }

    const absolute = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      collectSourceFiles(repoRoot, absolute, out);
      continue;
    }

    if (!entry.isFile() || !isCoverageSourceFile(entry.name)) {
      continue;
    }

    out.push(path.relative(repoRoot, absolute).split(path.sep).join("/"));
  }
}

/**
 * 扫描仓库中关键包的实际源码文件清单，供覆盖率证据做完整性比对。
 */
export function discoverPackageSourceInventory(
  repoRoot: string,
  packages: readonly CriticalCoveragePackage[] = CRITICAL_COVERAGE_THRESHOLDS
) {
  const inventory: Record<string, string[]> = {};

  for (const entry of packages) {
    const files: string[] = [];
    const directory = path.join(
      repoRoot,
      ...entry.prefix.split("/").filter(Boolean)
    );

    collectSourceFiles(repoRoot, directory, files);
    inventory[entry.package] = files.sort();
  }

  return inventory satisfies CoverageSourceInventory;
}

/** 覆盖率证据输入所需的源码清单（包名 -> 仓库相对源码文件路径）。 */
export type CoverageSourceInventory = Readonly<
  Record<string, readonly string[]>
>;

/** 覆盖率证据输入。 */
export interface CoverageEvidenceInput {
  readonly provider: string;
  readonly report: JsonSerializable | null | undefined;
  readonly origin?: string;
  /**
   * 每个关键包的完整源码文件清单。缺省时评估失败关闭；`checkCoverageEvidence`
   * 默认从实际包源码目录扫描生成。
   */
  readonly sourceInventory?: CoverageSourceInventory | null;
}

/** 加载覆盖率证据的结果。 */
export interface CoverageEvidenceResult {
  readonly ok: boolean;
  readonly findings: readonly LaneFinding[];
  readonly provider: string | null;
  readonly evidencePath: string | null;
  readonly kind: "summary" | "final" | null;
}

const trustedCoverageEvidence = new WeakSet<object>();

function trustCoverageEvidence(result: CoverageEvidenceResult) {
  const trusted = Object.freeze({
    ...result,
    findings: Object.freeze(
      result.findings.map((finding) => Object.freeze({ ...finding }))
    ),
  });

  trustedCoverageEvidence.add(trusted);
  return trusted;
}

/** Only results produced by checkCoverageEvidence may satisfy a report gate. */
export function isTrustedCoverageEvidence(
  value: CoverageEvidenceResult | null | undefined
) {
  return (
    value !== null && value !== undefined && trustedCoverageEvidence.has(value)
  );
}

const METRIC_KEYS = ["lines", "branches", "functions", "statements"] as const;

type MetricKey = (typeof METRIC_KEYS)[number];

function isRecord(value: JsonSerializable | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(
  value: JsonSerializable | undefined
): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readHitCount(
  name: string,
  id: string,
  value: JsonSerializable | undefined,
  kind: string
) {
  if (!isNonNegativeInteger(value)) {
    throw new Error(
      `coverage entry ${name} has invalid ${kind} count for ${id}`
    );
  }

  return value;
}

function readMetricPair(
  value: JsonSerializable | undefined
): MetricCounts | null {
  if (!isRecord(value)) {
    return null;
  }

  const covered = value.covered;
  const total = value.total;

  if (
    !isNonNegativeInteger(covered) ||
    !isNonNegativeInteger(total) ||
    covered > total
  ) {
    return null;
  }

  // Reject a contradictory percent when present; recomputed pct is authoritative.
  const pct = value.pct;

  if (pct !== undefined) {
    if (typeof pct !== "number" || !Number.isFinite(pct)) {
      return null;
    }

    const expectedPct = total === 0 ? 100 : (covered / total) * 100;

    if (Math.abs(pct - expectedPct) > 0.05) {
      return null;
    }
  }

  return { covered, total };
}

const FORBIDDEN_COVERAGE_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function rejectForbiddenCoverageKey(name: string) {
  if (FORBIDDEN_COVERAGE_KEYS.has(name)) {
    throw new Error(`coverage entry uses forbidden key: ${name}`);
  }
}

function readSummaryFiles(raw: JsonObject) {
  const files: Record<string, CoverageCounts> = {};

  for (const [name, value] of Object.entries(raw)) {
    if (name === "total") {
      continue;
    }

    const normalizedName = normalizeCoveragePath(name);

    rejectForbiddenCoverageKey(name);
    rejectForbiddenCoverageKey(normalizedName);

    if (!isRecord(value)) {
      throw new Error(`coverage entry ${name} must be an object`);
    }

    const lines = readMetricPair(value.lines);
    const branches = readMetricPair(value.branches);
    const functions = readMetricPair(value.functions);
    const statements = readMetricPair(value.statements);

    if (!lines || !branches || !functions || !statements) {
      throw new Error(`coverage entry ${name} has invalid metric counts`);
    }

    if (Object.hasOwn(files, normalizedName)) {
      throw new Error(`duplicate coverage entry: ${normalizedName}`);
    }

    files[normalizedName] = {
      lines,
      branches,
      functions,
      statements,
    };
  }

  return files;
}

function readFinalFile(name: string, value: JsonObject): CoverageCounts {
  const statements = value.s;
  const branches = value.b;
  const functions = value.f;
  const statementMap = value.statementMap;

  if (
    !isRecord(statements) ||
    !isRecord(branches) ||
    !isRecord(functions) ||
    !isRecord(statementMap)
  ) {
    throw new Error(`coverage entry ${name} is missing istanbul maps`);
  }

  const statementHits = new Map<string, number>();

  for (const [id, hit] of Object.entries(statements)) {
    statementHits.set(id, readHitCount(name, id, hit, "statement"));
  }

  const statementTotal = statementHits.size;
  const statementCovered = [...statementHits.values()].filter(
    (hit) => hit > 0
  ).length;

  const branchEntries = Object.entries(branches);
  let branchTotal = 0;
  let branchCovered = 0;

  for (const [id, entry] of branchEntries) {
    if (!Array.isArray(entry)) {
      throw new Error(`coverage entry ${name} has invalid branch counts`);
    }

    branchTotal += entry.length;

    for (const [index, hit] of entry.entries()) {
      const count = readHitCount(name, `${id}[${index}]`, hit, "branch");

      if (count > 0) {
        branchCovered++;
      }
    }
  }

  const functionEntries = Object.entries(functions);
  const functionTotal = functionEntries.length;
  let functionCovered = 0;

  for (const [id, hit] of functionEntries) {
    if (readHitCount(name, id, hit, "function") > 0) {
      functionCovered++;
    }
  }

  const allLineIntervals: [number, number][] = [];
  const coveredLineIntervals: [number, number][] = [];

  for (const id of statementHits.keys()) {
    if (!Object.hasOwn(statementMap, id)) {
      throw new Error(
        `coverage entry ${name} is missing statementMap location for statement ${id}`
      );
    }
  }

  for (const [id, location] of Object.entries(statementMap)) {
    if (!statementHits.has(id)) {
      throw new Error(
        `coverage entry ${name} statementMap references unknown statement ${id}`
      );
    }

    const start = isRecord(location) ? location.start : undefined;

    if (!isRecord(start)) {
      throw new Error(
        `coverage entry ${name} has invalid statement location for ${id}`
      );
    }

    const end = isRecord(location) ? location.end : undefined;
    const endLocation = isRecord(end) ? end : start;
    const startLine = start.line;
    const endLine = endLocation.line;

    if (
      !isNonNegativeInteger(startLine) ||
      !isNonNegativeInteger(endLine) ||
      endLine < startLine
    ) {
      throw new Error(
        `coverage entry ${name} has invalid statement line range for ${id}`
      );
    }

    const interval: [number, number] = [startLine, endLine];
    allLineIntervals.push(interval);

    if ((statementHits.get(id) ?? 0) > 0) {
      coveredLineIntervals.push(interval);
    }
  }

  const lineTotal = unionLineCount(allLineIntervals);
  const lineCovered = unionLineCount(coveredLineIntervals);

  return {
    lines: { covered: lineCovered, total: lineTotal },
    branches: { covered: branchCovered, total: branchTotal },
    functions: { covered: functionCovered, total: functionTotal },
    statements: { covered: statementCovered, total: statementTotal },
  };
}

function unionLineCount(intervals: readonly [number, number][]) {
  if (intervals.length === 0) {
    return 0;
  }

  const sorted = [...intervals].sort(
    (left, right) => left[0] - right[0] || left[1] - right[1]
  );
  const first = sorted[0];

  if (!first) {
    return 0;
  }

  let total = 0;
  let [start, end] = first;

  for (const [nextStart, nextEnd] of sorted.slice(1)) {
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd);
      continue;
    }

    total += end - start + 1;
    start = nextStart;
    end = nextEnd;
  }

  return total + (end - start + 1);
}

function readFinalFiles(raw: JsonObject) {
  const files: Record<string, CoverageCounts> = {};

  for (const [name, value] of Object.entries(raw)) {
    const normalizedName = normalizeCoveragePath(name);

    rejectForbiddenCoverageKey(name);
    rejectForbiddenCoverageKey(normalizedName);

    if (!isRecord(value)) {
      throw new Error(`coverage entry ${name} must be an object`);
    }

    if (Object.hasOwn(files, normalizedName)) {
      throw new Error(`duplicate coverage entry: ${normalizedName}`);
    }

    files[normalizedName] = readFinalFile(name, value);
  }

  return files;
}

function normalizeCoveragePath(value: string) {
  let normalized = value.replaceAll("\\", "/");

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  return normalized;
}

function validateSummaryTotal(
  raw: JsonObject,
  files: Readonly<Record<string, CoverageCounts>>
) {
  if (!Object.hasOwn(raw, "total")) {
    throw new Error("coverage summary is missing its total entry");
  }

  const total = raw.total;

  if (!isRecord(total)) {
    throw new Error("coverage total entry must be an object");
  }

  for (const metric of METRIC_KEYS) {
    const declared = readMetricPair(total[metric]);

    if (!declared) {
      throw new Error(`coverage total entry has invalid ${metric} counts`);
    }

    let covered = 0;
    let sum = 0;

    for (const counts of Object.values(files)) {
      covered += counts[metric].covered;
      sum += counts[metric].total;
    }

    if (declared.covered !== covered || declared.total !== sum) {
      throw new Error(
        `coverage total ${metric} counts do not match file entries`
      );
    }
  }
}

function isSummaryReport(raw: JsonObject) {
  return (
    Object.hasOwn(raw, "total") ||
    Object.values(raw).some(
      (entry) =>
        isRecord(entry) &&
        Object.hasOwn(entry, "lines") &&
        Object.hasOwn(entry, "branches")
    )
  );
}

/** 解析 Istanbul/V8 的 `coverage-summary.json` 或 `coverage-final.json`。 */
export function parseCoverageReport(
  raw: JsonSerializable | null | undefined,
  provider = COVERAGE_PROVIDER
): ParsedCoverageReport {
  if (raw === null || raw === undefined || !isRecord(raw)) {
    throw new Error("coverage report must be a JSON object");
  }

  const kind = isSummaryReport(raw) ? "summary" : "final";
  const files =
    kind === "summary" ? readSummaryFiles(raw) : readFinalFiles(raw);

  if (kind === "summary") {
    validateSummaryTotal(raw, files);
  }

  return { kind, provider, files };
}

function matchPackageRelativePath(name: string, prefix: string) {
  const normalized = `/${normalizeCoveragePath(name)}`;
  const marker = `/${prefix}`;
  const index = normalized.lastIndexOf(marker);

  if (index < 0) {
    return null;
  }

  return normalized.slice(index + 1);
}

function validatePackageInventory(
  entry: CriticalCoveragePackage,
  inventory: CoverageSourceInventory | null | undefined,
  origin: string
) {
  const findings: LaneFinding[] = [];

  if (!inventory) {
    findings.push({
      severity: "error",
      code: "coverage-inventory-missing",
      file: entry.prefix,
      message: `coverage source inventory is required for package ${entry.package} (${origin})`,
    });
    return { files: null, findings };
  }

  const raw = inventory[entry.package];

  if (raw === undefined) {
    findings.push({
      severity: "error",
      code: "coverage-inventory-missing",
      file: entry.prefix,
      message: `coverage source inventory is missing package ${entry.package}`,
    });
    return { files: null, findings };
  }

  if (!Array.isArray(raw)) {
    findings.push({
      severity: "error",
      code: "coverage-inventory-invalid",
      file: entry.prefix,
      message: `coverage source inventory for package ${entry.package} must be a list of source files`,
    });
    return { files: null, findings };
  }

  const files = new Set<string>();
  let usable = true;

  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      findings.push({
        severity: "error",
        code: "coverage-inventory-invalid",
        file: entry.prefix,
        message: `coverage source inventory for package ${entry.package} contains a non-path entry`,
      });
      usable = false;
      continue;
    }

    const normalized = normalizeCoveragePath(item.trim());

    if (
      normalized.startsWith("/") ||
      normalized.split("/").includes("..") ||
      !normalized.startsWith(entry.prefix) ||
      !isCoverageSourceFile(normalized)
    ) {
      findings.push({
        severity: "error",
        code: "coverage-inventory-invalid",
        file: entry.prefix,
        message: `coverage source inventory entry is outside ${entry.prefix} or not a source file: ${normalized}`,
        evidence: { package: entry.package, path: normalized },
      });
      usable = false;
      continue;
    }

    if (files.has(normalized)) {
      findings.push({
        severity: "error",
        code: "coverage-inventory-duplicate",
        file: normalized,
        message: `coverage source inventory contains a duplicate entry: ${normalized}`,
        evidence: { package: entry.package },
      });
      usable = false;
      continue;
    }

    files.add(normalized);
  }

  if (usable && files.size === 0) {
    findings.push({
      severity: "error",
      code: "coverage-inventory-empty",
      file: entry.prefix,
      message: `coverage source inventory for package ${entry.package} is empty`,
    });
    return { files: null, findings };
  }

  return { files: usable ? files : null, findings };
}

function addThresholdFindings(
  entry: CriticalCoveragePackage,
  matched: readonly {
    readonly relative: string;
    readonly counts: CoverageCounts;
    readonly rawName: string;
  }[],
  findings: LaneFinding[]
) {
  const totals: Record<MetricKey, MetricCounts> = {
    lines: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    statements: { covered: 0, total: 0 },
  };

  for (const item of matched) {
    for (const metric of METRIC_KEYS) {
      // SAFETY: METRIC_KEYS enumerates exactly the keys of CoverageCounts.
      totals[metric] = {
        covered: totals[metric].covered + item.counts[metric].covered,
        total: totals[metric].total + item.counts[metric].total,
      };
    }
  }

  for (const metric of METRIC_KEYS) {
    const pair = totals[metric];
    const threshold = entry.thresholds[metric];

    if (pair.total === 0) {
      findings.push({
        severity: "error",
        code: "coverage-metric-empty",
        message: `coverage evidence has no ${metric} entries for package ${entry.package}`,
        file: entry.prefix,
      });
      continue;
    }

    const pct = (pair.covered / pair.total) * 100;

    if (pct + 1e-9 < threshold) {
      findings.push({
        severity: "error",
        code: "coverage-threshold",
        file: entry.prefix,
        expected: threshold,
        actual: Math.round(pct * 100) / 100,
        message: `${entry.package} ${metric} coverage ${pct.toFixed(2)}% is below the ${threshold}% threshold (${entry.rationale})`,
        evidence: {
          package: entry.package,
          metric,
          covered: pair.covered,
          total: pair.total,
        },
      });
    }
  }
}

/** 按关键包阈值评估覆盖率证据；任何缺失或低于阈值都返回 error finding。 */
export function evaluateCoverageEvidence(
  input: CoverageEvidenceInput,
  packages: readonly CriticalCoveragePackage[] = CRITICAL_COVERAGE_THRESHOLDS
) {
  const findings: LaneFinding[] = [];
  const origin = input.origin ?? "coverage";

  if (input.report === null || input.report === undefined) {
    return [
      {
        severity: "error",
        code: "coverage-evidence-missing",
        message: "coverage evidence is missing; refusing to assume coverage",
        file: origin,
      },
    ] satisfies LaneFinding[];
  }

  if (
    typeof input.provider !== "string" ||
    !COVERAGE_PROVIDERS.some((entry) => entry === input.provider)
  ) {
    return [
      {
        severity: "error",
        code: "coverage-provider-unsupported",
        message: `unsupported coverage provider: ${String(input.provider)}`,
        expected: COVERAGE_PROVIDERS.join("|"),
        file: origin,
      },
    ] satisfies LaneFinding[];
  }

  let parsed: ParsedCoverageReport;

  try {
    parsed = parseCoverageReport(input.report, input.provider);
  } catch (error) {
    return [
      {
        severity: "error",
        code: "coverage-evidence-invalid",
        message: error instanceof Error ? error.message : String(error),
        file: origin,
      },
    ] satisfies LaneFinding[];
  }

  if (Object.keys(parsed.files).length === 0) {
    findings.push({
      severity: "error",
      code: "coverage-evidence-empty",
      message: "coverage evidence contains no files",
      file: origin,
    });
  }

  const packageGroups = new Map<
    string,
    {
      readonly relative: string;
      readonly counts: CoverageCounts;
      readonly rawName: string;
    }[]
  >();

  for (const [name, counts] of Object.entries(parsed.files)) {
    let matched: CriticalCoveragePackage | null = null;
    let relative = "";

    for (const entry of packages) {
      const candidate = matchPackageRelativePath(name, entry.prefix);

      if (candidate !== null) {
        matched = entry;
        relative = candidate;
        break;
      }
    }

    if (matched === null) {
      findings.push({
        severity: "error",
        code: "coverage-file-unlisted",
        file: name,
        message: `coverage entry ${name} does not belong to any critical package source manifest`,
      });
      continue;
    }

    const group = packageGroups.get(matched.package) ?? [];

    group.push({ relative, counts, rawName: name });
    packageGroups.set(matched.package, group);
  }

  for (const entry of packages) {
    const inventoryResult = validatePackageInventory(
      entry,
      input.sourceInventory,
      origin
    );

    findings.push(...inventoryResult.findings);

    const matched = packageGroups.get(entry.package) ?? [];

    if (matched.length === 0) {
      findings.push({
        severity: "error",
        code: "coverage-package-missing",
        message: `coverage evidence has no files for package ${entry.package}`,
        file: entry.prefix,
      });
      continue;
    }

    const occurrences = new Map<string, number>();

    for (const item of matched) {
      occurrences.set(item.relative, (occurrences.get(item.relative) ?? 0) + 1);
    }

    for (const [relative, count] of occurrences) {
      if (count > 1) {
        findings.push({
          severity: "error",
          code: "coverage-evidence-duplicate",
          file: relative,
          message: `coverage evidence contains ${count} entries for ${relative}`,
          evidence: { package: entry.package },
        });
      }
    }

    if (inventoryResult.files) {
      const present = new Set<string>();
      const reportedUnlisted = new Set<string>();

      for (const item of matched) {
        if (inventoryResult.files.has(item.relative)) {
          present.add(item.relative);
          continue;
        }

        if (!reportedUnlisted.has(item.relative)) {
          reportedUnlisted.add(item.relative);
          findings.push({
            severity: "error",
            code: "coverage-file-unlisted",
            file: item.relative,
            message: `coverage evidence includes ${item.relative}, which is not in the ${entry.package} source manifest`,
            evidence: { package: entry.package, reportPath: item.rawName },
          });
        }
      }

      for (const expected of [...inventoryResult.files].sort()) {
        if (!present.has(expected)) {
          findings.push({
            severity: "error",
            code: "coverage-file-missing",
            file: expected,
            message: `coverage evidence is missing source file ${expected} from package ${entry.package}`,
            evidence: { package: entry.package },
          });
        }
      }
    }

    addThresholdFindings(entry, matched, findings);
  }

  return findings;
}

/** 读取 `coverage/coverage-summary.json` 或 `coverage-final.json` 并做出判定。 */
export function checkCoverageEvidence(
  cwd: string,
  options: {
    readonly provider?: string;
    readonly directory?: string;
    readonly packages?: readonly CriticalCoveragePackage[];
    readonly sourceInventory?: CoverageSourceInventory;
  } = {}
): CoverageEvidenceResult {
  const provider = options.provider ?? COVERAGE_PROVIDER;
  const packages = options.packages ?? CRITICAL_COVERAGE_THRESHOLDS;
  const sourceInventory =
    options.sourceInventory ?? discoverPackageSourceInventory(cwd, packages);
  const directory = path.resolve(
    cwd,
    options.directory ?? COVERAGE_REPORT_DIRECTORY
  );
  const candidates = [
    {
      kind: "summary" as const,
      file: path.join(directory, COVERAGE_SUMMARY_FILE),
    },
    { kind: "final" as const, file: path.join(directory, COVERAGE_FINAL_FILE) },
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate.file)) {
      continue;
    }

    let raw: JsonSerializable;

    try {
      // SAFETY: JSON.parse returns a JSON value; parseCoverageReport validates it.
      raw = JSON.parse(
        fs.readFileSync(candidate.file, "utf-8")
      ) as JsonSerializable;
    } catch (error) {
      return trustCoverageEvidence({
        ok: false,
        provider,
        evidencePath: candidate.file,
        kind: candidate.kind,
        findings: [
          {
            severity: "error",
            code: "coverage-evidence-invalid",
            file: candidate.file,
            message: `cannot parse coverage report: ${
              error instanceof Error ? error.message : String(error)
            }`,
          },
        ],
      });
    }

    const findings = evaluateCoverageEvidence(
      {
        provider,
        report: raw,
        origin: candidate.file,
        sourceInventory,
      },
      packages
    );

    return trustCoverageEvidence({
      ok: findings.length === 0,
      findings,
      provider,
      evidencePath: candidate.file,
      kind: candidate.kind,
    });
  }

  return trustCoverageEvidence({
    ok: false,
    provider,
    evidencePath: null,
    kind: null,
    findings: [
      {
        severity: "error",
        code: "coverage-evidence-missing",
        file: directory,
        message: `coverage evidence not found under ${directory}`,
      },
    ],
  });
}

/** 检查 `@vitest/coverage-v8` 是否安装；缺失时报告但不伪造覆盖率。 */
export function isCoverageProviderInstalled(cwd: string) {
  try {
    const require = createRequire(path.join(cwd, "package.json"));

    require.resolve("@vitest/coverage-v8/package.json");
    return true;
  } catch {
    return false;
  }
}

/** 形成固定、可复现的覆盖率证据摘要。 */
export function coverageEvidenceSummary(result: CoverageEvidenceResult) {
  return {
    ok: result.ok,
    provider: result.provider,
    kind: result.kind,
    path: result.evidencePath,
    findings: result.findings.length,
    codes: result.findings.map((finding) => finding.code),
  };
}

interface ParsedObjectEntry {
  readonly key: string;
  readonly raw: string;
  readonly isObject: boolean;
  readonly isArray: boolean;
  readonly isQuoted: boolean;
}

function closingDelimiter(open: string) {
  if (open === "{") {
    return "}";
  }

  if (open === "[") {
    return "]";
  }

  if (open === "(") {
    return ")";
  }

  return null;
}

function skipTrivia(source: string, start: number) {
  let cursor = start;

  while (cursor < source.length) {
    const char = source[cursor] ?? "";

    if (/\s/u.test(char)) {
      cursor++;
      continue;
    }

    if (char === "/" && source[cursor + 1] === "/") {
      cursor += 2;

      while (cursor < source.length && source[cursor] !== "\n") {
        cursor++;
      }

      continue;
    }

    if (char === "/" && source[cursor + 1] === "*") {
      cursor += 2;

      while (
        cursor < source.length &&
        !(source[cursor] === "*" && source[cursor + 1] === "/")
      ) {
        cursor++;
      }

      cursor = Math.min(source.length, cursor + 2);
      continue;
    }

    break;
  }

  return cursor;
}

function readQuotedString(source: string, start: number) {
  const quote = source[start];

  if (quote !== '"' && quote !== "'" && quote !== "`") {
    return null;
  }

  let cursor = start + 1;
  let value = "";

  while (cursor < source.length) {
    const char = source[cursor] ?? "";

    if (char === "\\") {
      const escaped = source[cursor + 1];

      if (escaped === undefined) {
        return null;
      }

      value += escaped;
      cursor += 2;
      continue;
    }

    if (char === quote) {
      return { value, end: cursor + 1 };
    }

    if (char === "$" && source[cursor + 1] === "{") {
      return null;
    }

    value += char;
    cursor++;
  }

  return null;
}

function findMatchingDelimiter(source: string, openIndex: number) {
  const open = source[openIndex] ?? "";
  const closer = closingDelimiter(open);

  if (!closer) {
    return -1;
  }

  const stack = [closer];
  let cursor = openIndex + 1;

  while (cursor < source.length && stack.length > 0) {
    const char = source[cursor] ?? "";

    if (char === '"' || char === "'" || char === "`") {
      const quoted = readQuotedString(source, cursor);

      if (!quoted) {
        return -1;
      }

      cursor = quoted.end;
      continue;
    }

    const afterTrivia = skipTrivia(source, cursor);

    if (afterTrivia !== cursor) {
      cursor = afterTrivia;
      continue;
    }

    const nestedCloser = closingDelimiter(char);

    if (nestedCloser) {
      stack.push(nestedCloser);
      cursor++;
      continue;
    }

    if (char === stack.at(-1)) {
      stack.pop();
      cursor++;

      if (stack.length === 0) {
        return cursor - 1;
      }

      continue;
    }

    cursor++;
  }

  return -1;
}

function findKeyObjectBlocks(source: string, key: string) {
  const blocks: string[] = [];
  let cursor = 0;

  while (cursor < source.length) {
    const afterTrivia = skipTrivia(source, cursor);

    if (afterTrivia !== cursor) {
      cursor = afterTrivia;
      continue;
    }

    const char = source[cursor] ?? "";

    if (char === '"' || char === "'" || char === "`") {
      const quoted = readQuotedString(source, cursor);

      if (!quoted) {
        cursor++;
        continue;
      }

      cursor = quoted.end;
      continue;
    }

    if (/[A-Za-z_$]/u.test(char)) {
      let end = cursor + 1;

      while (end < source.length && /[A-Za-z0-9_$]/u.test(source[end] ?? "")) {
        end++;
      }

      if (source.slice(cursor, end) === key) {
        let colon = skipTrivia(source, end);

        if (source[colon] === ":") {
          colon = skipTrivia(source, colon + 1);

          if (source[colon] === "{") {
            const close = findMatchingDelimiter(source, colon);

            if (close < 0) {
              return null;
            }

            blocks.push(source.slice(colon + 1, close));
            cursor = close + 1;
            continue;
          }
        }
      }

      cursor = end;
      continue;
    }

    cursor++;
  }

  return blocks;
}

function parseObjectEntries(block: string) {
  const entries: ParsedObjectEntry[] = [];
  let cursor = 0;

  for (;;) {
    cursor = skipTrivia(block, cursor);

    while (block[cursor] === ",") {
      cursor++;
      cursor = skipTrivia(block, cursor);
    }

    if (cursor >= block.length) {
      break;
    }

    const keyChar = block[cursor] ?? "";
    let key: string;

    if (keyChar === '"' || keyChar === "'" || keyChar === "`") {
      const quoted = readQuotedString(block, cursor);

      if (!quoted) {
        return null;
      }

      key = quoted.value;
      cursor = quoted.end;
    } else if (/[A-Za-z_$]/u.test(keyChar)) {
      let end = cursor + 1;

      while (end < block.length && /[A-Za-z0-9_$]/u.test(block[end] ?? "")) {
        end++;
      }

      key = block.slice(cursor, end);
      cursor = end;
    } else {
      return null;
    }

    cursor = skipTrivia(block, cursor);

    if (block[cursor] !== ":") {
      return null;
    }

    cursor = skipTrivia(block, cursor + 1);
    const valueChar = block[cursor] ?? "";
    let isObject = false;
    let isArray = false;
    let isQuoted = false;
    let raw: string;

    if (valueChar === "{" || valueChar === "[" || valueChar === "(") {
      const close = findMatchingDelimiter(block, cursor);

      if (close < 0) {
        return null;
      }

      raw = block.slice(cursor, close + 1);
      isObject = valueChar === "{";
      isArray = valueChar === "[";
      cursor = close + 1;
    } else if (valueChar === '"' || valueChar === "'" || valueChar === "`") {
      const quoted = readQuotedString(block, cursor);

      if (!quoted) {
        return null;
      }

      raw = block.slice(cursor, quoted.end);
      isQuoted = true;
      cursor = quoted.end;
    } else {
      const start = cursor;

      while (cursor < block.length) {
        const char = block[cursor] ?? "";

        if (char === ",") {
          break;
        }

        if (char === "{" || char === "[" || char === "(") {
          const close = findMatchingDelimiter(block, cursor);

          if (close < 0) {
            return null;
          }

          cursor = close + 1;
          continue;
        }

        if (char === '"' || char === "'" || char === "`") {
          const quoted = readQuotedString(block, cursor);

          if (!quoted) {
            return null;
          }

          cursor = quoted.end;
          continue;
        }

        if (
          char === "/" &&
          (block[cursor + 1] === "*" || block[cursor + 1] === "/")
        ) {
          cursor = skipTrivia(block, cursor);
          continue;
        }

        cursor++;
      }

      raw = block.slice(start, cursor).trim();
    }

    entries.push({ key, raw, isObject, isArray, isQuoted });
    cursor = skipTrivia(block, cursor);

    if (block[cursor] === ",") {
      cursor++;
    }
  }

  return entries;
}

function parseStringLiteral(raw: string) {
  const quoted = readQuotedString(raw, 0);

  if (!quoted || quoted.end !== raw.length) {
    return null;
  }

  return quoted.value;
}

function parseStringArray(raw: string) {
  if (!raw.startsWith("[") || !raw.endsWith("]")) {
    return null;
  }

  const inner = raw.slice(1, -1);
  const values: string[] = [];
  let cursor = 0;

  for (;;) {
    cursor = skipTrivia(inner, cursor);

    while (inner[cursor] === ",") {
      cursor++;
      cursor = skipTrivia(inner, cursor);
    }

    if (cursor >= inner.length) {
      break;
    }

    const char = inner[cursor] ?? "";

    if (char !== '"' && char !== "'" && char !== "`") {
      return null;
    }

    const quoted = readQuotedString(inner, cursor);

    if (!quoted) {
      return null;
    }

    values.push(quoted.value);
    cursor = skipTrivia(inner, quoted.end);

    if (cursor < inner.length && inner[cursor] !== ",") {
      return null;
    }
  }

  return values;
}

function parseThresholdNumber(raw: string) {
  const trimmed = raw.trim();

  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(trimmed)) {
    return null;
  }

  const value = Number(trimmed);

  return Number.isFinite(value) ? value : null;
}

function evaluateThresholdBlock(raw: string, findings: LaneFinding[]) {
  const inner = raw.slice(1, -1);
  const entries = parseObjectEntries(inner);

  if (!entries) {
    findings.push({
      severity: "error",
      code: "coverage-config-threshold-invalid",
      message: "vitest coverage thresholds object cannot be parsed",
    });
    return null;
  }

  const expectedGlobs = coverageThresholdGlobs();
  const seenGlobs = new Set<string>();

  for (const entry of entries) {
    const glob = entry.key;

    if (seenGlobs.has(glob)) {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-duplicate",
        file: glob,
        message: `vitest coverage thresholds declare ${glob} more than once`,
      });
    }

    seenGlobs.add(glob);
    const expected = expectedGlobs[glob];

    if (!expected) {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-unknown",
        file: glob,
        message: `vitest coverage thresholds declare unknown glob ${glob}`,
      });
    }

    if (!entry.isObject) {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-invalid",
        file: glob,
        message: `vitest coverage threshold ${glob} must be an object`,
      });
      continue;
    }

    const metricEntries = parseObjectEntries(entry.raw.slice(1, -1));

    if (!metricEntries) {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-invalid",
        file: glob,
        message: `vitest coverage threshold ${glob} cannot be parsed`,
      });
      continue;
    }

    const seenMetrics = new Set<string>();
    const metrics = new Map<string, number>();

    for (const metricEntry of metricEntries) {
      const metricName = metricEntry.key;

      if (!METRIC_KEYS.some((metric) => metric === metricName)) {
        findings.push({
          severity: "error",
          code: "coverage-config-threshold-invalid",
          file: glob,
          message: `vitest coverage threshold ${glob} declares unknown metric ${metricName}`,
        });
        continue;
      }

      if (seenMetrics.has(metricName)) {
        findings.push({
          severity: "error",
          code: "coverage-config-threshold-invalid",
          file: glob,
          message: `vitest coverage threshold ${glob} declares duplicate metric ${metricName}`,
        });
        continue;
      }

      seenMetrics.add(metricName);

      if (metricEntry.isObject || metricEntry.isArray || metricEntry.isQuoted) {
        findings.push({
          severity: "error",
          code: "coverage-config-threshold-invalid",
          file: glob,
          message: `vitest coverage threshold ${glob}.${metricName} must be numeric`,
        });
        continue;
      }

      const value = parseThresholdNumber(metricEntry.raw);

      if (value === null) {
        findings.push({
          severity: "error",
          code: "coverage-config-threshold-invalid",
          file: glob,
          message: `vitest coverage threshold ${glob}.${metricName} must be numeric`,
        });
        continue;
      }

      metrics.set(metricName, value);
    }

    for (const metric of METRIC_KEYS) {
      if (!metrics.has(metric)) {
        findings.push({
          severity: "error",
          code: "coverage-config-threshold-invalid",
          file: glob,
          message: `vitest coverage threshold ${glob} is missing ${metric}`,
        });
        continue;
      }

      if (!expected) {
        continue;
      }

      const actual = metrics.get(metric);
      const threshold = expected[metric];

      if (actual !== threshold) {
        findings.push({
          severity: "error",
          code: "coverage-config-threshold-mismatch",
          file: glob,
          expected: threshold,
          actual,
          message: `vitest coverage threshold ${glob} ${metric} is ${String(actual)} but policy requires ${threshold}`,
          evidence: { glob, metric, expected: threshold, actual },
        });
      }
    }
  }

  for (const glob of Object.keys(expectedGlobs)) {
    if (!seenGlobs.has(glob)) {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-missing",
        file: glob,
        message: `vitest coverage thresholds are missing ${glob}`,
      });
    }
  }

  return seenGlobs;
}

/**
 * 结构化校验 `vitest.config.ts` 的 coverage provider / include / per-package
 * 阈值是否与 `CRITICAL_COVERAGE_THRESHOLDS` 完全一致；解析失败失败关闭。
 */
export function evaluateVitestCoverageConfig(source: string) {
  const findings: LaneFinding[] = [];
  const coverageBlocks = findKeyObjectBlocks(source, "coverage");

  if (!coverageBlocks || coverageBlocks.length !== 1) {
    findings.push({
      severity: "error",
      code: "coverage-config-invalid",
      message: "vitest config must contain exactly one coverage object",
    });
    return findings;
  }

  const coverageBlock = coverageBlocks[0] ?? "";
  const entries = parseObjectEntries(coverageBlock);

  if (!entries) {
    findings.push({
      severity: "error",
      code: "coverage-config-invalid",
      message: "vitest coverage config object cannot be parsed",
    });
    return findings;
  }

  const byKey = new Map<string, ParsedObjectEntry[]>();

  for (const entry of entries) {
    const list = byKey.get(entry.key) ?? [];

    list.push(entry);
    byKey.set(entry.key, list);
  }

  const providerEntries = byKey.get("provider") ?? [];

  if (providerEntries.length === 1) {
    const providerEntry = providerEntries[0];
    const provider = providerEntry?.isQuoted
      ? parseStringLiteral(providerEntry.raw)
      : null;

    if (provider !== COVERAGE_PROVIDER) {
      findings.push({
        severity: "error",
        code: "coverage-config-provider-mismatch",
        message: `vitest coverage provider is ${String(provider)} but policy requires ${COVERAGE_PROVIDER}`,
        expected: COVERAGE_PROVIDER,
        evidence: { actual: provider },
      });
    }
  } else {
    findings.push({
      severity: "error",
      code: "coverage-config-provider-mismatch",
      message: "vitest coverage config must declare exactly one provider",
      expected: COVERAGE_PROVIDER,
    });
  }

  const includeEntries = byKey.get("include") ?? [];

  if (includeEntries.length === 1) {
    const includeEntry = includeEntries[0];
    const parsedInclude = includeEntry?.isArray
      ? parseStringArray(includeEntry.raw)
      : null;

    if (parsedInclude) {
      const includeSet = new Set<string>();
      const reportedDuplicates = new Set<string>();

      for (const pattern of parsedInclude) {
        if (includeSet.has(pattern) && !reportedDuplicates.has(pattern)) {
          reportedDuplicates.add(pattern);
          findings.push({
            severity: "error",
            code: "coverage-config-include-duplicate",
            file: pattern,
            message: `vitest coverage include declares ${pattern} more than once`,
          });
        }

        includeSet.add(pattern);
      }

      for (const expected of COVERAGE_INCLUDE_PATTERNS) {
        if (!includeSet.has(expected)) {
          findings.push({
            severity: "error",
            code: "coverage-config-include-missing",
            file: expected,
            message: `vitest coverage include is missing ${expected}`,
          });
        }
      }

      for (const actual of includeSet) {
        if (!COVERAGE_INCLUDE_PATTERNS.includes(actual)) {
          findings.push({
            severity: "error",
            code: "coverage-config-include-unknown",
            file: actual,
            message: `vitest coverage include declares unknown glob ${actual}`,
          });
        }
      }
    } else {
      findings.push({
        severity: "error",
        code: "coverage-config-include-mismatch",
        message: "vitest coverage include must be an array of string globs",
        evidence: { expected: COVERAGE_INCLUDE_PATTERNS },
      });
    }
  } else {
    findings.push({
      severity: "error",
      code: "coverage-config-include-mismatch",
      message: "vitest coverage config must declare exactly one include array",
      evidence: { expected: COVERAGE_INCLUDE_PATTERNS },
    });
  }

  const thresholdEntries = byKey.get("thresholds") ?? [];

  if (thresholdEntries.length === 1) {
    const thresholdEntry = thresholdEntries[0];

    if (thresholdEntry?.isObject) {
      evaluateThresholdBlock(thresholdEntry.raw, findings);
    } else {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-invalid",
        message: "vitest coverage thresholds must be an object",
      });
    }
  } else if (thresholdEntries.length === 0) {
    for (const glob of Object.keys(coverageThresholdGlobs())) {
      findings.push({
        severity: "error",
        code: "coverage-config-threshold-missing",
        file: glob,
        message: `vitest coverage thresholds are missing ${glob}`,
      });
    }
  } else {
    findings.push({
      severity: "error",
      code: "coverage-config-threshold-duplicate",
      message:
        "vitest coverage config must declare exactly one thresholds object",
    });
  }

  return findings;
}
