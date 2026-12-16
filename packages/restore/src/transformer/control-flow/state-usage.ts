import type { Binding } from "@babel/traverse";
import type * as t from "@babel/types";

/**
 * 脚本顶层 `var` / 提升绑定同时是全局对象属性；改写会改变全局属性的存在性
 * 或值，无法由绑定级包含性分析观察到。
 */
export function isScriptGlobalVarBinding(binding: Binding | null | undefined) {
  if (!binding) {
    return false;
  }

  const scopePath = binding.scope?.path;

  if (!scopePath || !scopePath.isProgram()) {
    return false;
  }

  if (scopePath.node.sourceType === "module") {
    return false;
  }

  return binding.kind === "var" || binding.kind === "hoisted";
}

/** `const` 绑定的任何赋值在原程序都会抛出 TypeError，丢弃赋值会改变语义。 */
export function isReassignedConstBinding(binding: Binding | null | undefined) {
  return Boolean(
    binding && binding.kind === "const" && binding.constantViolations.length > 0
  );
}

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
