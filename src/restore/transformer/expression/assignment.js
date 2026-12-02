import * as t from "@babel/types";

/** 判断节点是否是 `name = <expr>` 这一种最基础的赋值。 */
export function isSimpleAssignmentTo(node, name) {
  return (
    t.isAssignmentExpression(node) &&
    node.operator === "=" &&
    t.isIdentifier(node.left) &&
    node.left.name === name
  );
}
