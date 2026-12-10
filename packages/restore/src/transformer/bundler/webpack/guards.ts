import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 路径是否位于另一个 NodePath（做节点身份比较，克隆安全）。 */
export function isDescendantPath(path: NodePath, ancestorPath: NodePath) {
  let current: NodePath | null = path;

  while (current) {
    if (current === ancestorPath || current.node === ancestorPath.node) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

/** factory 值的函数形态：函数表达式或箭头函数。 */
export function isFunctionNode(
  node: t.Node | null | undefined
): node is t.FunctionExpression | t.ArrowFunctionExpression {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

/**
 * 调用是否位于 owner 函数的立即执行路径上。
 *
 * 允许：owner body 直接语句中的普通表达式。拒绝：嵌套函数、条件 / 循环 /
 * switch / try / 逻辑短路，以及任何非 owner body 直接语句的调用。
 */
export function eagerCallRefusal(
  callPath: NodePath,
  ownerFunctionPath: NodePath<t.Function> | null | undefined
) {
  if (!ownerFunctionPath?.node) {
    return "call-deferred";
  }

  let current: NodePath | null = callPath;
  const ownerBody = ownerFunctionPath?.node?.body;

  while (current && current.node !== ownerFunctionPath.node) {
    const parent: NodePath | null = current.parentPath;

    if (!parent) {
      return "call-deferred";
    }

    if (parent.isFunction() && parent.node !== ownerFunctionPath.node) {
      return "call-deferred";
    }

    if (
      parent.isIfStatement() ||
      parent.isConditionalExpression() ||
      parent.isLogicalExpression() ||
      parent.isSwitchStatement() ||
      parent.isTryStatement() ||
      parent.isCatchClause() ||
      parent.isWhileStatement() ||
      parent.isDoWhileStatement() ||
      parent.isForStatement() ||
      parent.isForInStatement() ||
      parent.isForOfStatement()
    ) {
      return "call-deferred";
    }

    current = parent;
  }

  const statement = callPath.getStatementParent();

  if (!statement || statement.parentPath?.node !== ownerBody) {
    return "call-deferred";
  }

  return null;
}
