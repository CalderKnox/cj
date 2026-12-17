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
  if (typeof value === "number") {
    const integer = Number.isSafeInteger(value);
    const signedZero = value === 0 ? [-0] : [];
    const candidates = [0, ...signedZero, 1, -1, value - 1, value + 1].filter(
      (candidate) =>
        Number.isFinite(candidate) &&
        (!integer || Number.isSafeInteger(candidate))
    );

    return uniqueBoundaries(candidates, value);
  }

  if (typeof value === "bigint") {
    return uniqueBoundaries([0n, 1n, -1n, value - 1n, value + 1n], value);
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

function uniqueBoundaries<Value>(candidates: readonly Value[], value: Value) {
  const result: Value[] = [];

  for (const candidate of candidates) {
    if (
      Object.is(candidate, value) ||
      result.some((existing) => Object.is(existing, candidate))
    ) {
      continue;
    }

    result.push(candidate);
  }

  return result;
}
