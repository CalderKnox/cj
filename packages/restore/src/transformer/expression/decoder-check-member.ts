import type { Binding, NodePath, Scope } from "@babel/traverse";
import type * as t from "@babel/types";
import {
  GLOBAL_MEMBER_WILDCARD,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";
import { isScopeInside } from "@cj/core/utils/scope.js";

import { getMemberChain } from "./decoder-member-chain.js";
import {
  FORBIDDEN_MEMBER_NAMES,
  SAFE_GLOBAL_OBJECTS,
} from "./decoder-safety-constants.js";
import type {
  AllowedDecodeBindings,
  DecoderTaint,
} from "./decoder-safety-constants.js";

/** 绑定值是否为函数 / 类对象（沿简单标识符别名追踪）。 */
export function isFunctionValueBinding(
  binding: Binding | null | undefined,
  seen = new Set<Binding>(),
  depth = 0
) {
  if (!binding || depth > 8 || seen.has(binding)) {
    return false;
  }

  seen.add(binding);
  const path = binding.path;

  if (
    path.isFunctionDeclaration() ||
    path.isFunctionExpression() ||
    path.isClassDeclaration() ||
    path.isClassExpression()
  ) {
    return true;
  }

  if (!path.isVariableDeclarator()) {
    return false;
  }

  const init = path.get("init");

  if (
    init?.isFunctionExpression() ||
    init?.isArrowFunctionExpression() ||
    init?.isClassExpression()
  ) {
    return true;
  }

  if (init?.isIdentifier()) {
    const target = init.scope.getBinding(init.node.name);

    return isFunctionValueBinding(target, seen, depth + 1);
  }

  return false;
}

/** 成员访问是否安全。 */
export function isSafeMember(
  path: NodePath<t.MemberExpression>,
  functionScope: Scope,
  taint: DecoderTaint,
  allowedBindings: AllowedDecodeBindings = null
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

      if (
        isFunctionValueBinding(binding) &&
        (chain.dynamic ||
          chain.names.some(
            (member) => member === "toString" || member === "valueOf"
          ))
      ) {
        return false;
      }

      return !chain.names.some((member) => isPrototypeTainted(taint, member));
    }

    if (
      !SAFE_GLOBAL_OBJECTS.has(name) ||
      taint.tainted.has(name) ||
      taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
    ) {
      return false;
    }

    if (chain.dynamic) {
      return false;
    }

    if (
      chain.names.some(
        (member) =>
          taint.tainted.has(member) || taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
      )
    ) {
      return false;
    }

    if (name === "Math" && chain.names.includes("random")) {
      return false;
    }

    return true;
  }

  return !chain.names.some((member) => isPrototypeTainted(taint, member));
}
