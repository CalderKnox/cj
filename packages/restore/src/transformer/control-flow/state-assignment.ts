import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import { switchKey } from "./state-key.js";

/** 解析 `state = <const>` 形式的转移赋值。 */
export function readStateAssignment(expression: t.Node, stateName: string) {
  if (!t.isAssignmentExpression(expression) || expression.operator !== "=") {
    return null;
  }

  if (!t.isIdentifier(expression.left, { name: stateName })) {
    return null;
  }

  const value = evaluateConstant(expression.right);

  if (!value.ok || switchKey(value.value) == null) {
    return null;
  }

  return { value: value.value };
}
