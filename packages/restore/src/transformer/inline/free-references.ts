import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalMemberWrites } from "@cj/core/utils/globals.js";

import { isScriptGlobalAliasWritten } from "../analysis/indirect-shared.js";
import { isBindingInitializedBefore } from "./binding-initialization.js";
import {
  collectInlineDynamicScope,
  inlineDynamicScopeReason,
  programPathOf,
} from "./program-facts.js";
import type { InlineDynamicScope } from "./program-facts.js";

/**
 * 校验返回表达式中所有自由引用：
 * - 参数引用将被替换；
 * - 外部绑定必须 constant（纯 call-through 除外），且在调用点解析到同一个
 *   Binding（防捕获）；
 * - 若引用了全局，调用点不能存在同名本地绑定；
 * - 递归引用自己的函数绑定直接拒绝；
 * - 外部绑定必须能证明在调用点之前已经初始化。
 *
 * 纯 call-through 的引用会被原样重新发射（求值时刻不变），因此
 * `allowNonConstantReferences` 可跳过 constant 要求；仍要求调用点解析到
 * 同一 Binding 且已初始化。
 */
export function validateFreeReferences(
  returnExpressionPath: NodePath<t.Expression>,
  paramBindings: ReadonlySet<Binding>,
  functionBinding: Binding | null | undefined,
  callPath: NodePath,
  options: {
    allowNonConstantReferences?: boolean;
    memberWrites?: ReadonlySet<string>;
    dynamicScope?: InlineDynamicScope;
  } = {}
) {
  let valid = true;
  const allowNonConstant = options.allowNonConstantReferences === true;
  const programPath = programPathOf(callPath);
  const dynamicScope =
    options.dynamicScope ??
    (programPath ? collectInlineDynamicScope(programPath) : null);

  if (!dynamicScope || inlineDynamicScopeReason(dynamicScope)) {
    return false;
  }

  const memberWrites =
    options.memberWrites ??
    (programPath ? collectGlobalMemberWrites(programPath) : null);

  if (!memberWrites) {
    return false;
  }

  const checkIdentifier = (path: NodePath) => {
    if (!valid) {
      return;
    }

    const node = path.node;

    if (!t.isIdentifier(node) && !t.isJSXIdentifier(node)) {
      return;
    }

    const { name } = node;

    if (name === "arguments") {
      valid = false;

      return;
    }

    const binding = path.scope.getBinding(name);

    if (binding && paramBindings.has(binding)) {
      return;
    } // 将被参数替换

    if (binding && binding === functionBinding) {
      valid = false; // 递归

      return;
    }

    if (binding) {
      if (!allowNonConstant && !binding.constant) {
        valid = false;

        return;
      }

      // 脚本顶层 var / 函数声明是全局对象属性，可能被 `globalThis.x = ...`
      // 改写；内联折叠会绕过该写入并读到旧值。
      if (isScriptGlobalAliasWritten(binding, memberWrites)) {
        valid = false;

        return;
      }

      if (callPath.scope.getBinding(name) !== binding) {
        valid = false; // 调用点会被不同绑定捕获

        return;
      }

      if (!isBindingInitializedBefore(binding, callPath)) {
        valid = false; // 绑定在内联位置可能仍处于 TDZ / 尚未赋值
      }

      return;
    }

    // 全局引用：调用点不能有同名本地绑定，否则内联后会被捕获
    if (callPath.scope.getBinding(name)) {
      valid = false;
    }
  };

  // path.traverse 不访问根节点；裸 `return x` 必须单独检查。
  if (t.isIdentifier(returnExpressionPath.node)) {
    checkIdentifier(returnExpressionPath);
  }

  returnExpressionPath.traverse({
    ReferencedIdentifier: checkIdentifier,
  });

  return valid;
}
