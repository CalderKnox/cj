import type { NodePath, Scope } from "@babel/traverse";
import type * as t from "@babel/types";
import { isScopeInside } from "@cj/core/utils/scope.js";

import { SAFE_GLOBALS } from "./decoder-safety-constants.js";
import type {
  AllowedDecodeBindings,
  DecoderTaint,
} from "./decoder-safety-constants.js";

/** 自由标识符是否安全。 */
export function isSafeReference(
  path: NodePath<t.Identifier>,
  functionScope: Scope,
  taint: DecoderTaint,
  allowedBindings: AllowedDecodeBindings = null,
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
