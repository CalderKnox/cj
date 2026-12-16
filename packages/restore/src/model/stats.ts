import {
  createDecisionLog,
  recordDecision as recordDecisionEntry,
} from "./decision.js";
import type { DecisionInput, DecisionLog } from "./decision.js";

/** One refusal recorded by a guarded transform. */
export interface Refusal {
  code: string;
  category: string;
  reason: string;
}

/** Facts / cache counters captured for one analysis snapshot. */
export interface FactStats {
  version: number;
  snapshotId: string;
  queries: number;
  cacheHits: number;
  facts: number;
  proven: number;
  unknown: number;
  contradicted: number;
  reasons: Record<string, number>;
}

/** Mutable per-rebuild transform statistics. */
export interface TransformStats {
  pureStatementRemoval: number;
  deadBranchFold: number;
  deadBindingRemoval: number;
  scalarRan: boolean;
  scalarCandidates: number;
  scalarReplacement: number;
  scalarAstVersion: number;
  scalarSnapshot: string | null;
  scalarFactStats: FactStats | null;
  refusals: Refusal[];
  refused: Set<string>;
  decisions: DecisionLog;
}

/** Serializable audit snapshot; decision log remains in memory only. */
export interface StatsSnapshot {
  pureStatementRemoval: number;
  deadBranchFold: number;
  deadBindingRemoval: number;
  scalarCandidates?: number;
  scalarReplacement?: number;
  scalarAstVersion?: number;
  scalarSnapshot?: string | null;
  scalarFactStats?: FactStats | null;
  refusals: Refusal[];
}

/** 创建结构变换统计容器。 */
export function createStats() {
  const stats: TransformStats = {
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

  return stats;
}

/** 把一条精细化裁决转发到 stats.decisions。 */
export function recordDecision(stats: TransformStats, decision: DecisionInput) {
  recordDecisionEntry(stats.decisions, decision);
}

/** 记录一次拒绝；相同 code/category 只保留第一条。 */
export function refuse(
  stats: TransformStats,
  code: string,
  category: string,
  reason: string
) {
  const key = JSON.stringify([code, category]);

  if (stats.refused.has(key)) {
    return;
  }

  stats.refused.add(key);
  stats.refusals.push({ code, category, reason });
}

/** 把统计转成审计所需的不可变快照。 */
export function snapshotStats(stats: TransformStats) {
  const snapshot: StatsSnapshot = {
    pureStatementRemoval: stats.pureStatementRemoval,
    deadBranchFold: stats.deadBranchFold,
    deadBindingRemoval: stats.deadBindingRemoval,
    ...(stats.scalarRan
      ? {
          scalarCandidates: stats.scalarCandidates,
          scalarReplacement: stats.scalarReplacement,
          scalarAstVersion: stats.scalarAstVersion,
          scalarSnapshot: stats.scalarSnapshot,
          scalarFactStats: cloneFactStats(stats.scalarFactStats),
        }
      : {}),
    refusals: stats.refusals.map((entry) => ({ ...entry })),
  };

  return snapshot;
}

function cloneFactStats(facts: FactStats | null) {
  if (!facts) {
    return null;
  }

  return { ...facts, reasons: { ...facts.reasons } };
}
