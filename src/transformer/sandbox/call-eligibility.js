import { isBindingInitializedBefore } from "../inline/binding-initialization.js";
import { getConstantArgumentNodes } from "../inline/constant-arguments.js";
import { resolveInlineFunction } from "../inline/resolve-function.js";
import { isInsideWith } from "../inline/with-scope.js";
import { isSandboxSafeFunction } from "./function-safety.js";
import { buildSandboxSource } from "./sandbox-source.js";

/**
 * 判断一个 CallExpression 是否可以交给沙箱执行；可以则返回
 * `{ callPath, source }`。
 *
 * 组合了内联阶段的绑定 / 初始化 / 常量实参检查，以及沙箱阶段
 * 的自包含 / 纯函数检查。
 */
export function analyzeSandboxCall(callPath, taint, maxSourceLength) {
  const calleePath = callPath.get("callee");
  if (!calleePath.isIdentifier()) return null;
  if (isInsideWith(callPath)) return null;

  const resolved = resolveInlineFunction(calleePath);
  if (!resolved) return null;

  const { binding, functionPath, params } = resolved;

  if (isInsideWith(functionPath)) return null;
  if (!isBindingInitializedBefore(binding, callPath)) return null;
  if (!isSandboxSafeFunction(functionPath, taint)) return null;

  const argumentNodes = getConstantArgumentNodes(callPath, params);
  if (!argumentNodes) return null;

  const source = buildSandboxSource(resolved, argumentNodes);
  if (!source || source.length > maxSourceLength) return null;

  return { callPath, source };
}
