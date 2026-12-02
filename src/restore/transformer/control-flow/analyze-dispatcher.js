import * as t from "@babel/types";

import { parseCases } from "./case-parser.js";
import { readEntry } from "./entry-state.js";
import { linearize } from "./linearize.js";
import { getLoopSwitch, isTruthyInfiniteLoop } from "./loop-pattern.js";
import { stateUsesAreContained } from "./state-usage.js";

/**
 * 分析一个候选 loop 并返回线性化后的语句数组；不满足条件返回 null。
 */
export function analyzeDispatcher(loopPath) {
  if (loopPath.findParent((path) => path.isWithStatement())) return null;

  const loop = loopPath.node;
  if (!isTruthyInfiniteLoop(loop)) return null;

  const switchPath = getLoopSwitch(loopPath);
  if (!switchPath) return null;

  const discriminant = switchPath.node.discriminant;
  if (!t.isIdentifier(discriminant)) return null;

  const binding = switchPath.scope.getBinding(discriminant.name);
  if (!binding) return null;

  const cases = parseCases(switchPath, discriminant.name);
  if (!cases) return null;

  const entry = readEntry(loopPath, binding);
  if (!entry) return null;

  const allowedAssignments = new Set(entry.assignments);

  for (const parsed of cases.list.values()) {
    if (parsed.transitionNode) allowedAssignments.add(parsed.transitionNode);
  }

  if (!stateUsesAreContained(binding, discriminant, allowedAssignments)) {
    return null;
  }

  return linearize(cases, entry.key);
}
