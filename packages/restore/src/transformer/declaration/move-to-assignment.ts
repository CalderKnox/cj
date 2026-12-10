import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";
import { isSameBinding } from "@cj/core/utils/scope.js";

import {
  flattenSequenceExpression,
  isUnchainedAssignmentTo,
} from "../expression/index.js";
import { isProgramCompletionPosition } from "../statement/completion-value.js";
import {
  isInEffectiveDirectivePrologue,
  isInEffectiveDirectivePrologueIgnoring,
  isStringLiteralExpression,
  removalPromotesDirective,
  replaceStatementWithStatements,
} from "../statement/index.js";
import type { AssignmentCandidate } from "./collect-candidates.js";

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
  declPath: NodePath<t.VariableDeclaration>,
  index: number,
  name: string,
  binding: Binding,
  candidate: AssignmentCandidate
) {
  const { stmtPath } = candidate;

  if (!isAlive(stmtPath) || !stmtPath.isExpressionStatement()) {
    return false;
  }

  // 前面几轮回合可能改过 AST；重新确认绑定没有变化
  if (!isSameBinding(stmtPath.scope, name, binding)) {
    return false;
  }

  const elements: t.Expression[] = flattenSequenceExpression(
    stmtPath.node.expression
  );
  const elementIndex = elements.indexOf(candidate.element);

  if (elementIndex === -1) {
    return false;
  }

  const assignment = elements[elementIndex];

  if (
    !assignment ||
    !t.isAssignmentExpression(assignment) ||
    !t.isIdentifier(assignment.left) ||
    !isUnchainedAssignmentTo(assignment, name)
  ) {
    return false;
  }

  // 原语句位于函数体 / Program 开头的 directive prologue 时，把首个
  // 元素原样放成独立语句可能让它变成真正的 directive（改变严格模式）。
  //
  // 声明语句若会在下移后整体删除，还要模拟“删除后”的语句列表：删除
  // 本身可能把紧邻的字符串语句提升到 prologue 开头。
  const removesDeclarationStatement = declPath.node.declarations.length === 1;

  const sameStatementList =
    removesDeclarationStatement && declPath.parentPath === stmtPath.parentPath;

  if (removesDeclarationStatement && removalPromotesDirective(declPath)) {
    return false;
  }

  if (
    elementIndex > 0 &&
    isStringLiteralExpression(elements[0]) &&
    (sameStatementList
      ? isInEffectiveDirectivePrologueIgnoring(stmtPath, declPath.node)
      : isInEffectiveDirectivePrologue(stmtPath.get("expression")))
  ) {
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
