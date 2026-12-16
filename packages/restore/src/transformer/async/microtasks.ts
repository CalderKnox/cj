import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { markSubtree, memberName, propertyKeyName, unwrapNode } from "./ast.js";
import type { AsyncChain } from "./chain.js";
import { GLOBAL_OBJECT_NAMES, LINK_NAMES } from "./constants.js";

/**
 * 拒绝程序中的任何其它 Promise / microtask 使用。
 *
 * `await` 改写与 `.then` 的结算 tick 数在链内可以对齐，但一旦程序中还有
 * 其它 microtask（另一条链、`queueMicrotask`、`async` 函数、其它
 * `Promise` 调用），日志 / 拒绝顺序就可能交错。这里选择静态拒绝，而不是
 * 依赖运行时差分兜底。
 *
 */
export function validateMicrotask(
  chain: AsyncChain,
  functionPath: NodePath<t.Function>
) {
  if (!chain.rootPath) {
    return "tick-sensitive";
  }

  const allowed = new Set<t.Node>();

  for (const link of chain.links) {
    allowed.add(link.callPath.node);
    allowed.add(link.memberPath.node);
  }

  markSubtree(allowed, chain.rootPath.node);

  const programPath = functionPath.findParent((path) => path.isProgram());
  const aliases = collectQueueMicrotaskAliases(programPath);
  let foreign: string | null = null;

  programPath?.traverse({
    AwaitExpression(_path) {
      foreign ??= "tick-sensitive";
    },
    Function(path) {
      if (path.node.async && path.node !== functionPath.node) {
        foreign ??= "tick-sensitive";
      }
    },
    NewExpression(path) {
      if (isUnshadowedPromiseExpression(path.node.callee, path.scope)) {
        foreign ??= "tick-sensitive";
      }
    },
    Identifier(path) {
      if (!path.isReferencedIdentifier()) {
        return;
      }

      if (path.node.name === "Promise" && !allowed.has(path.node)) {
        foreign ??= "tick-sensitive";
        return;
      }

      const binding = path.scope.getBinding(path.node.name);

      if (binding && aliases.bindings.has(binding)) {
        foreign ??= "tick-sensitive";
        return;
      }

      if (!binding && aliases.globalNames.has(path.node.name)) {
        foreign ??= "tick-sensitive";
      }
    },
    MemberExpression(path) {
      if (!foreign) {
        foreign = checkLinkMember(path.node, allowed);
      }
    },
    OptionalMemberExpression(path) {
      if (!foreign) {
        foreign = checkLinkMember(path.node, allowed);
      }
    },
    CallExpression(path) {
      if (!foreign) {
        foreign = checkForeignCall(path.node, path.scope, allowed, aliases);
      }
    },
    OptionalCallExpression(path) {
      if (!foreign) {
        foreign = checkForeignCall(path.node, path.scope, allowed, aliases);
      }
    },
  });

  return foreign;
}

function checkLinkMember(
  node: t.MemberExpression | t.OptionalMemberExpression,
  allowed: ReadonlySet<t.Node>
) {
  const name = memberName(node);

  if (name === null || !LINK_NAMES.has(name)) {
    return null;
  }

  return allowed.has(node) ? null : "tick-sensitive";
}

interface QueueMicrotaskAliases {
  bindings: Set<Binding>;
  globalNames: Set<string>;
}

interface AliasDefinition {
  binding: Binding | null;
  name: string | null;
  init: t.Node;
  scope: Scope;
}

/** 收集绑定到 `queueMicrotask`（含赋值、解构与复合表达式）的别名。 */
function collectQueueMicrotaskAliases(
  programPath: NodePath | null | undefined
) {
  const aliases: QueueMicrotaskAliases = {
    bindings: new Set(),
    globalNames: new Set(),
  };

  if (!programPath) {
    return aliases;
  }

  const definitions: AliasDefinition[] = [];

  programPath.traverse({
    VariableDeclarator(path) {
      const init = path.node.init;

      if (!init) {
        return;
      }

      if (t.isIdentifier(path.node.id)) {
        definitions.push({
          binding: path.scope.getBinding(path.node.id.name) ?? null,
          name: path.node.id.name,
          init,
          scope: path.scope,
        });

        return;
      }

      if (
        !t.isObjectPattern(path.node.id) ||
        !isUnshadowedGlobalObject(init, path.scope)
      ) {
        return;
      }

      collectGlobalObjectDestructuring(path.node.id, path.scope, aliases);
    },
    AssignmentExpression(path) {
      const right = path.node.right;

      if (isAliasAssignmentOperator(path.node.operator)) {
        collectAssignmentAliases(
          path.node.left,
          right,
          path.scope,
          definitions,
          aliases
        );
      }
    },
  });

  let changed = true;

  while (changed) {
    changed = false;

    for (const definition of definitions) {
      if (
        !isQueueMicrotaskExpression(definition.init, definition.scope, aliases)
      ) {
        continue;
      }

      if (definition.binding) {
        if (!aliases.bindings.has(definition.binding)) {
          aliases.bindings.add(definition.binding);
          changed = true;
        }

        continue;
      }

      if (definition.name && !aliases.globalNames.has(definition.name)) {
        aliases.globalNames.add(definition.name);
        changed = true;
      }
    }
  }

  return aliases;
}

function isAliasAssignmentOperator(operator: string) {
  return (
    operator === "=" ||
    operator === "??=" ||
    operator === "||=" ||
    operator === "&&="
  );
}

function collectAssignmentAliases(
  left: t.Node,
  right: t.Node,
  scope: Scope,
  definitions: AliasDefinition[],
  aliases: QueueMicrotaskAliases
) {
  if (t.isIdentifier(left)) {
    definitions.push({
      binding: scope.getBinding(left.name) ?? null,
      name: left.name,
      init: right,
      scope,
    });
    return;
  }

  if (t.isObjectPattern(left) && isUnshadowedGlobalObject(right, scope)) {
    collectGlobalObjectDestructuring(left, scope, aliases);
    return;
  }

  const target = unwrapNode(left);

  if (
    (t.isMemberExpression(target) || t.isOptionalMemberExpression(target)) &&
    isUnshadowedGlobalObject(target.object, scope)
  ) {
    const name = memberName(target);

    if (name) {
      definitions.push({
        binding: null,
        name,
        init: right,
        scope,
      });
    }
  }
}

function collectGlobalObjectDestructuring(
  pattern: t.ObjectPattern,
  scope: Scope,
  aliases: QueueMicrotaskAliases
) {
  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property) || !t.isIdentifier(property.value)) {
      continue;
    }

    const key = propertyKeyName(property);

    if (key !== "queueMicrotask") {
      continue;
    }

    const binding = scope.getBinding(property.value.name);

    if (binding) {
      aliases.bindings.add(binding);
    } else {
      aliases.globalNames.add(property.value.name);
    }
  }
}

function isQueueMicrotaskExpression(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: QueueMicrotaskAliases
): boolean {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (t.isIdentifier(value)) {
    return isQueueMicrotaskIdentifier(value, scope, aliases);
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      memberName(value) === "queueMicrotask" &&
      isUnshadowedGlobalObject(value.object, scope)
    );
  }

  if (t.isLogicalExpression(value)) {
    return (
      isQueueMicrotaskExpression(value.left, scope, aliases) ||
      isQueueMicrotaskExpression(value.right, scope, aliases)
    );
  }

  if (t.isConditionalExpression(value)) {
    return (
      isQueueMicrotaskExpression(value.consequent, scope, aliases) ||
      isQueueMicrotaskExpression(value.alternate, scope, aliases)
    );
  }

  if (t.isSequenceExpression(value)) {
    const last = value.expressions.at(-1);

    return isQueueMicrotaskExpression(last, scope, aliases);
  }

  if (t.isAssignmentExpression(value)) {
    return isQueueMicrotaskExpression(value.right, scope, aliases);
  }

  if (t.isCallExpression(value)) {
    const callee = unwrapNode(value.callee);

    return (
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      memberName(callee) === "bind" &&
      isQueueMicrotaskExpression(callee.object, scope, aliases)
    );
  }

  return false;
}

function isQueueMicrotaskIdentifier(
  value: t.Identifier,
  scope: Scope,
  aliases: QueueMicrotaskAliases
) {
  if (value.name === "queueMicrotask" && !scope.getBinding(value.name)) {
    return true;
  }

  const binding = scope.getBinding(value.name);

  if (binding) {
    return aliases.bindings.has(binding);
  }

  return aliases.globalNames.has(value.name);
}

function checkForeignCall(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  allowed: ReadonlySet<t.Node>,
  aliases: QueueMicrotaskAliases
) {
  if (allowed.has(node)) {
    return null;
  }

  const callee = unwrapNode(node.callee);

  if (t.isIdentifier(callee)) {
    if (isQueueMicrotaskIdentifier(callee, scope, aliases)) {
      return "tick-sensitive";
    }

    return null;
  }

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return null;
  }

  const name = memberName(callee);

  if (name === null) {
    return null;
  }

  if (LINK_NAMES.has(name)) {
    return "tick-sensitive";
  }

  if (
    name === "queueMicrotask" &&
    isUnshadowedGlobalObject(callee.object, scope)
  ) {
    return "tick-sensitive";
  }

  if (isUnshadowedPromiseMember(callee, scope)) {
    return "tick-sensitive";
  }

  return null;
}

function isUnshadowedPromiseExpression(
  node: t.Node | null | undefined,
  scope: Scope
) {
  const value = unwrapNode(node);

  if (t.isIdentifier(value)) {
    return value.name === "Promise" && !scope.getBinding("Promise");
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      memberName(value) === "Promise" &&
      isUnshadowedGlobalObject(value.object, scope)
    );
  }

  return false;
}

function isUnshadowedGlobalObject(
  node: t.Node | null | undefined,
  scope: Scope
) {
  const object = unwrapNode(node);

  return (
    t.isIdentifier(object) &&
    GLOBAL_OBJECT_NAMES.has(object.name) &&
    !scope.getBinding(object.name)
  );
}

function isUnshadowedPromiseMember(
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope
) {
  return isUnshadowedPromiseExpression(node.object, scope);
}
