/** 固定点轮次预算的单一策略。 */
export const ROUND_BUDGETS = Object.freeze({
  default: 4,
  sandbox: 8,
  rebuild: 8,
  reduction: 8,
} as const);

/** 正整数预算可表达的最大安全整数上限。 */
export const MAX_POSITIVE_INTEGER = Number.MAX_SAFE_INTEGER;

type RoundBudget = keyof typeof ROUND_BUDGETS;
type FixpointStopReason = "converged" | "cycle" | "max-rounds";

/** 把固定点结果归一为可审计的停止原因。 */
export function fixpointStopReason(result: {
  readonly converged: boolean;
  readonly cycle?: boolean;
}) {
  if (result === null || typeof result !== "object") {
    throw new TypeError("fixpoint result must be an object");
  }

  // 振荡结论优先于收敛标记：两者同时为真时视为不一致配置并 fail-closed。
  const reason: FixpointStopReason =
    result.cycle === true
      ? "cycle"
      : result.converged === true
        ? "converged"
        : "max-rounds";

  return reason;
}

export type { FixpointStopReason, RoundBudget };

/**
 * 分析与运行时预算仅接受正整数，非法配置沿用各调用方的默认值。
 *
 * 未显式传入 `maximum` 时沿用安全整数上限 `MAX_POSITIVE_INTEGER`；调用方可传入
 * 更小的正整数上限来约束配置（超过上限的值同样回退到 `fallback`）。
 */
export function positiveInteger(
  value: number | undefined,
  fallback: number,
  maximum: number = MAX_POSITIVE_INTEGER
) {
  const boundedMaximum =
    typeof maximum === "number" && Number.isSafeInteger(maximum) && maximum > 0
      ? maximum
      : 0;

  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= boundedMaximum
    ? value
    : fallback;
}
