import * as t from "@babel/types";

/** 判断节点是否是 `name = <expr>` 这一种最基础的赋值。 */
export function isSimpleAssignmentTo(node: t.Node, name: string) {
  return (
    t.isAssignmentExpression(node) &&
    node.operator === "=" &&
    t.isIdentifier(node.left) &&
    node.left.name === name
  );
}

/** 判断节点是否是 `name = <expr>` 且右值本身不是链式赋值。 */
export function isUnchainedAssignmentTo(node: t.Node, name: string) {
  return (
    isSimpleAssignmentTo(node, name) &&
    t.isNode(node) &&
    t.isAssignmentExpression(node) &&
    !t.isAssignmentExpression(node.right)
  );
}
