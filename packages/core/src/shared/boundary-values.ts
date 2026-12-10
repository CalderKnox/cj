/** Runtime value accepted by deterministic fuzz mutation. */
export type DynamicValue =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | DynamicValue[]
  | { [key: string]: DynamicValue }
  | null
  | undefined;

/**
 * fuzz 变异边界值。
 *
 * `@cj/analysis` 与 `@cj/restore` 共用同一实现，避免两份结构相同的边界值表漂移。
 */
export function boundaryValues(value: DynamicValue) {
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
