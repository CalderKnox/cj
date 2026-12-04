import * as t from "@babel/types";

import { staticKeyOf } from "./op-ast.js";

/**
 * 绑定键与访问路径的唯一所有者。
 *
 * - `accessPathOf()` 组合成员访问：`name#bN.prop`、`this.m`、`global:document.cookie`，
 *   动态下标记为 `[*]`。
 * - `rootSymbolOf()` 返回访问路径的根符号与绑定键。
 *
 * 这些函数只读，不修改 AST；它们不决定“是否可删除”或“是否可达”。
 */

/**
 * @param {import("@babel/traverse").NodePath | null} path
 * @param {{ keyOf: (binding: object | null, name: string) => string }} table
 * @returns {string | null}
 */
export function accessPathOf(path, table) {
  if (!path?.node) {
    return null;
  }

  const { node } = path;

  if (t.isIdentifier(node)) {
    const binding = path.scope.getBinding(node.name);

    return binding
      ? `${node.name}#${table.keyOf(binding, node.name)}`
      : `global:${node.name}`;
  }

  if (t.isThisExpression(node)) {
    return "this";
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const base = accessPathOf(path.get("object"), table);

    if (!base) {
      return null;
    }

    const property = staticKeyOf(node.property, node.computed, "reference");

    return property == null ? `${base}[*]` : `${base}.${property}`;
  }

  return null;
}

/**
 * @param {import("@babel/traverse").NodePath | null} path
 * @param {{ keyOf: (binding: object | null, name: string) => string }} table
 * @returns {{ name: string, bindingKey: string | null }}
 */
export function rootSymbolOf(path, table) {
  let current = path;

  while (
    current?.isMemberExpression?.() ||
    current?.isOptionalMemberExpression?.()
  ) {
    current = current.get("object");
  }

  if (current?.isIdentifier?.()) {
    const { name } = current.node;
    const binding = current.scope.getBinding(name);

    return { name, bindingKey: table.keyOf(binding, name) };
  }

  if (current?.isThisExpression?.()) {
    return { name: "this", bindingKey: "this" };
  }

  return { name: "<unknown>", bindingKey: null };
}
