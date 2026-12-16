/** 固定点轮次预算的单一策略。 */
export const ROUND_BUDGETS = Object.freeze({
  default: 4,
  sandbox: 8,
  rebuild: 8,
  reduction: 8,
} as const);

type RoundBudget = keyof typeof ROUND_BUDGETS;
type FixpointStopReason = "converged" | "cycle" | "max-rounds";

/** 把固定点结果归一为可审计的停止原因。 */
export function fixpointStopReason(result: {
  readonly converged: boolean;
  readonly cycle?: boolean;
}) {
  const reason: FixpointStopReason = result.converged
    ? "converged"
    : result.cycle
      ? "cycle"
      : "max-rounds";

  return reason;
}

export type { FixpointStopReason, RoundBudget };

/** 分析与运行时预算仅接受正整数，非法配置沿用各调用方的默认值。 */
export function positiveInteger(value: number | undefined, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}
