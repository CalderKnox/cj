/**
 * 固定点轮次预算的单一策略。
 *
 * 三条流水线共享同一个终止语义（`src/shared/fixpoint.js`），但轮次上限
 * 按“一轮内能否产生新的证据”区分：
 *
 * - `default`：同步去混淆。纯 Babel pass，通常 1–3 轮收敛；
 * - `sandbox`：异步沙箱去混淆。每轮先预扫描、再执行解码，新出现的候选
 *   要到下一轮才能命中，因此比同步路径多一轮余量；
 * - `rebuild`：重建 / 还原 / clean。除 pass 外还要让结构删除与契约稳定，
 *   与沙箱路径同预算；
 * - `reduction`：验证驱动 reduction。每轮删除候选后需要重新验证。
 *
 * 调用方显式传入 `maxRounds` 时始终以调用方为准。
 */
export const ROUND_BUDGETS = Object.freeze({
  default: 4,
  sandbox: 8,
  rebuild: 8,
  reduction: 8,
});

/**
 * 把固定点结果归一为可审计的停止原因。
 *
 * @param {{ converged: boolean, cycle?: boolean }} result
 * @returns {"converged" | "cycle" | "max-rounds"}
 */
export function fixpointStopReason(result) {
  if (result.converged) {
    return "converged";
  }

  return result.cycle ? "cycle" : "max-rounds";
}
