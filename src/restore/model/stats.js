import {
  createDecisionLog,
  recordDecision as recordDecisionEntry,
} from "./decision.js";

/**
 * 结构变换的统计与拒绝记录。
 *
 * `refusals` 是可审计的“为什么没做”，而不是静默跳过；同一原因只记录一次，
 * 避免大型 bundle 产生成千上万条重复项。
 *
 * `decisions` 是 A0 定义的精细化裁决日志，只在内存中聚合；`snapshotStats`
 * 不输出它，避免改变既有审计形状。
 *
 * @returns {{
 *   pureStatementRemoval: number,
 *   deadBranchFold: number,
 *   deadBindingRemoval: number,
 *   refusals: Array<{ code: string, category: string, reason: string }>,
 *   refused: Set<string>,
 *   decisions: ReturnType<typeof createDecisionLog>,
 * }}
 */
export function createStats() {
  return {
    pureStatementRemoval: 0,
    deadBranchFold: 0,
    deadBindingRemoval: 0,
    scalarRan: false,
    scalarCandidates: 0,
    scalarReplacement: 0,
    scalarAstVersion: 0,
    scalarSnapshot: null,
    scalarFactStats: null,
    refusals: [],
    refused: new Set(),
    decisions: createDecisionLog(),
  };
}

/**
 * 把一条精细化裁决转发到 `stats.decisions`。
 *
 * pass 只需持有 `stats`，无需直接导入 decision 模块；这样统计层是唯一
 * 的转发点，且 `snapshotStats` 的既有输出不受影响。
 *
 * @param {ReturnType<typeof createStats>} stats
 * @param {object} decision
 * @returns {void}
 */
export function recordDecision(stats, decision) {
  recordDecisionEntry(stats.decisions, decision);
}

/**
 * 记录一次拒绝；`key` 相同的原因只保留第一条。
 * @param {ReturnType<typeof createStats>} stats
 * @param {string} code
 * @param {string} category
 * @param {string} reason
 */
export function refuse(stats, code, category, reason) {
  const key = `${code}:${category}`;

  if (stats.refused.has(key)) {
    return;
  }

  stats.refused.add(key);
  stats.refusals.push({ code, category, reason });
}

/** 把统计转成审计所需的不可变快照。 */
export function snapshotStats(stats) {
  return {
    pureStatementRemoval: stats.pureStatementRemoval,
    deadBranchFold: stats.deadBranchFold,
    deadBindingRemoval: stats.deadBindingRemoval,
    ...(stats.scalarRan
      ? {
          scalarCandidates: stats.scalarCandidates,
          scalarReplacement: stats.scalarReplacement,
          scalarAstVersion: stats.scalarAstVersion,
          scalarSnapshot: stats.scalarSnapshot,
          scalarFactStats: stats.scalarFactStats,
        }
      : {}),
    refusals: stats.refusals.map((entry) => ({ ...entry })),
  };
}
