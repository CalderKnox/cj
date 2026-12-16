import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { GLOBAL_MEMBER_WILDCARD } from "@cj/core/utils/globals.js";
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
    return allowArguments && isSafeArgumentsUsage(path);
  }

  // 全局 Math 只允许作为静态成员的直接接收者；别名（`var m = Math;
  // m.random()`）会绕过 Math.random 的非确定性检查。
  if (name === "Math" && !path.scope.getBinding(name)) {
    const parent = path.parentPath;

    if (!parent?.isMemberExpression() || parent.node.object !== path.node) {
      return false;
    }
  }

  const binding = path.scope.getBinding(name);

  if (binding) {
    return (
      isScopeInside(binding.scope, functionScope) ||
      (allowedBindings?.has(binding) ?? false)
    );
  }

  return (
    SAFE_GLOBALS.has(name) &&
    !taint.tainted.has(name) &&
    !taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
  );
}

/** arguments 仅允许本地读取/成员访问或保存到同函数局部变量；禁止作为调用实参、返回值等逃逸。 */
function isSafeArgumentsUsage(path: NodePath<t.Identifier>) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isMemberExpression() || parent.isOptionalMemberExpression()) {
    return parent.node.object === path.node;
  }

  if (parent.isVariableDeclarator()) {
    return (
      parent.node.init === path.node &&
      t.isIdentifier(parent.node.id) &&
      parent.node.id.name !== "arguments"
    );
  }

  if (parent.isAssignmentExpression()) {
    return (
      parent.node.right === path.node &&
      t.isIdentifier(parent.node.left) &&
      parent.node.left.name !== "arguments"
    );
  }

  return false;
}
