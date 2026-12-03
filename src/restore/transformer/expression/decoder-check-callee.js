import { isScopeInside } from "../../../utils/scope.js";
import { SAFE_CALL_GLOBALS } from "./decoder-safety-constants.js";

/**
 * 调用 / new 的 callee 是否安全。
 *
 * MemberExpression callee 由 `decoder-check-member.js` 负责；其他本地表达式形式
 * 已通过自由引用检查，允许执行。这里只处理裸 Identifier：
 * - 本地函数 / 局部变量：要求位于候选函数作用域内；
 * - 未绑定全局：必须在确定性调用白名单内且未被改写。
 */
export function isSafeCallee(
  path,
  functionScope,
  taint,
  allowedBindings = null
) {
  const callee = path.get("callee");

  if (!callee?.node) {
    return true;
  }

  if (!callee.isIdentifier()) {
    return true;
  }

  const { name } = callee.node;
  const binding = callee.scope.getBinding(name);

  if (binding) {
    return (
      isScopeInside(binding.scope, functionScope) ||
      (allowedBindings?.has(binding) ?? false)
    );
  }

  return SAFE_CALL_GLOBALS.has(name) && !taint.tainted.has(name);
}
