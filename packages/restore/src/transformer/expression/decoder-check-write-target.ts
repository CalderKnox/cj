import type { Binding, NodePath, Scope } from "@babel/traverse";
import { isScopeInside } from "@cj/core/utils/scope.js";

import { getMemberChain } from "./decoder-member-chain.js";
import { FORBIDDEN_MEMBER_NAMES } from "./decoder-safety-constants.js";

/**
 * 赋值 / update / delete 目标是否只影响候选函数内部状态。
 *
 * 只允许：
 * - 指向候选函数作用域内的标识符；
 * - 根对象是候选函数作用域内绑定的成员写入（局部数组 / 对象 mutation）；
 * - 由上述目标组成的解构模式。
 */
export function isSafeWriteTarget(
  path: NodePath | null | undefined,
  functionScope: Scope,
  writableBindings: ReadonlySet<Binding> | null = null,
  readOnlyBindings: ReadonlySet<Binding> | null = null
): boolean {
  if (!path || !path.node) {
    return false;
  }

  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);

    return isWritableBinding(
      binding,
      functionScope,
      writableBindings,
      readOnlyBindings
    );
  }

  if (path.isMemberExpression()) {
    const chain = getMemberChain(path);

    if (!chain) {
      return false;
    }

    if (chain.names.some((name) => FORBIDDEN_MEMBER_NAMES.has(name))) {
      return false;
    }

    const { root } = chain;

    if (root.isIdentifier()) {
      const binding = root.scope.getBinding(root.node.name);

      return isWritableBinding(
        binding,
        functionScope,
        writableBindings,
        readOnlyBindings
      );
    }

    // 字面量 / new 表达式等本地值
    return true;
  }

  if (path.isObjectPattern()) {
    return path.get("properties").every((property) => {
      if (property.isRestElement()) {
        return isSafeWriteTarget(
          property.get("argument"),
          functionScope,
          writableBindings,
          readOnlyBindings
        );
      }

      if (property.isObjectProperty()) {
        return isSafeWriteTarget(
          property.get("value"),
          functionScope,
          writableBindings,
          readOnlyBindings
        );
      }

      return false;
    });
  }

  if (path.isArrayPattern()) {
    return path
      .get("elements")
      .every(
        (element) =>
          !element?.node ||
          isSafeWriteTarget(
            element,
            functionScope,
            writableBindings,
            readOnlyBindings
          )
      );
  }

  if (path.isAssignmentPattern()) {
    return isSafeWriteTarget(
      path.get("left"),
      functionScope,
      writableBindings,
      readOnlyBindings
    );
  }

  if (path.isRestElement()) {
    return isSafeWriteTarget(
      path.get("argument"),
      functionScope,
      writableBindings,
      readOnlyBindings
    );
  }

  return false;
}

/**
 * 写入目标绑定是否安全：
 * - 函数内部绑定：允许；
 * - 闭包绑定：只有在 `writableBindings` 中且不在 `readOnlyBindings` 中才允许
 *   （重放前导可以旋转表；解码函数体不行）。
 */
function isWritableBinding(
  binding: Binding | null | undefined,
  functionScope: Scope,
  writableBindings: ReadonlySet<Binding> | null,
  readOnlyBindings: ReadonlySet<Binding> | null
) {
  if (!binding) {
    return false;
  }

  if (isScopeInside(binding.scope, functionScope)) {
    return true;
  }

  if (!(writableBindings?.has(binding) ?? false)) {
    return false;
  }

  return !(readOnlyBindings?.has(binding) ?? false);
}
