import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";

/** 循环条件是否恒真（且没有 update 表达式干扰状态）。 */
export function isTruthyInfiniteLoop(loop) {
  if (t.isWhileStatement(loop)) {
    const test = evaluateConstant(loop.test);

    return test.ok && Boolean(test.value);
  }

  if (t.isForStatement(loop)) {
    if (loop.update) {
      return false;
    }

    if (loop.test == null) {
      return true;
    }

    const test = evaluateConstant(loop.test);

    return (
      test.ok && Boolean(test.value) && !t.isAssignmentExpression(loop.test)
    );
  }

  return false;
}

/** 循环体是否恰好是一个 switch（允许外层 block 只包一条语句）。 */
export function getLoopSwitch(loopPath) {
  let bodyPath = loopPath.get("body");

  if (bodyPath.isBlockStatement()) {
    const statements = bodyPath.get("body");

    if (statements.length !== 1) {
      return null;
    }

    bodyPath = statements[0];
  }

  return bodyPath.isSwitchStatement() ? bodyPath : null;
}
