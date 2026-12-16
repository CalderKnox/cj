import type { Binding, NodePath } from "@babel/traverse";
import { GLOBAL_MEMBER_WILDCARD } from "@cj/core/utils/globals.js";

import type {
  DecisionInput,
  DecisionVerdict,
  JsonObject,
} from "../../model/decision.js";
import { recordDecision } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";

export {
  isArithmeticBody,
  isWritePosition,
} from "@cj/core/shared/ast-predicates.js";
export { boundaryValues } from "@cj/core/shared/boundary-values.js";

/** 脚本全局别名是否被显式成员写入覆盖。 */
export function isScriptGlobalAliasWritten(
  binding: Binding | null | undefined,
  memberWrites: ReadonlySet<string> | null | undefined
) {
  if (!binding || !memberWrites?.size) {
    return false;
  }

  const programPath = binding.scope.path;

  if (!programPath.isProgram() || programPath.node.sourceType === "module") {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const name = binding.identifier.name;

  return memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD);
}

/** 由 NodePath 父链生成稳定位置串。 */
export function decisionPath(path: NodePath | null | undefined) {
  if (!path?.node) {
    return "Program";
  }

  const segments: string[] = [];
  let current: NodePath | null = path;

  while (current?.parentPath) {
    if (
      current.listKey !== null &&
      current.listKey !== undefined &&
      current.key !== null &&
      current.key !== undefined
    ) {
      segments.unshift(`${current.listKey}[${current.key}]`);
    } else if (current.key !== null && current.key !== undefined) {
      segments.unshift(String(current.key));
    }

    current = current.parentPath;
  }

  segments.unshift("Program");

  return segments.join(".");
}

/** 裁决候选对象的位置与身份。 */
export interface VerdictCandidate {
  nodeType: string;
  start: number | null;
  end: number | null;
  ordinal: number;
  callPath?: NodePath | null;
  loopPath?: NodePath | null;
}

/** 一条裁决记录的输入。 */
export interface VerdictInput {
  pass: string;
  kind: string;
  verdict: DecisionVerdict;
  check: string;
  code: string | null;
  evidence?: JsonObject;
}

/** 构造一条纯 JSON 裁决记录。 */
export function buildVerdictDecision({
  pass,
  kind,
  candidate,
  verdict,
  check,
  code,
  evidence,
}: VerdictInput & { candidate: VerdictCandidate }) {
  const { nodeType, start, end, ordinal } = candidate;
  const locationPath = candidate.callPath ?? candidate.loopPath;
  const hasSpan =
    typeof start === "number" &&
    typeof end === "number" &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end >= start;

  const decision: DecisionInput = {
    pass,
    kind,
    nodeType,
    start: hasSpan ? start : null,
    end: hasSpan ? end : null,
    ...(hasSpan ? {} : { path: decisionPath(locationPath) }),
    ordinal,
    verdict,
    check,
    code,
    ...(evidence ? { evidence } : {}),
  };

  return decision;
}

/** 记录一条裁决。 */
export function recordVerdict(
  stats: TransformStats,
  candidate: VerdictCandidate,
  input: VerdictInput
) {
  recordDecision(
    stats,
    buildVerdictDecision({
      ...input,
      candidate,
    })
  );
}
