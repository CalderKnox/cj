/**
 * 运行时桥接结果的规范化。
 *
 * QuickJS 与 node:vm 两个运行时暴露相同的 guest 协议（日志排空、定时器
 * 排空），宿主侧必须用同一套形状/数值收敛逻辑，避免两个运行时对同一份
 * guest 输出给出不同的审计值。
 */

/**
 * 把 guest 的定时器排空结果收敛为固定形状。
 *
 * @param {unknown} payload guest 返回的原始对象
 * @returns {{ fired: number, truncated: boolean, pending: number }}
 */
export function normalizeDrainPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return { fired: 0, truncated: true, pending: 0 };
  }

  return {
    fired: Math.max(0, Math.floor(Number(payload.fired) || 0)),
    truncated: Boolean(payload.truncated),
    pending: Math.max(0, Math.floor(Number(payload.pending) || 0)),
  };
}

/**
 * 把 guest 的日志排空结果收敛为固定形状。
 *
 * @param {unknown} payload guest 返回的原始对象
 * @returns {{ entries: Array<{ level: string, text: string }>, dropped: number }}
 */
export function normalizeLogs(payload) {
  if (!payload || !Array.isArray(payload.entries)) {
    return { entries: [], dropped: 0 };
  }

  const entries = [];

  for (const entry of payload.entries) {
    entries.push({ level: String(entry.level), text: String(entry.text) });
  }

  return { entries, dropped: Number(payload.dropped) || 0 };
}
