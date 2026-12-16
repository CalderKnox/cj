import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { parseCases } from "./case-parser.js";
import { readEntry } from "./entry-state.js";
import { getLoopSwitch, isTruthyInfiniteLoop } from "./loop-pattern.js";
import { reconstructControlFlow } from "./reconstruct.js";
import {
  stateUsesAreContained,
  isReassignedConstBinding,
  isScriptGlobalVarBinding,
} from "./state-usage.js";

type LoopNode = t.WhileStatement | t.ForStatement;

/**
 * 分析一个候选 loop 并返回结构化还原后的语句数组；不满足条件返回 null。
 */
export function analyzeDispatcher(loopPath: NodePath<LoopNode>) {
  if (loopPath.findParent((path) => path.isWithStatement())) {
    return null;
  }

  const loop = loopPath.node;

  if (!isTruthyInfiniteLoop(loop)) {
    return null;
  }

  const switchPath = getLoopSwitch(loopPath);

  if (!switchPath) {
    return null;
  }

  const { discriminant } = switchPath.node;

  if (!t.isIdentifier(discriminant)) {
    return null;
  }

  const binding = switchPath.scope.getBinding(discriminant.name);

  if (
    !binding ||
    isScriptGlobalVarBinding(binding) ||
    isReassignedConstBinding(binding)
  ) {
    return null;
  }

  const cases = parseCases(switchPath, discriminant.name);

  if (!cases) {
    return null;
  }

  const entry = readEntry(loopPath, binding);

  if (!entry) {
    return null;
  }

  const allowedAssignments = new Set<t.Expression>(entry.assignments);

  for (const parsed of cases.list.values()) {
    collectTransitionNodes(parsed, allowedAssignments);
  }

  if (!stateUsesAreContained(binding, discriminant, allowedAssignments)) {
    return null;
  }

  return reconstructControlFlow(cases, entry.key);
}

function collectTransitionNodes(
  parsed: {
    kind: "jump" | "branch" | "terminal";
    transitionNode?: t.Expression;
    consequent?: { transitionNode: t.Expression };
    alternate?: { transitionNode: t.Expression };
  },
  allowed: Set<t.Expression>
) {
  if (parsed.kind === "jump") {
    if (parsed.transitionNode) {
      allowed.add(parsed.transitionNode);
    }

    return;
  }

  if (parsed.kind === "branch") {
    if (parsed.consequent && parsed.alternate) {
      allowed.add(parsed.consequent.transitionNode);
      allowed.add(parsed.alternate.transitionNode);
    }
  }
}
