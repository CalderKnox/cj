import fs from "node:fs";
import path from "node:path";

/** 逐文件测试下限的基线；与 `test/analysis` 的文件清单同一纪律。 */
export const CORPUS_FLOOR_PATH = "tests/vv/baselines/test-files.json";

/**
 * 读取逐文件测试下限。基线缺失或格式不对时返回 `available:false`，
 * 由调用方失败关闭（只在真实语料门禁上启用）。
 *
 * @param {string} cwd
 */
export function loadCorpusFloor(cwd) {
  let parsed;

  try {
    parsed = JSON.parse(
      fs.readFileSync(path.resolve(cwd, CORPUS_FLOOR_PATH), "utf-8")
    );
  } catch {
    return { available: false, files: {}, reason: "test-baseline-unreadable" };
  }

  const { files } = parsed ?? {};

  if (!files || typeof files !== "object" || Array.isArray(files)) {
    return { available: false, files: {}, reason: "test-baseline-invalid" };
  }

  const entries = {};

  for (const [name, count] of Object.entries(files)) {
    if (!Number.isInteger(count) || count < 0) {
      return { available: false, files: {}, reason: "test-baseline-invalid" };
    }

    entries[name] = count;
  }

  return { available: true, files: entries, reason: null };
}

/**
 * 对比本次运行的逐文件测试数与基线：文件消失或测试数下降都失败。
 * 新增文件不在基线内不算错误；提高基线需要同一次改动显式更新。
 *
 * @param {Array<{ name: string, tests?: number }>} fileResults
 * @param {{ available: boolean, files: Record<string, number>, reason: string | null }} floor
 */
export function checkCorpusFloor(fileResults, floor) {
  if (!floor.available) {
    return [
      {
        severity: "error",
        code: "test-baseline-missing",
        message: `per-file test baseline unavailable: ${floor.reason}`,
      },
    ];
  }

  const byName = new Map(
    (fileResults ?? []).map((entry) => [entry.name, entry])
  );
  const findings = [];

  for (const [name, expected] of Object.entries(floor.files)) {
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

    const actual = Number.isInteger(entry.tests) ? entry.tests : 0;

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
