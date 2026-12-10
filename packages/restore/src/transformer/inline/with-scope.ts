import type { NodePath } from "@babel/traverse";

/** 内联点或函数定义位于 with 中时，动态作用域会让绑定分析不可靠。 */
export function isInsideWith(path: NodePath) {
  return Boolean(path.findParent((ancestor) => ancestor.isWithStatement()));
}
