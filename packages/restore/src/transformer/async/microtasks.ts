import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { collectReflectionAliases } from "../class/reflection-aliases.js";
import type { ReflectionAliases } from "../class/reflection-aliases.js";
import { memberName, propertyKeyName, unwrapNode } from "./ast.js";
import type { AsyncChain } from "./chain.js";
import { LINK_NAMES } from "./constants.js";
import {
  collectGlobalObjectAliases,
  createAliasSet,
  isAliasingOperator,
  isGlobalObjectExpression,
} from "./global-aliases.js";
import type { AliasSet } from "./global-aliases.js";
import { classifyGlobalReflectionRead, objectPatternSource } from "./usage.js";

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

  markRootChain(allowed, chain.rootPath.node);

  const programPath = functionPath.findParent((path) => path.isProgram());
  const aliases = collectQueueMicrotaskAliases(programPath);
  const reflectionAliases =
    programPath && programPath.isProgram()
      ? collectReflectionAliases(programPath)
      : collectReflectionAliases(null);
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
    ForOfStatement(path) {
      // 顶层模块 `for await` 没有 AwaitExpression，但同样驱动异步迭代 /
      // Promise 微任务，会与链的结算顺序交错。
      if (path.node.await) {
        foreign ??= "tick-sensitive";
      }
    },
    VariableDeclaration(path) {
      // `await using` 在作用域退出时异步等待 dispose，等价于额外的 await。
      if (isAwaitUsingDeclaration(path.node)) {
        foreign ??= "tick-sensitive";
      }
    },
    NewExpression(path) {
      if (
        isUnshadowedPromiseExpression(path.node.callee, path.scope, aliases)
      ) {
        foreign ??= "tick-sensitive";
      }
    },
    Identifier(path) {
      if (!path.isReferencedIdentifier()) {
        return;
      }

      if (
        path.node.name === "queueMicrotask" &&
        !path.scope.getBinding("queueMicrotask") &&
        !allowed.has(path.node)
      ) {
        foreign ??= "tick-sensitive";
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

      if (!foreign) {
        foreign = checkGlobalMember(path.node, path.scope, aliases);
      }
    },
    OptionalMemberExpression(path) {
      if (!foreign) {
        foreign = checkLinkMember(path.node, allowed);
      }

      if (!foreign) {
        foreign = checkGlobalMember(path.node, path.scope, aliases);
      }
    },
    CallExpression(path) {
      if (!foreign) {
        foreign = checkForeignCall(path.node, path.scope, allowed, aliases);
      }

      if (!foreign) {
        foreign = checkReflectionRead(path, aliases, reflectionAliases);
      }
    },
    OptionalCallExpression(path) {
      if (!foreign) {
        foreign = checkForeignCall(path.node, path.scope, allowed, aliases);
      }

      if (!foreign) {
        foreign = checkReflectionRead(path, aliases, reflectionAliases);
      }
    },
    ObjectPattern(path) {
      if (foreign) {
        return;
      }

      const source = objectPatternSource(path);

      if (
        !source ||
        !isGlobalObjectExpression(source, path.scope, aliases.globals)
      ) {
        return;
      }

      if (objectPatternTouchesMicrotask(path.node)) {
        foreign = "tick-sensitive";
      }
    },
  });

  return foreign;
}

function isAwaitUsingDeclaration(node: t.VariableDeclaration) {
  if (String(node.kind) === "await using") {
    return true;
  }

  return Reflect.get(node, "await") === true;
}

function markRootChain(allowed: Set<t.Node>, node: t.Node) {
  const current = unwrapNode(node);

  if (!current) {
    return;
  }

  allowed.add(current);

  if (t.isCallExpression(current) || t.isOptionalCallExpression(current)) {
    markRootChain(allowed, current.callee);
    return;
  }

  if (t.isMemberExpression(current) || t.isOptionalMemberExpression(current)) {
    markRootChain(allowed, current.object);
  }
}

function checkReflectionRead(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  aliases: QueueMicrotaskAliases,
  reflectionAliases: ReflectionAliases
) {
  const read = classifyGlobalReflectionRead(
    path,
    path.scope,
    aliases.globals,
    reflectionAliases
  );

  if (!read) {
    return null;
  }

  return read.key === null ||
    read.key === "Promise" ||
    read.key === "queueMicrotask"
    ? "tick-sensitive"
    : null;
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

function checkGlobalMember(
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope,
  aliases: QueueMicrotaskAliases
) {
  if (!isGlobalObjectExpression(node.object, scope, aliases.globals)) {
    return null;
  }

  const name = memberName(node);

  if (name === null) {
    return node.computed ? "tick-sensitive" : null;
  }

  return name === "Promise" || name === "queueMicrotask"
    ? "tick-sensitive"
    : null;
}
function objectPatternTouchesMicrotask(pattern: t.ObjectPattern) {
  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property)) {
      continue;
    }

    const key = propertyKeyName(property);

    if (key === "Promise" || key === "queueMicrotask") {
      return true;
    }

    if (key === null && property.computed) {
      return true;
    }
  }

  return false;
}

interface QueueMicrotaskAliases {
  bindings: Set<Binding>;
  globalNames: Set<string>;
  globals: AliasSet;
}

interface QueueAliasDefinition {
  binding: Binding | null;
  name: string | null;
  init: t.Node;
  scope: Scope;
  pattern?: t.ObjectPattern;
}

interface MemberAliasDefinition {
  object: t.Node;
  name: string;
  init: t.Node;
  scope: Scope;
}

function collectQueueAliasDefinition(
  target: t.Node,
  init: t.Node,
  scope: Scope,
  definitions: QueueAliasDefinition[]
) {
  if (t.isObjectPattern(target)) {
    definitions.push({
      binding: null,
      name: null,
      init,
      scope,
      pattern: target,
    });

    return;
  }

  if (t.isIdentifier(target)) {
    definitions.push({
      binding: scope.getBinding(target.name) ?? null,
      name: target.name,
      init,
      scope,
    });
  }
}

/** 收集绑定到 `queueMicrotask`（含赋值、解构与复合表达式）的别名。 */
function collectQueueMicrotaskAliases(
  programPath: NodePath | null | undefined
) {
  const aliases: QueueMicrotaskAliases = {
    bindings: new Set(),
    globalNames: new Set(),
    globals: createAliasSet(),
  };

  if (!programPath?.isProgram()) {
    return aliases;
  }

  aliases.globals = collectGlobalObjectAliases(programPath);

  const definitions: QueueAliasDefinition[] = [];
  const memberDefinitions: MemberAliasDefinition[] = [];

  programPath.traverse({
    VariableDeclarator(path) {
      if (path.node.init) {
        collectQueueAliasDefinition(
          path.node.id,
          path.node.init,
          path.scope,
          definitions
        );
      }
    },
    AssignmentExpression(path) {
      const { left, operator, right } = path.node;

      if (!isAliasingOperator(operator)) {
        return;
      }

      if (t.isIdentifier(left) || t.isObjectPattern(left)) {
        collectQueueAliasDefinition(left, right, path.scope, definitions);

        return;
      }

      const target = unwrapNode(left);

      if (
        (t.isMemberExpression(target) ||
          t.isOptionalMemberExpression(target)) &&
        memberName(target) !== null
      ) {
        const name = memberName(target);

        if (name) {
          memberDefinitions.push({
            object: target.object,
            name,
            init: right,
            scope: path.scope,
          });
        }
      }
    },
  });

  let changed = true;

  while (changed) {
    changed = false;

    for (const definition of definitions) {
      if (definition.pattern) {
        if (
          isGlobalObjectExpression(
            definition.init,
            definition.scope,
            aliases.globals
          ) &&
          collectGlobalObjectDestructuring(
            definition.pattern,
            definition.scope,
            aliases
          )
        ) {
          changed = true;
        }

        continue;
      }

      if (
        definition.name === null ||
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

      if (!aliases.globalNames.has(definition.name)) {
        aliases.globalNames.add(definition.name);
        changed = true;
      }
    }

    for (const definition of memberDefinitions) {
      if (
        !isGlobalObjectExpression(
          definition.object,
          definition.scope,
          aliases.globals
        ) ||
        !isQueueMicrotaskExpression(definition.init, definition.scope, aliases)
      ) {
        continue;
      }

      if (!aliases.globalNames.has(definition.name)) {
        aliases.globalNames.add(definition.name);
        changed = true;
      }
    }
  }

  return aliases;
}

function collectGlobalObjectDestructuring(
  pattern: t.ObjectPattern,
  scope: Scope,
  aliases: QueueMicrotaskAliases
) {
  let changed = false;

  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property)) {
      continue;
    }

    const value = t.isAssignmentPattern(property.value)
      ? property.value.left
      : property.value;

    if (!t.isIdentifier(value)) {
      continue;
    }

    if (propertyKeyName(property) !== "queueMicrotask") {
      continue;
    }

    const binding = scope.getBinding(value.name);

    if (binding) {
      if (!aliases.bindings.has(binding)) {
        aliases.bindings.add(binding);
        changed = true;
      }
    } else if (!aliases.globalNames.has(value.name)) {
      aliases.globalNames.add(value.name);
      changed = true;
    }
  }

  return changed;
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
      isGlobalObjectExpression(value.object, scope, aliases.globals)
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
    isGlobalObjectExpression(callee.object, scope, aliases.globals)
  ) {
    return "tick-sensitive";
  }

  if (isUnshadowedPromiseMember(callee, scope, aliases)) {
    return "tick-sensitive";
  }

  return null;
}

function isUnshadowedPromiseExpression(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: QueueMicrotaskAliases
) {
  const value = unwrapNode(node);

  if (t.isIdentifier(value)) {
    return value.name === "Promise" && !scope.getBinding("Promise");
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      memberName(value) === "Promise" &&
      isGlobalObjectExpression(value.object, scope, aliases.globals)
    );
  }

  return false;
}

function isUnshadowedPromiseMember(
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope,
  aliases: QueueMicrotaskAliases
) {
  return isUnshadowedPromiseExpression(node.object, scope, aliases);
}
