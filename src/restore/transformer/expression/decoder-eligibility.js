import {
  collectGlobalMemberWrites,
  isGlobalObjectAliasRisk,
} from "../../../utils/globals.js";
import { isBindingInitializedBefore } from "../inline/binding-initialization.js";
import { getConstantArgumentNodes } from "../inline/constant-arguments.js";
import { isInsideWith } from "../inline/with-scope.js";
import { collectDecoderDependencies } from "./decoder-dependencies.js";
import { isSandboxSafeFunction } from "./decoder-safety.js";
import {
  buildBundledSandboxSource,
  buildSandboxSource,
} from "./decoder-source.js";
import { resolveDecoderFunction } from "./resolve-decoder.js";

/**
 * 判断一个 CallExpression 是否可以交给沙箱执行；可以则返回
 * `{ callPath, source }`。
 *
 * 组合了内联阶段的绑定 / 初始化 / 常量实参检查，以及沙箱阶段
 * 的自包含 / 纯函数检查。`getAnalysis` 是可选的惰性混合分析器：
 * 只有直接语法解析失败（别名被调、变量实参、常量池分派）时才创建，
 * 因此纯字面量调用的成本不变。
 *
 * @param {import("@babel/traverse").NodePath} callPath
 * @param {{ tainted: Set<string>, prototypeTainted: Set<string>, hasDirectEval: boolean }} taint
 * @param {number} maxSourceLength
 * @param {(() => object | null) | undefined} [getAnalysis]
 * @param {Set<string> | undefined} [memberWrites] 可选的共享全局成员写证据；
 *   缺省时从当前 Program 重新收集。
 * @returns {{ callPath: import("@babel/traverse").NodePath, source: string } | null}
 */
export function analyzeSandboxCall(
  callPath,
  taint,
  maxSourceLength,
  getAnalysis,
  memberWrites
) {
  if (isInsideWith(callPath)) {
    return null;
  }

  // 脚本顶层 `var` / 函数声明是全局对象属性；成员写可能改写被调或实参，
  // 因此与 `fold-hybrid-constants` 共用同一份“全局别名”证据。
  const writes =
    memberWrites ??
    collectGlobalMemberWrites(callPath.scope.getProgramParent().path);

  const calleePath = callPath.get("callee");

  if (isGlobalObjectAliasRisk(calleePath, writes)) {
    return null;
  }

  const resolved = resolveDecoderFunction(calleePath, getAnalysis);

  if (!resolved) {
    return null;
  }

  const { binding, functionPath, params } = resolved;

  if (isInsideWith(functionPath)) {
    return null;
  }

  // 常量池函数没有绑定初始化顺序概念；对象本身的可达性已由混合分析证明。
  if (binding && !isBindingInitializedBefore(binding, callPath)) {
    return null;
  }

  if (!isSandboxSafeFunction(functionPath, taint)) {
    // 自包含检查失败时，尝试收集同一文件里的纯 helper / 只读常量表闭包。
    const dependencies = collectDecoderDependencies(
      functionPath,
      binding,
      callPath.scope.getProgramParent().path,
      callPath,
      taint,
      writes
    );

    if (!dependencies || dependencies.declarations.length === 0) {
      return null;
    }

    if (
      !isSandboxSafeFunction(functionPath, taint, dependencies.bindings) ||
      !dependencies.functionPaths.every((helperPath) =>
        isSandboxSafeFunction(helperPath, taint, dependencies.bindings)
      )
    ) {
      return null;
    }

    resolved.dependencies = dependencies.declarations;
  }

  const argumentNodes = getConstantArgumentNodes(
    callPath,
    params,
    getAnalysis,
    (argumentPath) => isGlobalObjectAliasRisk(argumentPath, writes)
  );

  if (!argumentNodes) {
    return null;
  }

  const source = resolved.dependencies
    ? buildBundledSandboxSource(resolved, argumentNodes, resolved.dependencies)
    : buildSandboxSource(resolved, argumentNodes);

  if (!source || source.length > maxSourceLength) {
    return null;
  }

  return { callPath, source };
}
