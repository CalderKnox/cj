import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { memberName, unwrapNode } from "./ast.js";
import { GLOBAL_OBJECT_NAMES } from "./constants.js";

/**
 * 共享的静态别名集合：把 `var x = globalThis` / `var P = Promise` 一类
 * 传递赋值解析成绑定或未声明全局名集合，用于 fail-closed 的篡改判定。
 */
export interface AliasSet {
  bindings: Set<Binding>;
  names: Set<string>;
}

/** 创建空别名集合。 */
export function createAliasSet() {
  return {
    bindings: new Set<Binding>(),
    names: new Set<string>(),
  };
}

/** 标识符是否属于给定别名集合。 */
export function hasAlias(
  identifier: t.Identifier,
  scope: Scope,
  aliases: AliasSet
) {
  const binding = scope.getBinding(identifier.name);

  if (binding) {
    return aliases.bindings.has(binding);
  }

  return aliases.names.has(identifier.name);
}

/** 把绑定或未声明全局名加入别名集合，返回是否发生变化。 */
export function addAlias(
  aliases: AliasSet,
  binding: Binding | null,
  name: string | null
) {
  if (binding) {
    if (aliases.bindings.has(binding)) {
      return false;
    }

    aliases.bindings.add(binding);

    return true;
  }

  if (!name || aliases.names.has(name)) {
    return false;
  }

  aliases.names.add(name);

  return true;
}

/** 赋值运算符是否可能把右值别名写入左值。 */
export function isAliasingOperator(operator: string) {
  return (
    operator === "=" ||
    operator === "||=" ||
    operator === "&&=" ||
    operator === "??="
  );
}

/** 表达式是否可能求值为未遮蔽的全局对象（含经局部别名传递）。 */
type IsGlobalObjectExpression = (
  node: t.Node | null | undefined,
  scope: Scope,
  globals: AliasSet
) => boolean;

/** 表达式是否可能求值为未遮蔽的全局对象（含经局部别名传递）。 */
export const isGlobalObjectExpression: IsGlobalObjectExpression = (
  node,
  scope,
  globals
) => {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  // 与 core `globals-alias-sources` 保持一致：无法区分函数内 `this` 时
  // 保守视为全局对象（顶层脚本的 `this` 也是全局对象，可作为别名来源）。
  if (t.isThisExpression(value)) {
    return true;
  }

  if (t.isIdentifier(value)) {
    if (GLOBAL_OBJECT_NAMES.has(value.name) && !scope.getBinding(value.name)) {
      return true;
    }

    return hasAlias(value, scope, globals);
  }

  if (t.isLogicalExpression(value)) {
    return (
      isGlobalObjectExpression(value.left, scope, globals) ||
      isGlobalObjectExpression(value.right, scope, globals)
    );
  }

  if (t.isConditionalExpression(value)) {
    return (
      isGlobalObjectExpression(value.consequent, scope, globals) ||
      isGlobalObjectExpression(value.alternate, scope, globals)
    );
  }

  if (t.isSequenceExpression(value)) {
    return isGlobalObjectExpression(value.expressions.at(-1), scope, globals);
  }

  if (t.isAssignmentExpression(value)) {
    return isGlobalObjectExpression(value.right, scope, globals);
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const name = memberName(value);

    return (
      name !== null &&
      GLOBAL_OBJECT_NAMES.has(name) &&
      isGlobalObjectExpression(value.object, scope, globals)
    );
  }

  return false;
};

interface GlobalAliasDefinition {
  binding: Binding | null;
  name: string;
  init: t.Node;
  scope: Scope;
}

/** 收集绑定到全局对象（`globalThis` / `window` / ...）的局部与全局别名。 */
export function collectGlobalObjectAliases(
  programPath: NodePath<t.Program> | null | undefined
) {
  const globals = createAliasSet();

  if (!programPath) {
    return globals;
  }

  const definitions: GlobalAliasDefinition[] = [];

  programPath.traverse({
    VariableDeclarator(path) {
      const { id, init } = path.node;

      if (!init || !t.isIdentifier(id)) {
        return;
      }

      definitions.push({
        binding: path.scope.getBinding(id.name) ?? null,
        name: id.name,
        init,
        scope: path.scope,
      });
    },
    AssignmentExpression(path) {
      const { left, operator, right } = path.node;

      if (!isAliasingOperator(operator) || !t.isIdentifier(left)) {
        return;
      }

      definitions.push({
        binding: path.scope.getBinding(left.name) ?? null,
        name: left.name,
        init: right,
        scope: path.scope,
      });
    },
  });

  let changed = true;

  while (changed) {
    changed = false;

    for (const definition of definitions) {
      if (
        !isGlobalObjectExpression(definition.init, definition.scope, globals)
      ) {
        continue;
      }

      if (addAlias(globals, definition.binding, definition.name)) {
        changed = true;
      }
    }
  }

  return globals;
}
