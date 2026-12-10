import type { Binding } from "@babel/traverse";
import type * as t from "@babel/types";

/** 状态变量引用必须受限于 discriminants 与允许的赋值节点。 */
export function stateUsesAreContained(
  binding: Binding,
  discriminant: t.Node,
  allowedAssignments: ReadonlySet<t.Node>
) {
  for (const reference of binding.referencePaths) {
    if (reference.node !== discriminant) {
      return false;
    }
  }

  for (const violation of binding.constantViolations) {
    if (!allowedAssignments.has(violation.node)) {
      return false;
    }
  }

  return true;
}
