import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import {
  getStaticPropertyKey,
  resolveArrayLiteralProperty,
  resolveObjectLiteralProperty,
  resolveStringLiteralProperty,
} from "../expression/literal-lookup.js";
import { toLiteralNode } from "../expression/literal-node.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";

/**
 * 把替换后的表达式化简成可以直接回写的字面量：
 * - 能常量求值 → 字面量；
 * - 是字面量 / 常量表的成员读取 → 查表结果。
 *
 * 否则返回 null，调用方放弃内联，不留半成品。
 */
export function simplifyInlinedExpression(
  expression: t.Expression,
  functionScope: Scope,
  callPath: NodePath,
  options: { readonly memberWrites?: ReadonlySet<string> | null } = {}
) {
  const constant = evaluateConstant(expression);

  if (constant.ok) {
    const node = toLiteralNode(constant.value);

    if (node) {
      return node;
    }
  }

  if (!t.isMemberExpression(expression)) {
    return null;
  }

  const key = getStaticPropertyKey(expression);

  if (key == null) {
    return null;
  }

  const { object } = expression;

  if (t.isArrayExpression(object)) {
    return resolveArrayLiteralProperty(object, key);
  }

  if (t.isObjectExpression(object)) {
    return resolveObjectLiteralProperty(object, key);
  }

  if (t.isStringLiteral(object)) {
    return resolveStringLiteralProperty(object, key);
  }

  if (t.isIdentifier(object)) {
    const binding = functionScope.getBinding(object.name);

    if (!binding) {
      return null;
    }

    if (callPath.scope.getBinding(object.name) !== binding) {
      return null;
    }

    const table = safeLiteralTableForBinding(binding, {
      memberWrites: options.memberWrites,
    });

    return table ? table.resolve(key) : null;
  }

  return null;
}
