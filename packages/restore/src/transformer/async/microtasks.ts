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

      if (binding && aliases.has(binding)) {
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
        foreign = checkForeignCall(path.node, path.scope, allowed);
      }
    },
    OptionalCallExpression(path) {
      if (!foreign) {
        foreign = checkForeignCall(path.node, path.scope, allowed);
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

/** 收集绑定到 `queueMicrotask`（含全局对象限定形式）的局部别名。 */
function collectQueueMicrotaskAliases(
  programPath: NodePath | null | undefined
) {
  const aliases = new Set<Binding>();

  programPath?.traverse({
    VariableDeclarator(path) {
      const init = path.node.init;

      if (!init) {
        return;
      }

      if (t.isIdentifier(path.node.id)) {
        if (!isQueueMicrotaskExpression(init, path.scope)) {
          return;
        }

        const binding = path.scope.getBinding(path.node.id.name);

        if (binding) {
          aliases.add(binding);
        }

        return;
      }

      if (
        !t.isObjectPattern(path.node.id) ||
        !isUnshadowedGlobalObject(init, path.scope)
      ) {
        return;
      }

      for (const property of path.node.id.properties) {
        if (!t.isObjectProperty(property) || !t.isIdentifier(property.value)) {
          continue;
        }

        const key = propertyKeyName(property);

        if (key !== "queueMicrotask") {
          continue;
        }

        const binding = path.scope.getBinding(property.value.name);

        if (binding) {
          aliases.add(binding);
        }
      }
    },
  });

  return aliases;
}

function isQueueMicrotaskExpression(
  node: t.Node | null | undefined,
  scope: Scope
) {
  const value = unwrapNode(node);

  if (t.isIdentifier(value)) {
    return value.name === "queueMicrotask" && !scope.getBinding(value.name);
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      memberName(value) === "queueMicrotask" &&
      isUnshadowedGlobalObject(value.object, scope)
    );
  }

  return false;
}

function checkForeignCall(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  allowed: ReadonlySet<t.Node>
) {
  if (allowed.has(node)) {
    return null;
  }

  const callee = unwrapNode(node.callee);

  if (t.isIdentifier(callee)) {
    if (callee.name === "queueMicrotask" && !scope.getBinding(callee.name)) {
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
