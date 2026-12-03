import { isPrototypeTainted } from "../../../utils/globals.js";
import { isScopeInside } from "../../../utils/scope.js";
import { getMemberChain } from "./decoder-member-chain.js";
import {
  FORBIDDEN_MEMBER_NAMES,
  SAFE_GLOBAL_OBJECTS,
} from "./decoder-safety-constants.js";

/**
 * 成员访问是否安全：
 * - 禁止 constructor / prototype / __proto__ 链；
 * - 外部绑定根直接拒绝；
 * - 未绑定全局根必须在白名单内且未被改写；
 * - 本地值上的方法名不能命中 prototype 污染；
 * - 全局对象上的动态属性访问无法静态验证，直接拒绝。
 */
export function isSafeMember(
  path,
  functionScope,
  taint,
  allowedBindings = null
) {
  const chain = getMemberChain(path);

  if (!chain) {
    return false;
  }

  for (const name of chain.names) {
    if (FORBIDDEN_MEMBER_NAMES.has(name)) {
      return false;
    }
  }

  const { root } = chain;

  if (root.isIdentifier()) {
    const { name } = root.node;
    const binding = root.scope.getBinding(name);

    if (binding) {
      if (
        !isScopeInside(binding.scope, functionScope) &&
        !(allowedBindings?.has(binding) ?? false)
      ) {
        return false;
      }

      return !chain.names.some((member) => isPrototypeTainted(taint, member));
    }

    if (!SAFE_GLOBAL_OBJECTS.has(name) || taint.tainted.has(name)) {
      return false;
    }

    if (chain.dynamic) {
      return false;
    }

    if (chain.names.some((member) => taint.tainted.has(member))) {
      return false;
    }

    if (name === "Math" && chain.names.includes("random")) {
      return false;
    }

    return true;
  }

  // 字面量 / new 表达式等本地值：只关心里原型方法污染
  return !chain.names.some((member) => isPrototypeTainted(taint, member));
}
