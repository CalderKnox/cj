import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 返回表达式是否只由参数 / 原始字面量与纯算术运算组成。 */
export function isArithmeticBody(
  returnExpressionPath: NodePath<t.Expression>,
  params: readonly t.Identifier[]
) {
  const names = new Set(params.map((param) => param.name));
  let ok = true;

  // traverseFast 包含根节点，避免裸 `return a` / `return a + 1` 漏检。
  t.traverseFast(returnExpressionPath.node, (node) => {
    if (!ok) {
      return;
    }

    if (t.isIdentifier(node)) {
      if (!names.has(node.name)) {
        ok = false;
      }

      return;
    }

    if (t.isUnaryExpression(node)) {
      if (node.operator === "delete") {
        ok = false;
      }

      return;
    }

    if (t.isBinaryExpression(node)) {
      if (node.operator === "in" || node.operator === "instanceof") {
        ok = false;
      }

      return;
    }

    if (
      t.isStringLiteral(node) ||
      t.isNumericLiteral(node) ||
      t.isBooleanLiteral(node) ||
      t.isNullLiteral(node) ||
      t.isBigIntLiteral(node) ||
      t.isTemplateLiteral(node) ||
      t.isTemplateElement(node) ||
      t.isParenthesizedExpression(node) ||
      t.isLogicalExpression(node) ||
      t.isConditionalExpression(node) ||
      t.isSequenceExpression(node)
    ) {
      return;
    }

    ok = false;
  });

  return ok;
}

/** 标识符是否处在写位置（赋值 / 更新 / delete / for-in-of 左侧，含解构目标内部）。 */
export function isWritePosition(path: NodePath) {
  let current = path;
  let parent = path.parentPath;

  while (parent?.node) {
    if (parent.isParenthesizedExpression()) {
      current = parent;
      parent = parent.parentPath;
      continue;
    }

    if (parent.isObjectProperty()) {
      if (parent.node.value !== current.node) {
        return false;
      }

      current = parent;
      parent = parent.parentPath;
      continue;
    }

    if (parent.isObjectPattern() || parent.isArrayPattern()) {
      current = parent;
      parent = parent.parentPath;
      continue;
    }

    if (parent.isAssignmentPattern()) {
      if (parent.node.left !== current.node) {
        return false;
      }

      current = parent;
      parent = parent.parentPath;
      continue;
    }

    if (parent.isRestElement()) {
      if (parent.node.argument !== current.node) {
        return false;
      }

      current = parent;
      parent = parent.parentPath;
      continue;
    }

    break;
  }

  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === current.node) {
    return true;
  }

  if (parent.isUpdateExpression() && parent.node.argument === current.node) {
    return true;
  }

  if (
    parent.isUnaryExpression({ operator: "delete" }) &&
    parent.node.argument === current.node
  ) {
    return true;
  }

  return (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === current.node
  );
}
