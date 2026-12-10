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
