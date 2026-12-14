import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

export { eagerCallRefusal } from "../factory-graph.js";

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
