import fs from "node:fs";
import path from "node:path";

import { checkSchemaVersion } from "@cj/core/schema-versions.js";
import type { JsonSerializable } from "@cj/engine/hash.js";

import type { LaneFinding } from "../lanes.js";

type JsonRecord = Record<string, JsonSerializable | undefined>;

/** 逐文件测试下限的基线；与 `test/analysis` 的文件清单同一纪律。 */
export const CORPUS_FLOOR_PATH =
  "packages/verification/src/vv/baselines/test-files.json";

/**
 * 测试发现规则必须与 `vitest.config.ts` 保持一致：相同的 include 与排除目录。
 * 这里显式导出，测试会核对配置文本，避免发现规则悄悄漂移。
 */
export const TEST_DISCOVERY_ROOT = "packages/verification/src";
export const TEST_DISCOVERY_INCLUDE = "packages/verification/src/**/*.test.ts";
export const TEST_DISCOVERY_EXCLUDES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/.git/**",
  "**/.claude/**",
  "**/.orca/**",
  "**/coverage/**",
] as const;
const TEST_DISCOVERY_EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".claude",
  ".orca",
  "coverage",
]);

/** Vitest assertion statuses accepted by the manifest parser. */
const VITEST_ASSERTION_STATUSES = new Set([
  "passed",
  "failed",
  "pending",
  "skipped",
  "todo",
  "disabled",
]);

/** 可信 V&V 作业通过该环境变量显式启用 base 清单兼容模式。 */
export const TRUSTED_BASELINE_ENV = "CJ_VV_TRUSTED_BASELINE";

/** 清单检查模式：候选路径要求精确一致，可信路径容忍未登记的新测试文件。 */
export type CorpusFloorMode = "candidate" | "trusted";

/** 读取到的逐文件下限；不可用时 reason 说明原因。 */
export interface CorpusFloor {
  available: boolean;
  files: Record<string, number>;
  reason: string | null;
}

/** 测试套件结果中逐文件的最小形状。 */
export interface FileTestResult {
  name: string;
  tests?: number;
}

/** `checkCorpusFloor` 的显式模式与实际发现集合注入点。 */
export interface CheckCorpusFloorOptions {
  readonly mode?: CorpusFloorMode;
  readonly discovered?: readonly string[];
}

/** 生成或刷新基线清单的输入。 */
export interface CorpusFloorRefreshInput {
  readonly cwd: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly discovered?: readonly string[];
}

/** 刷新后的基线清单与变更摘要。 */
export interface CorpusFloorRefreshResult {
  readonly schemaVersion: number;
  readonly files: Record<string, number>;
  readonly added: readonly string[];
  readonly preserved: readonly string[];
}

/** 规范化仓库相对测试路径：统一正斜杠并去掉前导 `./`。 */
export function normalizeTestFile(value: string) {
  let normalized = value.replaceAll("\\", "/");

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  return normalized;
}

/** 测试清单中的路径必须是发现根目录下的普通 `.test.ts` 相对路径。 */
function isDiscoveredTestPath(normalized: string) {
  if (
    !normalized.startsWith(`${TEST_DISCOVERY_ROOT}/`) ||
    !normalized.endsWith(".test.ts") ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    return false;
  }

  return normalized
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
}

/** 根据显式环境变量解析清单模式；默认严格候选 / 精确模式。 */
export function resolveCorpusFloorMode(
  env: Readonly<Record<string, string | undefined>> = process.env
) {
  const mode: CorpusFloorMode =
    env[TRUSTED_BASELINE_ENV] === "1" ? "trusted" : "candidate";

  return mode;
}

/**
 * 按 `vitest.config.ts` 的实际 include / exclude 规则发现测试文件。
 *
 * 只返回仓库相对的正斜杠路径并排序；不跟随符号链接，避免工作树逃逸或循环。
 */
export function discoverTestFiles(cwd: string) {
  const root = path.resolve(cwd, TEST_DISCOVERY_ROOT);
  const files: string[] = [];

  collect(root, "");
  return files.sort();

  function collect(directory: string, relative: string) {
    let entries: fs.Dirent[];

    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (relative === "" && errorCode(error) === "ENOENT") {
        return;
      }

      throw error;
    }

    entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const next = relative === "" ? entry.name : `${relative}/${entry.name}`;

      if (entry.isDirectory()) {
        if (TEST_DISCOVERY_EXCLUDED_DIRS.has(entry.name)) {
          continue;
        }

        collect(path.join(directory, entry.name), next);
        continue;
      }

      if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        files.push(`${TEST_DISCOVERY_ROOT}/${next}`);
      }
    }
  }
}

/**
 * 读取逐文件测试下限。基线缺失或格式不对时返回 `available:false`，
 * 由调用方失败关闭（只在真实语料门禁上启用）。
 */
export function loadCorpusFloor(cwd: string) {
  let parsed: unknown;

  try {
    parsed = JSON.parse(
      fs.readFileSync(path.resolve(cwd, CORPUS_FLOOR_PATH), "utf-8")
    );
  } catch {
    return { available: false, files: {}, reason: "test-baseline-unreadable" };
  }

  if (!isRecord(parsed)) {
    return { available: false, files: {}, reason: "test-baseline-invalid" };
  }

  const schemaVersion = Object.hasOwn(parsed, "schemaVersion")
    ? parsed.schemaVersion
    : undefined;

  if (!checkSchemaVersion("vv.test-files-baseline", schemaVersion).ok) {
    return { available: false, files: {}, reason: "test-baseline-invalid" };
  }

  const files = Object.hasOwn(parsed, "files") ? parsed.files : undefined;

  if (!files || typeof files !== "object" || Array.isArray(files)) {
    return { available: false, files: {}, reason: "test-baseline-invalid" };
  }

  const entries: [string, number][] = [];
  const seen = new Set<string>();

  for (const [name, count] of Object.entries(files)) {
    if (
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      !Number.isInteger(count) ||
      count < 1
    ) {
      return { available: false, files: {}, reason: "test-baseline-invalid" };
    }

    const normalized = normalizeTestFile(name);

    if (seen.has(normalized)) {
      return { available: false, files: {}, reason: "test-baseline-invalid" };
    }

    seen.add(normalized);
    entries.push([normalized, count]);
  }

  if (entries.length === 0) {
    return { available: false, files: {}, reason: "test-baseline-empty" };
  }

  // Object.fromEntries preserves own "__proto__" keys instead of silently
  // dropping them from the per-file floor.
  return {
    available: true,
    files: Object.fromEntries(entries),
    reason: null,
  };
}

/**
 * 对比本次运行的逐文件测试数与基线：文件消失或测试数下降都失败。
 *
 * 候选模式还要求基线登记集合与实际发现的测试文件集合完全一致；可信模式
 * 容忍候选新增但 base 清单尚未登记的测试文件，仍检查既有文件的消失与下限。
 */
export function checkCorpusFloor(
  fileResults: readonly FileTestResult[],
  floor: CorpusFloor,
  options: CheckCorpusFloorOptions = {}
) {
  if (!floor.available) {
    return [
      {
        severity: "error",
        code: "test-baseline-missing",
        message: `per-file test baseline unavailable: ${floor.reason}`,
      },
    ] satisfies LaneFinding[];
  }

  const floorEntries = Object.entries(floor.files);

  if (floorEntries.length === 0) {
    return [
      {
        severity: "error",
        code: "test-baseline-empty",
        message: "per-file test baseline is empty; refusing vacuous gate",
      },
    ] satisfies LaneFinding[];
  }

  const invalid = floorEntries.filter(
    ([, expected]) =>
      typeof expected !== "number" ||
      !Number.isFinite(expected) ||
      !Number.isInteger(expected) ||
      expected < 1
  );

  if (invalid.length > 0) {
    return invalid.map(([name, expected]) => ({
      severity: "error" as const,
      code: "test-baseline-invalid",
      file: name,
      expected,
      message: `invalid baseline count for ${name}: ${String(expected)}`,
    }));
  }

  const mode = options.mode ?? "candidate";
  const results = Array.isArray(fileResults) ? fileResults : [];
  const byName = new Map<string, FileTestResult>();

  for (const entry of results) {
    if (entry && typeof entry.name === "string") {
      byName.set(normalizeTestFile(entry.name), entry);
    }
  }

  const discoveredNames = new Map<string, string>();
  const discoveredSource =
    options.discovered ??
    results
      .map((entry) => (typeof entry?.name === "string" ? entry.name : null))
      .filter((name): name is string => name !== null);

  for (const name of discoveredSource) {
    if (typeof name === "string") {
      const normalized = normalizeTestFile(name);

      if (!discoveredNames.has(normalized)) {
        discoveredNames.set(normalized, normalized);
      }
    }
  }

  const floorNames = new Set<string>();

  for (const [name] of floorEntries) {
    const normalized = normalizeTestFile(name);

    if (floorNames.has(normalized)) {
      return [
        {
          severity: "error" as const,
          code: "test-baseline-invalid",
          file: name,
          message: `duplicate baseline entry after normalization: ${normalized}`,
        },
      ] satisfies LaneFinding[];
    }

    floorNames.add(normalized);
  }

  const findings: LaneFinding[] = [];
  const missingNames = new Set<string>();

  for (const [name, expected] of floorEntries) {
    const normalized = normalizeTestFile(name);
    const entry = byName.get(normalized);

    if (!entry) {
      missingNames.add(normalized);
      findings.push({
        severity: "error",
        code: "missing-test-file",
        file: name,
        expected,
        message: `test file disappeared: ${name}`,
      });
      continue;
    }

    const actual =
      typeof entry.tests === "number" && Number.isInteger(entry.tests)
        ? entry.tests
        : 0;

    if (actual < expected) {
      findings.push({
        severity: "error",
        code: "test-file-budget",
        file: name,
        expected,
        actual,
        message: `${name} ran ${actual} tests, below the recorded ${expected}`,
      });
    }
  }

  for (const [name, expected] of floorEntries) {
    const normalized = normalizeTestFile(name);

    if (!discoveredNames.has(normalized) && !missingNames.has(normalized)) {
      findings.push({
        severity: "error",
        code: "missing-test-file",
        file: name,
        expected,
        message: `test file is not discovered by the test suite: ${name}`,
      });
    }
  }

  if (mode === "candidate") {
    for (const normalized of discoveredNames.keys()) {
      if (!floorNames.has(normalized)) {
        findings.push({
          severity: "error",
          code: "unregistered-test-file",
          file: normalized,
          message: `test file is not registered in the per-file baseline: ${normalized}`,
        });
      }
    }
  }

  return findings;
}

/**
 * 从 Vitest JSON 报告提取逐文件已执行测试数（passed + failed），与
 * `runVitest` 的归一化口径一致。
 */
export function parseVitestFileCounts(report: JsonSerializable, cwd: string) {
  if (!isJsonObject(report)) {
    throw new Error("vitest report must be a JSON object");
  }

  const testResults = report.testResults;

  if (!Array.isArray(testResults)) {
    throw new Error("vitest report is missing testResults");
  }

  const entries: [string, number][] = [];
  const seen = new Set<string>();

  for (const result of testResults) {
    if (!isJsonObject(result)) {
      throw new Error("vitest testResults entry must be an object");
    }

    const rawName = result.name;

    if (typeof rawName !== "string" || rawName.length === 0) {
      throw new Error("vitest testResults entry is missing name");
    }

    const absolute = path.isAbsolute(rawName)
      ? rawName
      : path.resolve(cwd, rawName);
    const name = normalizeTestFile(path.relative(cwd, absolute));

    if (!isDiscoveredTestPath(name)) {
      throw new Error(
        `vitest testResults entry is outside ${TEST_DISCOVERY_ROOT}: ${rawName}`
      );
    }

    if (seen.has(name)) {
      throw new Error(`duplicate vitest testResults entry: ${name}`);
    }

    seen.add(name);

    if (!Array.isArray(result.assertionResults)) {
      throw new Error(
        `vitest testResults entry ${name} is missing assertionResults`
      );
    }

    let executed = 0;

    for (const assertion of result.assertionResults) {
      if (!isJsonObject(assertion) || typeof assertion.status !== "string") {
        throw new Error(
          `vitest testResults entry ${name} has a malformed assertionResults item`
        );
      }

      if (!VITEST_ASSERTION_STATUSES.has(assertion.status)) {
        throw new Error(
          `vitest testResults entry ${name} has unknown assertion status: ${assertion.status}`
        );
      }

      if (assertion.status === "passed" || assertion.status === "failed") {
        executed++;
      }
    }

    entries.push([name, executed]);
  }

  return Object.fromEntries(entries);
}

/**
 * 依据实际测试计数刷新清单：保留既有下限，只为新发现文件写入实际计数。
 * 拒绝删除既有登记、下调既有下限或使用与发现集合不一致的报告。
 */
export function refreshCorpusFloorManifest(input: CorpusFloorRefreshInput) {
  const cwd = input.cwd;
  const discovered = (input.discovered ?? discoverTestFiles(cwd)).map(
    normalizeTestFile
  );
  const discoveredSet = new Set<string>();

  for (const name of discovered) {
    if (!isDiscoveredTestPath(name)) {
      throw new Error(
        `discovered test file is outside ${TEST_DISCOVERY_ROOT} or not a test file: ${name}`
      );
    }

    if (discoveredSet.has(name)) {
      throw new Error(`duplicate discovered test file: ${name}`);
    }

    discoveredSet.add(name);
  }

  const counts = new Map<string, number>();

  for (const [name, count] of Object.entries(input.counts)) {
    const normalized = normalizeTestFile(name);

    if (counts.has(normalized)) {
      throw new Error(`duplicate test count for ${normalized}`);
    }

    counts.set(normalized, count);
  }

  const extras = [...counts.keys()]
    .filter((name) => !discoveredSet.has(name))
    .sort();

  if (extras.length > 0) {
    throw new Error(
      `test report contains files not discovered under ${TEST_DISCOVERY_ROOT}: ${extras.join(", ")}`
    );
  }

  const existing = readExistingFloor(cwd);
  const removed = [...existing.files.keys()]
    .filter((name) => !discoveredSet.has(name))
    .sort();

  if (removed.length > 0) {
    throw new Error(
      `refusing to remove registered test files: ${removed.join(", ")}; review baseline migration explicitly`
    );
  }

  const entries: [string, number][] = [];
  const added: string[] = [];
  const preserved: string[] = [];
  const lowered: string[] = [];

  for (const name of [...discovered].sort()) {
    const actual = counts.get(name);

    if (actual === undefined || !Number.isInteger(actual) || actual < 1) {
      throw new Error(
        `missing or invalid executed test count for ${name}: ${String(actual)}`
      );
    }

    const recorded = existing.files.get(name);

    if (recorded === undefined) {
      entries.push([name, actual]);
      added.push(name);
      continue;
    }

    if (actual < recorded) {
      lowered.push(`${name} (${actual} < ${recorded})`);
      continue;
    }

    entries.push([name, recorded]);
    preserved.push(name);
  }

  if (lowered.length > 0) {
    throw new Error(
      `refusing to lower recorded test floors: ${lowered.join(", ")}; adjust baseline explicitly with justification`
    );
  }

  const result: CorpusFloorRefreshResult = {
    schemaVersion: existing.schemaVersion,
    files: Object.fromEntries(entries),
    added,
    preserved,
  };

  return result;
}

function readExistingFloor(cwd: string) {
  const file = path.resolve(cwd, CORPUS_FLOOR_PATH);
  let raw: string;

  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { schemaVersion: 1, files: new Map<string, number>() };
    }

    throw new Error(`existing test baseline unreadable: ${String(error)}`, {
      cause: error,
    });
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("existing test baseline is not valid JSON", {
      cause: error,
    });
  }

  if (!isRecord(parsed)) {
    throw new Error("existing test baseline must be a JSON object");
  }

  const schemaVersion = Object.hasOwn(parsed, "schemaVersion")
    ? parsed.schemaVersion
    : undefined;
  const schemaCheck = checkSchemaVersion(
    "vv.test-files-baseline",
    schemaVersion
  );

  if (!schemaCheck.ok || typeof schemaCheck.value !== "number") {
    throw new Error(
      "invalid test baseline schemaVersion: " +
        (schemaCheck.ok ? "expected numeric version" : schemaCheck.message)
    );
  }

  const files = parsed.files;

  if (!isRecord(files)) {
    throw new Error("existing test baseline files must be an object");
  }

  const entries = new Map<string, number>();

  for (const [name, count] of Object.entries(files)) {
    if (
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      !Number.isInteger(count) ||
      count < 1
    ) {
      throw new Error(`invalid baseline count for ${name}: ${String(count)}`);
    }

    const normalized = normalizeTestFile(name);

    if (entries.has(normalized)) {
      throw new Error(`duplicate baseline entry for ${normalized}`);
    }

    entries.set(normalized, count);
  }

  return { schemaVersion: schemaCheck.value, files: entries };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? Reflect.get(error, "code")
    : undefined;
}

function isJsonObject(value: JsonSerializable): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.parse output is unparsed JSON by definition
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
