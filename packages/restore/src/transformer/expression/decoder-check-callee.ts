import type { NodePath, Scope } from "@babel/traverse";
import type * as t from "@babel/types";
import { GLOBAL_MEMBER_WILDCARD } from "@cj/core/utils/globals.js";
import { isScopeInside } from "@cj/core/utils/scope.js";

import { SAFE_CALL_GLOBALS } from "./decoder-safety-constants.js";
import type {
  AllowedDecodeBindings,
  DecoderTaint,
} from "./decoder-safety-constants.js";

/** 调用 / new 的裸 Identifier callee 是否安全。 */
export function isSafeCallee(
  path: NodePath<t.CallExpression | t.NewExpression>,
  functionScope: Scope,
  taint: DecoderTaint,
  allowedBindings: AllowedDecodeBindings = null
) {
  const callee = path.get("callee");

  if (!callee?.node || !callee.isIdentifier()) {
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

  return (
    SAFE_CALL_GLOBALS.has(name) &&
    !taint.tainted.has(name) &&
    !taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
  );
}
