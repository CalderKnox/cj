import fs from "node:fs";
import path from "node:path";

import type { LaneFinding } from "../lanes.js";

/** 逐文件测试下限的基线；与 `test/analysis` 的文件清单同一纪律。 */
export const CORPUS_FLOOR_PATH =
  "packages/verification/src/vv/baselines/test-files.json";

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

  const files =
    typeof parsed === "object" && parsed !== null && "files" in parsed
      ? Reflect.get(parsed, "files")
      : undefined;

  if (!files || typeof files !== "object" || Array.isArray(files)) {
    return { available: false, files: {}, reason: "test-baseline-invalid" };
  }

  const entries: [string, number][] = [];

  for (const [name, count] of Object.entries(files)) {
    if (
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      !Number.isInteger(count) ||
      count < 1
    ) {
      return { available: false, files: {}, reason: "test-baseline-invalid" };
    }

    entries.push([name, count]);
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
 * 新增文件不在基线内不算错误；提高基线需要同一次改动显式更新。
 */
export function checkCorpusFloor(
  fileResults: readonly FileTestResult[],
  floor: CorpusFloor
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

  const byName = new Map(
    (Array.isArray(fileResults) ? fileResults : []).map((entry) => [
      entry.name,
      entry,
    ])
  );
  const findings: LaneFinding[] = [];

  for (const [name, expected] of floorEntries) {
    const entry = byName.get(name);

    if (!entry) {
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

  return findings;
}
