import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { staticKeyOf } from "./op-ast.js";

/** Resolves a Babel binding to the analysis-stable binding key. */
export interface BindingTable {
  readonly keyOf: (binding: Binding | null | undefined, name: string) => string;
}

/** Root name and stable binding identity for an access path. */
export interface RootSymbol {
  name: string;
  bindingKey: string | null;
}

type AnyNodePath = NodePath<t.Node | null>;

type AccessPathOf = (
  path: AnyNodePath | null | undefined,
  table: BindingTable
) => string | null;

/** 组合成员访问路径；动态下标记为 `[*]`。 */
export const accessPathOf: AccessPathOf = (path, table) => {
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
};

type RootSymbolOf = (
  path: AnyNodePath | null | undefined,
  table: BindingTable
) => RootSymbol;

/** 返回访问路径的根符号与绑定键。 */
export const rootSymbolOf: RootSymbolOf = (path, table) => {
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
};
