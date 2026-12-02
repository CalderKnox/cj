import * as t from "@babel/types";

import { isAlive } from "../../../utils/path.js";
import { isSameBinding } from "../../../utils/scope.js";
import {
  flattenSequenceExpression,
  isSimpleAssignmentTo,
} from "../expression/index.js";
import { isProgramCompletionPosition } from "../statement/completion-value.js";
import { replaceStatementWithStatements } from "../statement/index.js";

/**
 * 情况 2：赋值在函数内的其他语句里（var 专用）。
 *
 *     var x;
 *     init();
 *     if (cond) x = compute();
 *
 * 改写为：
 *
 *     init();
 *     if (cond) var x = compute();
 *
 * 赋值原地的求值顺序完全不变；只是把 `var` 关键字挪到赋值语句上。
 * 因为 var 提升，绑定在整个函数内依然存在。
 *
 * 如果赋值位于逗号表达式中，会保持顺序地拆成多条语句：
 *
 *     var x;
 *     foo(), x = compute(), bar();
 *     // => foo(); var x = compute(); bar();
 */
export function tryMoveDeclarationToAssignment(
  declPath,
  index,
  name,
  binding,
  candidate
) {
  const { stmtPath } = candidate;

  if (!isAlive(stmtPath) || !stmtPath.isExpressionStatement()) {
    return false;
  }

  // 前面几轮回合可能改过 AST；重新确认绑定没有变化
  if (!isSameBinding(stmtPath.scope, name, binding)) {
    return false;
  }

  const elements = flattenSequenceExpression(stmtPath.node.expression);
  const elementIndex = elements.indexOf(candidate.element);

  if (elementIndex === -1) {
    return false;
  }

  const assignment = elements[elementIndex];

  if (!isSimpleAssignmentTo(assignment, name)) {
    return false;
  }

  const before = elements
    .slice(0, elementIndex)
    .map((element) => t.expressionStatement(element));

  const varDeclaration = t.variableDeclaration("var", [
    t.variableDeclarator(t.cloneNode(assignment.left), assignment.right),
  ]);

  const after = elements
    .slice(elementIndex + 1)
    .map((element) => t.expressionStatement(element));

  // 若赋值是这条语句的最后一个值，且语句处于脚本完成值位置，把它改成
  // `var x = ...` 会把可观察的完成值变成 undefined。
  if (after.length === 0 && isProgramCompletionPosition(stmtPath)) {
    return false;
  }

  replaceStatementWithStatements(stmtPath, [
    ...before,
    varDeclaration,
    ...after,
  ]);

  // 移除原来的空 declarator；声明语句若变空会在外层统一删除
  declPath.node.declarations.splice(index, 1);

  return true;
}
