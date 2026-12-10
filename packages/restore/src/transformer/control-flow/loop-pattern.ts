import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";

type LoopNode = t.WhileStatement | t.ForStatement;

/** 循环条件是否恒真。 */
export function isTruthyInfiniteLoop(loop: LoopNode) {
  if (t.isWhileStatement(loop)) {
    const test = evaluateConstant(loop.test);
    return test.ok && Boolean(test.value);
  }

  if (loop.update) {
    return false;
  }

  if (loop.test == null) {
    return true;
  }

  const test = evaluateConstant(loop.test);
  return test.ok && Boolean(test.value) && !t.isAssignmentExpression(loop.test);
}

type GetLoopSwitch = (
  loopPath: NodePath<LoopNode>
) => NodePath<t.SwitchStatement> | null;

/** 循环体是否恰好是一个 switch。 */
export const getLoopSwitch: GetLoopSwitch = (loopPath) => {
  let bodyPath: NodePath<t.Node> = loopPath.get("body");

  if (bodyPath.isBlockStatement()) {
    const statements = bodyPath.get("body");

    if (statements.length !== 1) {
      return null;
    }

    const statement = statements[0];

    if (!statement) {
      return null;
    }

    bodyPath = statement;
  }

  return bodyPath.isSwitchStatement() ? bodyPath : null;
};
