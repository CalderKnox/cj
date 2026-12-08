/**
 * 结构变换的统计与拒绝记录。
 *
 * `refusals` 是可审计的“为什么没做”，而不是静默跳过；同一原因只记录一次，
 * 避免大型 bundle 产生成千上万条重复项。
 *
 * @returns {{
 *   pureStatementRemoval: number,
 *   deadBranchFold: number,
 *   deadBindingRemoval: number,
 *   refusals: Array<{ code: string, category: string, reason: string }>,
 *   refused: Set<string>,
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
  };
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
