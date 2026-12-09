import * as t from "@babel/types";

/**
 * 通用 AST 谓词。
 *
 * 这些判定不依赖任何 restore / insights 层状态，放在 `src/shared/` 作为
 * 单一实现，避免 inline / expression / analysis 各自复制结构相同的函数。
 */

/**
 * 返回表达式是否只由参数 / 原始字面量与纯算术运算组成。
 *
 * @param {import("@babel/traverse").NodePath} returnExpressionPath
 * @param {object[]} params
 * @returns {boolean}
 */
export function isArithmeticBody(returnExpressionPath, params) {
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
      // `delete a` 变成 `delete x` 后，在 strict 调用方中是语法错误。
      if (node.operator === "delete") {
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
      t.isBinaryExpression(node) ||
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

/**
 * 标识符是否处在写位置（赋值 / 更新 / delete / for-in-of 左侧）。
 *
 * @param {import("@babel/traverse").NodePath} path
 * @returns {boolean}
 */
export function isWritePosition(path) {
  const parent = path.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === path.node) {
    return true;
  }

  if (parent.isUpdateExpression() && parent.node.argument === path.node) {
    return true;
  }

  if (
    parent.isUnaryExpression({ operator: "delete" }) &&
    parent.node.argument === path.node
  ) {
    return true;
  }

  if (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === path.node
  ) {
    return true;
  }

  return false;
}
