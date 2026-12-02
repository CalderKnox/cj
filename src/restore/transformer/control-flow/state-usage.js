/**
 * 状态变量只能：
 * - 作为 switch discriminant 被读取；
 * - 作为允许的入口 / 转移赋值被写入。
 */
export function stateUsesAreContained(
  binding,
  discriminant,
  allowedAssignments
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
