import { evaluateConstant } from "../expression/evaluator.js";
import { isCaseBodySafe } from "./case-body-safety.js";
import { readStateAssignment } from "./state-assignment.js";
import { switchKey } from "./state-key.js";

/**
 * 解析 switch 的所有 case：
 * - case test 必须可静态求值且无重复；
 * - 每个 case 必须以确定的终止符结束（return / throw / `state=const; continue|break`）；
 * - default 最多一个。
 */
export function parseCases(switchPath, stateName) {
  const list = new Map();
  let hasDefault = false;

  for (const casePath of switchPath.get("cases")) {
    let key = "default";

    if (casePath.node.test != null) {
      const value = evaluateConstant(casePath.node.test);
      if (!value.ok) return null;
      key = switchKey(value.value);
      if (key == null || list.has(key)) return null;
    } else {
      if (hasDefault) return null;
      hasDefault = true;
    }

    const parsed = parseCase(casePath, stateName);
    if (!parsed) return null;
    parsed.node = casePath.node;

    list.set(key, parsed);
  }

  return { list, hasDefault };
}

function parseCase(casePath, stateName) {
  const statementPaths = casePath.get("consequent");
  if (statementPaths.length === 0) return null;

  const last = statementPaths[statementPaths.length - 1];

  if (last.isReturnStatement() || last.isThrowStatement()) {
    const bodyPaths = statementPaths.slice(0, -1);
    if (!isCaseBodySafe(bodyPaths)) return null;
    return { body: bodyPaths.map((path) => path.node), terminal: last.node };
  }

  if (last.isContinueStatement() || last.isBreakStatement()) {
    if (last.node.label) return null;

    const previous = statementPaths[statementPaths.length - 2];
    if (!previous || !previous.isExpressionStatement()) return null;

    const assignment = readStateAssignment(previous.node.expression, stateName);
    if (!assignment) return null;

    const bodyPaths = statementPaths.slice(0, -2);
    if (!isCaseBodySafe(bodyPaths)) return null;

    const nextKey = switchKey(assignment.value);
    if (nextKey == null) return null;

    return {
      body: bodyPaths.map((path) => path.node),
      nextKey,
      transitionNode: previous.node.expression,
    };
  }

  return null;
}
