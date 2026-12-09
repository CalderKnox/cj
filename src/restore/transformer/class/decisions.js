import { recordDecision } from "../../model/stats.js";
import { ACCEPT_CHECK, KIND, PASS } from "./constants.js";

/**
 * 纯数据裁决的构造与转发。
 *
 * 本模块不读取 AST；调用方只传入候选的 span / ordinal / nodeType 与稳定
 * 的 check / code。
 */

export function reject(check, code) {
  return { ok: false, check, code };
}

/** 记录一条 class 候选的 accept 裁决及方法数证据。 */
export function recordAccept(stats, candidate, methodCount) {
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
export function recordReject(stats, candidate, { check, code }) {
  recordDecision(
    stats,
    buildDecision(candidate, {
      verdict: "reject",
      check,
      code,
    })
  );
}

/**
 * 构造纯数据裁决。span 缺失时退回 `FunctionDeclaration@ordinal` 稳定 path。
 */
export function buildDecision(candidate, fields) {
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
