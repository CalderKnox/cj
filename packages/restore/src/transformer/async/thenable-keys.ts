import type { Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { memberName, propertyKeyName, unwrapNode } from "./ast.js";

/** 标准 well-known Symbol 属性名；任意 Symbol.foo 可能被改写为 `then`。 */
const WELL_KNOWN_SYMBOL_PROPERTIES = new Set([
  "asyncDispose",
  "asyncIterator",
  "dispose",
  "hasInstance",
  "isConcatSpreadable",
  "iterator",
  "match",
  "matchAll",
  "replace",
  "search",
  "species",
  "split",
  "toPrimitive",
  "toStringTag",
  "unscopables",
]);

/** 计算键表达式是否静态为 Symbol（Symbol 键永远不会等于字符串 `then`）。 */
function isStaticSymbolKey(node: t.Node | null | undefined, scope: Scope) {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const object = unwrapNode(value.object);
    const property = memberName(value);

    return (
      t.isIdentifier(object, { name: "Symbol" }) &&
      !scope.getBinding("Symbol") &&
      property !== null &&
      WELL_KNOWN_SYMBOL_PROPERTIES.has(property)
    );
  }

  if (!t.isCallExpression(value) && !t.isOptionalCallExpression(value)) {
    return false;
  }

  const callee = unwrapNode(value.callee);

  if (t.isIdentifier(callee, { name: "Symbol" })) {
    return !scope.getBinding("Symbol");
  }

  return (
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    t.isIdentifier(callee.object, { name: "Symbol" }) &&
    memberName(callee) === "for" &&
    !scope.getBinding("Symbol")
  );
}

/** 对象字面量中可能命名为 `then` 的成员。 */
export type ObjectThenMember = t.ObjectProperty | t.ObjectMethod;

/** class 中可能命名为 `then` 的成员。 */
export type ClassThenMember = t.ClassMethod | t.ClassProperty;

/**
 * 对象 / class 成员键是否可能命名为 `then`：静态 `then` 或无法静态
 * 排除为 `then` 的动态计算键都按潜在 thenable 拒绝（Symbol 键除外）。
 */
export function isPotentialThenProperty(
  node: ObjectThenMember | ClassThenMember,
  scope: Scope
) {
  const key = propertyKeyName(node);

  if (key === "then") {
    return true;
  }

  if (!node.computed || key !== null) {
    return false;
  }

  return !isStaticSymbolKey(node.key, scope);
}
