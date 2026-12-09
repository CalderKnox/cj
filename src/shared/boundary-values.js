/**
 * fuzz 变异边界值。
 *
 * `src/insights/fuzz.js` 与 `src/restore/runtime-fuzz.js` 共用同一实现，
 * 避免两份结构相同的边界值表漂移。
 *
 * @param {unknown} value
 * @returns {unknown[]}
 */
export function boundaryValues(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return [...new Set([0, 1, -1, value - 1, value + 1])].filter(
      (candidate) => candidate !== value
    );
  }

  if (typeof value === "boolean") {
    return [!value];
  }

  if (typeof value === "string") {
    return [...new Set(["", "a", `${value}a`])].filter(
      (candidate) => candidate !== value
    );
  }

  if (value === null || value === undefined) {
    return value === null ? [0, ""] : [null];
  }

  return [];
}
