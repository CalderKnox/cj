import type { DecisionVerdict, JsonObject } from "../../model/decision.js";
import { recordDecision } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { ACCEPT_CHECK, KIND, PASS } from "./constants.js";

/** class 候选的纯数据描述（供裁决记录使用）。 */
export interface ClassCandidate {
  nodeType: string;
  start?: number | null;
  end?: number | null;
  ordinal: number;
}

interface DecisionFields {
  verdict: DecisionVerdict;
  check: string;
  code: string | null;
  evidence?: JsonObject;
}

/** 纯数据 reject 结果。 */
export function reject(check: string, code: string) {
  return { ok: false as const, check, code };
}

/** 记录一条 class 候选的 accept 裁决。 */
export function recordAccept(
  stats: TransformStats,
  candidate: ClassCandidate,
  methodCount: number
) {
  recordDecision(
    stats,
    buildDecision(candidate, {
      verdict: "accept",
      check: ACCEPT_CHECK,
      code: null,
      evidence: { methodCount },
    })
  );
}

/** 记录一条 class 候选的 reject 裁决。 */
export function recordReject(
  stats: TransformStats,
  candidate: ClassCandidate,
  { check, code }: { check: string; code: string }
) {
  recordDecision(
    stats,
    buildDecision(candidate, {
      verdict: "reject",
      check,
      code,
    })
  );
}

/** 构造纯数据裁决。 */
export function buildDecision(
  candidate: ClassCandidate,
  fields: DecisionFields
) {
  const hasSpan =
    Number.isInteger(candidate.start) && Number.isInteger(candidate.end);

  return {
    pass: PASS,
    kind: KIND,
    nodeType: candidate.nodeType,
    ...(hasSpan
      ? { start: candidate.start, end: candidate.end }
      : {
          start: null,
          end: null,
          path: `${candidate.nodeType}@${candidate.ordinal}`,
        }),
    ordinal: candidate.ordinal,
    ...fields,
  };
}
