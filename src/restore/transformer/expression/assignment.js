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

/**
 * 判断节点是否是 `name = <expr>` 且右值本身不是链式赋值。
 *
 * 声明合并只应搬运单次赋值。把 `a = b = 1` 整体搬进 declarator 会得到
 * `var a = b = 1`，使链式赋值进入初始化器，绕过单一化 pass 对语句位置
 * 的链式赋值拆分；因此这类赋值必须留在语句位置先拆分。
 */
export function isUnchainedAssignmentTo(node, name) {
  return (
    isSimpleAssignmentTo(node, name) && !t.isAssignmentExpression(node.right)
  );
}
