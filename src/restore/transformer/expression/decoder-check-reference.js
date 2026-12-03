import { isScopeInside } from "../../../utils/scope.js";
import { SAFE_GLOBALS } from "./decoder-safety-constants.js";

/**
 * 自由标识符是否安全：
 * - 必须在候选函数作用域内；
 * - 否则只能是未被改写的确定性全局标量 / 对象。
 */
export function isSafeReference(
  path,
  functionScope,
  taint,
  allowedBindings = null,
  allowArguments = false
) {
  const { name } = path.node;

  if (name === "arguments") {
    return allowArguments;
  }

  const binding = path.scope.getBinding(name);

  if (binding) {
    return (
      isScopeInside(binding.scope, functionScope) ||
      (allowedBindings?.has(binding) ?? false)
    );
  }

  return SAFE_GLOBALS.has(name) && !taint.tainted.has(name);
}
