import { isScopeInside } from "../../../utils/scope.js";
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
export function isSafeWriteTarget(path, functionScope) {
  if (!path || !path.node) {
    return false;
  }

  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);

    return Boolean(binding) && isScopeInside(binding.scope, functionScope);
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

      return Boolean(binding) && isScopeInside(binding.scope, functionScope);
    }

    // 字面量 / new 表达式等本地值
    return true;
  }

  if (path.isObjectPattern()) {
    return path.get("properties").every((property) => {
      if (property.isRestElement()) {
        return isSafeWriteTarget(property.get("argument"), functionScope);
      }

      if (property.isObjectProperty()) {
        return isSafeWriteTarget(property.get("value"), functionScope);
      }

      return false;
    });
  }

  if (path.isArrayPattern()) {
    return path
      .get("elements")
      .every(
        (element) => !element?.node || isSafeWriteTarget(element, functionScope)
      );
  }

  if (path.isAssignmentPattern()) {
    return isSafeWriteTarget(path.get("left"), functionScope);
  }

  if (path.isRestElement()) {
    return isSafeWriteTarget(path.get("argument"), functionScope);
  }

  return false;
}
