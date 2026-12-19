import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalTaint,
  dynamicScopeReason,
  GLOBAL_MEMBER_WILDCARD,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";

import {
  collectWriteTargetNodes,
  containsIdentifier,
  containsNewTarget,
  containsSuper,
  containsThis,
  memberName,
  propertyKeyName,
  staticKeyName,
  unwrapNode,
  writesThenTarget,
} from "./ast.js";
import type { AsyncChain } from "./chain.js";
import {
  ASYNC_AWAIT_CHECKS,
  DEFINE_METHODS,
  HELPER_NAMES,
  LINK_NAMES,
  PROMISE_ARRAY_METHODS,
  PROMISE_ROOT_METHODS,
} from "./constants.js";
import {
  addAlias,
  collectGlobalObjectAliases,
  createAliasSet,
  hasAlias,
  isAliasingOperator,
  isGlobalObjectExpression,
} from "./global-aliases.js";
import type { AliasSet } from "./global-aliases.js";
import { dynamicCodeReason } from "./usage.js";

const CHECK = ASYNC_AWAIT_CHECKS;
const CALL_APPLY_BIND = new Set(["call", "apply", "bind"]);

/** 程序级守卫：dynamic scope / Promise 改写 / 自定义 thenable。 */
export function analyzeProgram(programPath: NodePath<t.Program>) {
  const taint = collectGlobalTaint(programPath);
  const globals = collectGlobalObjectAliases(programPath);
  const aliases = collectPromiseAliases(programPath, globals);

  return {
    dynamic:
      dynamicScopeReason(programPath) ??
      dynamicCodeReason(programPath, globals),
    promiseTampered: detectPromiseTampering(programPath, taint, aliases),
    customThenable: detectCustomThenable(programPath, aliases),
  };
}

/**
 * 检测 `Promise` / 静态方法 / 原型方法的改写。
 *
 * `collectGlobalTaint` 已覆盖 `Promise = ...`（含 `window.Promise = ...`）
 * 与 `X.prototype.then/catch/finally = ...`；静态方法（例如
 * `Promise.resolve = ...`）用显式目标分析，避免把普通局部变量赋值误判。
 *
 * @returns {string | null} 拒绝码
 */
function detectPromiseTampering(
  programPath: NodePath<t.Program>,
  taint: ReturnType<typeof collectGlobalTaint>,
  aliases: PromiseAliases
) {
  if (
    taint.tainted.has("Promise") ||
    taint.tainted.has(GLOBAL_MEMBER_WILDCARD)
  ) {
    return "promise-reassigned";
  }

  for (const method of LINK_NAMES) {
    if (isPrototypeTainted(taint, method)) {
      return "promise-prototype-rewritten";
    }
  }

  let found = null;

  programPath.traverse({
    AssignmentExpression(path) {
      found ??= classifyPromiseWriteTarget(path.node.left, path.scope, aliases);
    },
    UpdateExpression(path) {
      found ??= classifyPromiseWrite(path.node.argument, path.scope, aliases);
    },
    ForInStatement(path) {
      found ??= classifyPromiseWriteTarget(path.node.left, path.scope, aliases);
    },
    ForOfStatement(path) {
      found ??= classifyPromiseWriteTarget(path.node.left, path.scope, aliases);
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        found ??= classifyPromiseWrite(path.node.argument, path.scope, aliases);
      }
    },
    CallExpression(path) {
      found ??= classifyDefineCall(path.node, path.scope, aliases);
    },
    OptionalCallExpression(path) {
      found ??= classifyDefineCall(path.node, path.scope, aliases);
    },
  });

  return found;
}

/** 写入目标是 Promise 命名空间或 `Promise.prototype` 时返回拒绝码。 */
function classifyPromiseWrite(
  target: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
) {
  const kind = promiseTargetKind(target, scope, aliases);

  if (kind === null) {
    return null;
  }

  return kind === "prototype"
    ? "promise-prototype-rewritten"
    : "promise-static-rewritten";
}

/** 解构 / `for-in` / `for-of` 写入模式中的每个叶子目标都检查。 */
function classifyPromiseWriteTarget(
  target: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
) {
  for (const leaf of collectWriteTargetNodes(target)) {
    const reason = classifyPromiseWrite(leaf, scope, aliases);

    if (reason) {
      return reason;
    }
  }

  return null;
}

/**
 * `Object.defineProperty(Promise, ...)` / `Reflect.set(Promise.prototype, ...)`
 * 等 API 形式的改写。
 */
function classifyDefineCall(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  aliases: PromiseAliases
) {
  const callee = unwrapNode(node.callee);

  if (
    callee &&
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    memberName(callee) === null &&
    defineReceiverKind(callee.object, scope, aliases) !== null
  ) {
    return "promise-static-rewritten";
  }

  for (const invocation of resolveDefineInvocations(node, scope, aliases)) {
    if (invocation.args === null) {
      return "promise-static-rewritten";
    }

    const kind = promiseReferenceKind(invocation.args[0], scope, aliases);

    if (kind !== null) {
      return kind === "prototype"
        ? "promise-prototype-rewritten"
        : "promise-static-rewritten";
    }

    const result = globalPromiseWriteKey(
      invocation.method,
      invocation.args,
      scope,
      aliases
    );

    if (result) {
      return result;
    }
  }

  return null;
}

function applyArgumentList(node: t.Node | null | undefined) {
  const value = unwrapNode(node);

  if (!t.isArrayExpression(value)) {
    return null;
  }

  const args: t.Expression[] = [];

  for (const element of value.elements) {
    if (!element || !t.isExpression(element)) {
      return null;
    }

    args.push(element);
  }

  return args;
}

function resolveDefineInvocations(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  aliases: PromiseAliases
) {
  const callee = unwrapNode(node.callee);
  const direct = resolveDefineMethodOptions(callee, scope, aliases);

  if (direct.length > 0) {
    return direct.map((option) => ({
      method: option.method,
      args: node.arguments,
    }));
  }

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return [];
  }

  const accessor = memberName(callee);

  if (accessor === null || !CALL_APPLY_BIND.has(accessor)) {
    return [];
  }

  const underlying = resolveDefineMethodOptions(callee.object, scope, aliases);

  if (underlying.length === 0 || accessor === "bind") {
    return [];
  }

  if (accessor === "call") {
    const args = node.arguments.length > 0 ? node.arguments.slice(1) : [];

    return underlying.map((option) => ({ method: option.method, args }));
  }

  const args = applyArgumentList(node.arguments[1]);

  return underlying.map((option) => ({ method: option.method, args }));
}

/**
 * `Object.defineProperty(globalThis, "Promise", ...)` / `Reflect.set(window,
 * "Promise", ...)` 等以全局对象为目标、键为 `Promise` 的写入。
 */
function globalPromiseWriteKey(
  method: string,
  args: readonly (t.Node | null | undefined)[],
  scope: Scope,
  aliases: PromiseAliases
) {
  if (
    method !== "defineProperty" &&
    method !== "defineProperties" &&
    method !== "set" &&
    method !== "assign"
  ) {
    return null;
  }

  if (!isGlobalObjectExpression(args[0], scope, aliases.globals)) {
    return null;
  }

  if (method === "assign" || method === "defineProperties") {
    return writeBagDefinesPromise(args.slice(1)) ? "promise-reassigned" : null;
  }

  const name = staticKeyName(args[1]);

  // 动态键在运行时可能是 "Promise"，无法静态排除，按潜在写入拒绝。
  if (name === null) {
    return "promise-reassigned";
  }

  return name === "Promise" ? "promise-reassigned" : null;
}

/**
 * 对象字面量形式的源（`Object.assign` 实参 / `defineProperties` 描述符表）
 * 是否可能写入 `Promise`。未知形态或动态键 fail-closed。
 */
function writeBagDefinesPromise(
  sources: readonly (t.Node | null | undefined)[]
) {
  for (const source of sources) {
    const value = unwrapNode(source);

    if (!t.isObjectExpression(value)) {
      return true;
    }

    for (const property of value.properties) {
      if (t.isSpreadElement(property)) {
        return true;
      }

      if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) {
        return true;
      }

      const key = propertyKeyName(property);

      if (key === null || key === "Promise") {
        return true;
      }
    }
  }

  return false;
}

interface DefineMethodOption {
  receiver: "Object" | "Reflect" | "global";
  method: string;
}

interface DefineMethodAliasTable {
  bindings: Map<Binding, DefineMethodOption[]>;
  names: Map<string, DefineMethodOption[]>;
}

/** Promise 命名空间 / 原型 / 全局对象的静态别名集合。 */
interface PromiseAliases {
  globals: AliasSet;
  promises: AliasSet;
  prototypes: AliasSet;
  objects: AliasSet;
  reflects: AliasSet;
  defineMethods: DefineMethodAliasTable;
}

function addDefineMethodOptions(
  table: DefineMethodAliasTable,
  binding: Binding | null,
  name: string | null,
  incoming: readonly DefineMethodOption[]
) {
  const existing =
    binding === null
      ? name === null
        ? undefined
        : table.names.get(name)
      : table.bindings.get(binding);
  const options = existing ?? [];

  let changed = false;

  for (const option of incoming) {
    if (
      options.some(
        (current) =>
          current.receiver === option.receiver &&
          current.method === option.method
      )
    ) {
      continue;
    }

    options.push(option);
    changed = true;
  }

  if (!changed) {
    return false;
  }

  if (binding !== null) {
    table.bindings.set(binding, options);
  } else if (name !== null) {
    table.names.set(name, options);
  }

  return true;
}

function lookupDefineMethodOptions(
  identifier: t.Identifier,
  scope: Scope,
  aliases: PromiseAliases
) {
  const binding = scope.getBinding(identifier.name);

  if (binding) {
    return aliases.defineMethods.bindings.get(binding) ?? [];
  }

  return aliases.defineMethods.names.get(identifier.name) ?? [];
}

function mergeDefineMethodOptions(
  destination: DefineMethodOption[],
  source: readonly DefineMethodOption[]
) {
  for (const option of source) {
    if (
      !destination.some(
        (current) =>
          current.receiver === option.receiver &&
          current.method === option.method
      )
    ) {
      destination.push(option);
    }
  }
}

const resolveDefineMethodOptions: (
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
) => DefineMethodOption[] = (node, scope, aliases) => {
  const value = unwrapNode(node);

  if (!value) {
    return [];
  }

  if (t.isIdentifier(value)) {
    return [...lookupDefineMethodOptions(value, scope, aliases)];
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const method = memberName(value);

    if (method === null || !DEFINE_METHODS.has(method)) {
      return [];
    }

    const receiver = defineReceiverKind(value.object, scope, aliases);

    return receiver ? [{ receiver, method }] : [];
  }

  if (t.isLogicalExpression(value)) {
    const options: DefineMethodOption[] = [];
    mergeDefineMethodOptions(
      options,
      resolveDefineMethodOptions(value.left, scope, aliases)
    );
    mergeDefineMethodOptions(
      options,
      resolveDefineMethodOptions(value.right, scope, aliases)
    );

    return options;
  }

  if (t.isConditionalExpression(value)) {
    const options: DefineMethodOption[] = [];
    mergeDefineMethodOptions(
      options,
      resolveDefineMethodOptions(value.consequent, scope, aliases)
    );
    mergeDefineMethodOptions(
      options,
      resolveDefineMethodOptions(value.alternate, scope, aliases)
    );

    return options;
  }

  if (t.isSequenceExpression(value)) {
    return resolveDefineMethodOptions(value.expressions.at(-1), scope, aliases);
  }

  if (t.isAssignmentExpression(value)) {
    return resolveDefineMethodOptions(value.right, scope, aliases);
  }

  if (t.isCallExpression(value) || t.isOptionalCallExpression(value)) {
    const callee = unwrapNode(value.callee);

    if (
      callee &&
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      memberName(callee) === "bind"
    ) {
      return resolveDefineMethodOptions(callee.object, scope, aliases);
    }
  }

  return [];
};

interface PromiseAliasDefinition {
  binding: Binding | null;
  name: string | null;
  init: t.Node;
  scope: Scope;
  pattern?: t.ObjectPattern;
}

/** Promise 命名空间内的目标类别。 */
type PromiseTargetKind = "promise" | "prototype" | "member";

function collectPromiseAliasDefinition(
  target: t.Node,
  init: t.Node,
  scope: Scope,
  definitions: PromiseAliasDefinition[]
) {
  if (t.isIdentifier(target)) {
    definitions.push({
      binding: scope.getBinding(target.name) ?? null,
      name: target.name,
      init,
      scope,
    });

    return;
  }

  if (t.isObjectPattern(target)) {
    definitions.push({
      binding: null,
      name: null,
      init,
      scope,
      pattern: target,
    });
  }
}

function isNamedBuiltinExpression(
  node: t.Node | null | undefined,
  name: string,
  aliased: AliasSet,
  scope: Scope,
  globals: AliasSet
): boolean {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (t.isIdentifier(value)) {
    if (value.name === name) {
      return !scope.getBinding(name);
    }

    return hasAlias(value, scope, aliased);
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      memberName(value) === name &&
      isGlobalObjectExpression(value.object, scope, globals)
    );
  }

  if (t.isLogicalExpression(value)) {
    return (
      isNamedBuiltinExpression(value.left, name, aliased, scope, globals) ||
      isNamedBuiltinExpression(value.right, name, aliased, scope, globals)
    );
  }

  if (t.isConditionalExpression(value)) {
    return (
      isNamedBuiltinExpression(
        value.consequent,
        name,
        aliased,
        scope,
        globals
      ) ||
      isNamedBuiltinExpression(value.alternate, name, aliased, scope, globals)
    );
  }

  if (t.isSequenceExpression(value)) {
    return isNamedBuiltinExpression(
      value.expressions.at(-1),
      name,
      aliased,
      scope,
      globals
    );
  }

  if (t.isAssignmentExpression(value)) {
    return isNamedBuiltinExpression(value.right, name, aliased, scope, globals);
  }

  return false;
}

function isPromisePrototypeExpression(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
): boolean {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (t.isIdentifier(value)) {
    return hasAlias(value, scope, aliases.prototypes);
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    return (
      memberName(value) === "prototype" &&
      isNamedBuiltinExpression(
        value.object,
        "Promise",
        aliases.promises,
        scope,
        aliases.globals
      )
    );
  }

  if (t.isLogicalExpression(value)) {
    return (
      isPromisePrototypeExpression(value.left, scope, aliases) ||
      isPromisePrototypeExpression(value.right, scope, aliases)
    );
  }

  if (t.isConditionalExpression(value)) {
    return (
      isPromisePrototypeExpression(value.consequent, scope, aliases) ||
      isPromisePrototypeExpression(value.alternate, scope, aliases)
    );
  }

  if (t.isSequenceExpression(value)) {
    return isPromisePrototypeExpression(
      value.expressions.at(-1),
      scope,
      aliases
    );
  }

  if (t.isAssignmentExpression(value)) {
    return isPromisePrototypeExpression(value.right, scope, aliases);
  }

  return false;
}

function collectPatternAlias(
  pattern: t.ObjectPattern,
  scope: Scope,
  key: string,
  targetSet: AliasSet
) {
  let changed = false;

  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property) || propertyKeyName(property) !== key) {
      continue;
    }

    const value = t.isAssignmentPattern(property.value)
      ? property.value.left
      : property.value;

    if (!t.isIdentifier(value)) {
      continue;
    }

    if (addAlias(targetSet, scope.getBinding(value.name) ?? null, value.name)) {
      changed = true;
    }
  }

  return changed;
}

function applyPatternPromiseAlias(
  definition: PromiseAliasDefinition,
  aliases: PromiseAliases
) {
  const pattern = definition.pattern;

  if (!pattern) {
    return false;
  }

  let changed = false;

  if (
    isGlobalObjectExpression(definition.init, definition.scope, aliases.globals)
  ) {
    changed =
      collectPatternAlias(
        pattern,
        definition.scope,
        "Promise",
        aliases.promises
      ) || changed;
  } else if (
    isNamedBuiltinExpression(
      definition.init,
      "Promise",
      aliases.promises,
      definition.scope,
      aliases.globals
    )
  ) {
    changed =
      collectPatternAlias(
        pattern,
        definition.scope,
        "prototype",
        aliases.prototypes
      ) || changed;
  }

  const receiver = defineReceiverKind(
    definition.init,
    definition.scope,
    aliases
  );

  if (receiver === null) {
    return changed;
  }

  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property)) {
      continue;
    }

    const method = propertyKeyName(property);

    if (method === null || !DEFINE_METHODS.has(method)) {
      continue;
    }

    const value = t.isAssignmentPattern(property.value)
      ? property.value.left
      : property.value;

    if (!t.isIdentifier(value)) {
      continue;
    }

    if (
      addDefineMethodOptions(
        aliases.defineMethods,
        definition.scope.getBinding(value.name) ?? null,
        value.name,
        [{ receiver, method }]
      )
    ) {
      changed = true;
    }
  }

  return changed;
}

function applyPromiseAliasDefinition(
  definition: PromiseAliasDefinition,
  aliases: PromiseAliases
) {
  if (definition.pattern) {
    return applyPatternPromiseAlias(definition, aliases);
  }

  if (definition.name === null) {
    return false;
  }

  let changed = false;

  if (
    isNamedBuiltinExpression(
      definition.init,
      "Promise",
      aliases.promises,
      definition.scope,
      aliases.globals
    )
  ) {
    changed = addAlias(aliases.promises, definition.binding, definition.name);
  } else if (
    isPromisePrototypeExpression(definition.init, definition.scope, aliases)
  ) {
    changed = addAlias(aliases.prototypes, definition.binding, definition.name);
  } else if (
    isNamedBuiltinExpression(
      definition.init,
      "Object",
      aliases.objects,
      definition.scope,
      aliases.globals
    )
  ) {
    changed = addAlias(aliases.objects, definition.binding, definition.name);
  } else if (
    isNamedBuiltinExpression(
      definition.init,
      "Reflect",
      aliases.reflects,
      definition.scope,
      aliases.globals
    )
  ) {
    changed = addAlias(aliases.reflects, definition.binding, definition.name);
  }

  const methodOptions = resolveDefineMethodOptions(
    definition.init,
    definition.scope,
    aliases
  );

  if (
    methodOptions.length > 0 &&
    addDefineMethodOptions(
      aliases.defineMethods,
      definition.binding,
      definition.name,
      methodOptions
    )
  ) {
    changed = true;
  }

  return changed;
}

function collectPromiseAliases(
  programPath: NodePath<t.Program>,
  globals: AliasSet
) {
  const aliases: PromiseAliases = {
    globals,
    promises: createAliasSet(),
    prototypes: createAliasSet(),
    objects: createAliasSet(),
    reflects: createAliasSet(),
    defineMethods: {
      bindings: new Map(),
      names: new Map(),
    },
  };
  const definitions: PromiseAliasDefinition[] = [];

  programPath.traverse({
    VariableDeclarator(path) {
      if (!path.node.init) {
        return;
      }

      collectPromiseAliasDefinition(
        path.node.id,
        path.node.init,
        path.scope,
        definitions
      );
    },
    AssignmentExpression(path) {
      if (!isAliasingOperator(path.node.operator)) {
        return;
      }

      collectPromiseAliasDefinition(
        path.node.left,
        path.node.right,
        path.scope,
        definitions
      );
    },
  });

  let changed = true;

  while (changed) {
    changed = false;

    for (const definition of definitions) {
      if (applyPromiseAliasDefinition(definition, aliases)) {
        changed = true;
      }
    }
  }

  return aliases;
}

function defineReceiverKind(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
) {
  if (isGlobalObjectExpression(node, scope, aliases.globals)) {
    return "global";
  }

  if (
    isNamedBuiltinExpression(
      node,
      "Object",
      aliases.objects,
      scope,
      aliases.globals
    )
  ) {
    return "Object";
  }

  if (
    isNamedBuiltinExpression(
      node,
      "Reflect",
      aliases.reflects,
      scope,
      aliases.globals
    )
  ) {
    return "Reflect";
  }

  return null;
}

/** 引用表达式求值是否落在 Promise 命名空间 / 原型内。 */
function promiseReferenceKind(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
): PromiseTargetKind | null {
  const target = unwrapNode(node);

  if (!target) {
    return null;
  }

  if (t.isIdentifier(target)) {
    if (target.name === "Promise" && !scope.getBinding("Promise")) {
      return "promise";
    }

    if (hasAlias(target, scope, aliases.promises)) {
      return "promise";
    }

    if (hasAlias(target, scope, aliases.prototypes)) {
      return "prototype";
    }

    return null;
  }

  if (!t.isMemberExpression(target) && !t.isOptionalMemberExpression(target)) {
    return null;
  }

  const name = memberName(target);

  if (
    name === "Promise" &&
    isGlobalObjectExpression(target.object, scope, aliases.globals)
  ) {
    return "promise";
  }

  const objectKind = promiseReferenceKind(target.object, scope, aliases);

  if (objectKind === null) {
    if (
      name === null &&
      isGlobalObjectExpression(target.object, scope, aliases.globals)
    ) {
      return "promise";
    }

    return null;
  }

  if (objectKind === "prototype" || name === "prototype") {
    return "prototype";
  }

  if (name === null) {
    return objectKind === "promise" ? "promise" : "member";
  }

  return "member";
}

/** 写入目标表达式是否落在 Promise 命名空间内。 */
function promiseTargetKind(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: PromiseAliases
) {
  const target = unwrapNode(node);

  if (!target) {
    return null;
  }

  if (t.isIdentifier(target)) {
    if (target.name === "Promise" && !scope.getBinding("Promise")) {
      return "promise";
    }

    return null;
  }

  if (!t.isMemberExpression(target) && !t.isOptionalMemberExpression(target)) {
    return null;
  }

  return promiseReferenceKind(target, scope, aliases);
}

/** `Object?.defineProperty(target, "then", ...)` 一类的定义调用。 */
function isThenDefineCall(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  aliases: PromiseAliases
) {
  for (const invocation of resolveDefineInvocations(node, scope, aliases)) {
    if (invocation.args === null) {
      return true;
    }

    if (invocation.method !== "defineProperty" && invocation.method !== "set") {
      continue;
    }

    const key = staticKeyName(invocation.args[1]);

    if (key === null || key === "then") {
      return true;
    }
  }

  return false;
}

/** 计算键表达式是否静态为 Symbol（Symbol 键永远不会等于字符串 `then`）。 */
function isStaticSymbolKey(node: t.Node | null | undefined, scope: Scope) {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (t.isMemberExpression(value) || t.isOptionalMemberExpression(value)) {
    const object = unwrapNode(value.object);

    return (
      t.isIdentifier(object, { name: "Symbol" }) && !scope.getBinding("Symbol")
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

/**
 * 对象 / class 成员键是否可能命名为 `then`：静态 `then` 或无法静态
 * 排除为 `then` 的动态计算键都按潜在 thenable 拒绝（Symbol 键除外）。
 */
type ObjectThenMember = t.ObjectProperty | t.ObjectMethod;
type ClassThenMember = t.ClassMethod | t.ClassProperty;

function isPotentialThenProperty(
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

/** 检测自定义 thenable 定义（对象 / class / 写 `then` / defineProperty）。 */
function detectCustomThenable(
  programPath: NodePath<t.Program>,
  aliases: PromiseAliases
) {
  let found = false;

  programPath.traverse({
    ObjectProperty(path) {
      if (isPotentialThenProperty(path.node, path.scope)) {
        found = true;
      }
    },
    ObjectMethod(path) {
      if (isPotentialThenProperty(path.node, path.scope)) {
        found = true;
      }
    },
    ClassMethod(path) {
      if (isPotentialThenProperty(path.node, path.scope)) {
        found = true;
      }
    },
    ClassProperty(path) {
      if (isPotentialThenProperty(path.node, path.scope)) {
        found = true;
      }
    },
    AssignmentExpression(path) {
      if (writesThenTarget(path.node.left)) {
        found = true;
      }
    },
    ForInStatement(path) {
      if (writesThenTarget(path.node.left)) {
        found = true;
      }
    },
    ForOfStatement(path) {
      if (writesThenTarget(path.node.left)) {
        found = true;
      }
    },
    CallExpression(path) {
      if (isThenDefineCall(path.node, path.scope, aliases)) {
        found = true;
      }
    },
    OptionalCallExpression(path) {
      if (isThenDefineCall(path.node, path.scope, aliases)) {
        found = true;
      }
    },
  });

  return found;
}

/**
 * 根必须是未被遮蔽的 `Promise` 静态方法调用，实参是纯字面量。
 *
 * 只接受直接调用（不接受标识符根），避免把“函数被调用时该 promise 是否
 * 已初始化”的时序问题带进等价性证明。
 *
 * @returns {string | null} 拒绝码
 */
export function validateRoot(rootPath: NodePath | null | undefined) {
  if (!rootPath) {
    return "unproven-root";
  }

  const node = unwrapNode(rootPath.node);

  if (!t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    return "unproven-root";
  }

  const callee = unwrapNode(node.callee);

  if (!t.isMemberExpression(callee)) {
    return "unproven-root";
  }

  const method = memberName(callee);

  if (method === null || !PROMISE_ROOT_METHODS.has(method)) {
    return "unproven-root";
  }

  const object = unwrapNode(callee.object);

  if (!t.isIdentifier(object) || object.name !== "Promise") {
    return "unproven-root";
  }

  if (rootPath.scope.getBinding("Promise")) {
    return "promise-shadowed";
  }

  const args = node.arguments;

  if (PROMISE_ARRAY_METHODS.has(method)) {
    if (args.length !== 1) {
      return "unsafe-root-argument";
    }

    if (!isSafeArrayLiteral(args[0])) {
      return "unsafe-root-argument";
    }

    return null;
  }

  if (args.length > 1) {
    return "unsafe-root-argument";
  }

  if (args.length === 1 && !isSafeLiteral(args[0])) {
    return "unsafe-root-argument";
  }

  return null;
}

/** 求值不会抛错的字面量（含 `-1` / `void 0` / `!0` / 无插值模板）。 */
function isSafeLiteral(node: t.Node | null | undefined): boolean {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (
    t.isStringLiteral(value) ||
    t.isNumericLiteral(value) ||
    t.isBooleanLiteral(value) ||
    t.isNullLiteral(value) ||
    t.isBigIntLiteral(value)
  ) {
    return true;
  }

  if (t.isTemplateLiteral(value)) {
    return value.expressions.length === 0;
  }

  if (t.isUnaryExpression(value)) {
    if (!["+", "-", "!", "~", "void", "typeof"].includes(value.operator)) {
      return false;
    }

    // `+1n` synchronously throws TypeError during argument evaluation; the
    // async rewrite would instead convert it into a rejected promise.
    if (value.operator === "+" && producesBigInt(value.argument)) {
      return false;
    }

    return isSafeLiteral(value.argument);
  }

  return false;
}

/** 一元运算链是否可能产生 BigInt 值（`+bigint` 会同步抛错）。 */
function producesBigInt(node: t.Node | null | undefined): boolean {
  const value = unwrapNode(node);

  if (!value) {
    return false;
  }

  if (t.isBigIntLiteral(value)) {
    return true;
  }

  if (t.isUnaryExpression(value)) {
    if (["!", "void", "typeof"].includes(value.operator)) {
      return false;
    }

    return producesBigInt(value.argument);
  }

  return false;
}

function isSafeArrayLiteral(node: t.Node | null | undefined) {
  const value = unwrapNode(node);

  if (!t.isArrayExpression(value)) {
    return false;
  }

  return value.elements.every(
    (element) => element === null || isSafeLiteral(element)
  );
}

/** 链内部不允许 `this` / `arguments` / `new.target` / `super` / helper。 */
export function validateLexical(chain: AsyncChain) {
  for (const link of chain.links) {
    if (!link.callbackPath) {
      continue;
    }

    const callback = link.callbackPath;

    if (containsThis(callback)) {
      return { check: CHECK.thisStable, code: "this-sensitive" };
    }

    if (containsIdentifier(callback, "arguments")) {
      return { check: CHECK.lexicalBindings, code: "arguments" };
    }

    if (containsNewTarget(callback)) {
      return { check: CHECK.lexicalBindings, code: "new-target" };
    }

    if (containsSuper(callback)) {
      return { check: CHECK.lexicalBindings, code: "super" };
    }

    for (const helper of HELPER_NAMES) {
      if (containsIdentifier(callback, helper)) {
        return { check: CHECK.generatorInterop, code: "ts-helper-interop" };
      }
    }
  }

  return null;
}
