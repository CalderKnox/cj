import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import {
  isGlobalObjectExpression,
  staticMemberName,
} from "@cj/core/utils/globals-dynamic-code.js";

/**
 * 原型链 / 全局访问器污染守卫。
 *
 * 包装形态的 TS helper 初始化器会读取 `this.__x`；若该读取可能命中
 * getter / 被改写的原型链，删除 helper 就会改变可观察副作用。直接成员
 * 写入由 `collectGlobalMemberWrites` 覆盖；这里补充原型链替换，以及经由
 * 别名 / `.call` / `.apply` / `.bind` 调用的反射 API。
 */

const PROTOTYPE_SINK_METHODS = new Set([
  "set",
  "assign",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
  "__defineGetter__",
  "__defineSetter__",
]);

const CALL_WRAPPER_METHODS = new Set(["call", "apply", "bind"]);

type ReflectionInvokerMethod = "apply" | "construct";
type ReflectionInvokerResolver = (
  name: string | null
) => ReflectionInvokerMethod | null;

const reflectionInvokerForName: ReflectionInvokerResolver = (name) =>
  name === "apply" || name === "construct" ? name : null;

type CallNode = t.CallExpression | t.OptionalCallExpression;
type CallArguments = CallNode["arguments"];

/** 是否存在会改变全局对象 `this` 原型链的写入（可能为 `this.__x` 注入 getter）。 */
export function hasGlobalPrototypeReplacement(
  programPath: NodePath<t.Program>,
  ignoredBodies: ReadonlySet<t.Node> = new Set()
) {
  let replaced = false;

  const visitAssignment = (path: NodePath<t.AssignmentExpression>) => {
    if (replaced || isInsideIgnoredBody(path, ignoredBodies)) {
      return;
    }

    for (const target of assignmentTargetNodes(path.node.left)) {
      if (isDangerousProtoWrite(target, path.scope)) {
        replaced = true;
        return;
      }
    }
  };

  const mark = () => {
    replaced = true;
  };

  const visitCall = (path: NodePath<CallNode>) => {
    if (replaced || isInsideIgnoredBody(path, ignoredBodies)) {
      return;
    }

    const { callee, arguments: args } = path.node;

    if (resolveReflectionInvoker(callee, path.scope)) {
      handleReflectionInvoker(args, path.scope, mark);
      return;
    }

    if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
      const method = staticMemberName(callee);

      if (method === null) {
        if (isReflectionNamespace(callee.object, path.scope)) {
          mark();
        }

        return;
      }

      if (CALL_WRAPPER_METHODS.has(method)) {
        if (resolveSinkMethod(callee.object, path.scope)) {
          mark();
        }

        return;
      }

      if (!PROTOTYPE_SINK_METHODS.has(method)) {
        return;
      }

      if (
        method === "defineProperty" ||
        method === "defineProperties" ||
        method === "__defineGetter__" ||
        method === "__defineSetter__"
      ) {
        return;
      }

      handlePrototypeSinkCall(method, args, path.scope, mark);
      return;
    }

    const aliasMethod = resolveSinkMethod(callee, path.scope);

    if (!aliasMethod) {
      return;
    }

    if (
      aliasMethod === "__defineGetter__" ||
      aliasMethod === "__defineSetter__"
    ) {
      mark();
      return;
    }

    if (
      aliasMethod === "defineProperty" ||
      aliasMethod === "defineProperties"
    ) {
      const target = args[0];

      if (
        target &&
        (t.isSpreadElement(target) ||
          isDangerousProtoObject(target, path.scope))
      ) {
        mark();
      }

      return;
    }

    handlePrototypeSinkCall(aliasMethod, args, path.scope, mark);
  };

  programPath.traverse({
    AssignmentExpression: visitAssignment,
    "CallExpression|OptionalCallExpression": visitCall,
  });

  return replaced;
}

function handlePrototypeSinkCall(
  method: string,
  args: CallArguments,
  scope: Scope,
  mark: () => void
) {
  const target = args[0];

  if (!target) {
    return;
  }

  if (t.isSpreadElement(target)) {
    mark();
    return;
  }

  if (!isDangerousProtoObject(target, scope)) {
    return;
  }

  if (method === "set") {
    if (hasStaticProtoKeyCall(args[1])) {
      mark();
    }

    return;
  }

  if (method === "setPrototypeOf") {
    mark();
    return;
  }

  // assign: 计算键 `__proto__` 的源对象会替换目标原型；无法静态证明安全的
  // 展开 / 非字面量来源也保守拒绝。
  for (const source of args.slice(1)) {
    if (t.isSpreadElement(source)) {
      mark();
      return;
    }

    if (t.isObjectExpression(source)) {
      if (hasUnsafeAssignSource(source)) {
        mark();
        return;
      }

      continue;
    }

    mark();
    return;
  }
}

/** 解析 `Reflect.apply` / `Reflect.construct` 及其静态别名。 */
function resolveReflectionInvoker(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen = new Set<Binding>()
): ReflectionInvokerMethod | null {
  if (!node || !scope) {
    return null;
  }

  if (t.isParenthesizedExpression(node)) {
    return resolveReflectionInvoker(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return resolveReflectionInvoker(node.expressions.at(-1), scope, seen);
  }

  if (t.isConditionalExpression(node)) {
    return (
      resolveReflectionInvoker(node.consequent, scope, seen) ??
      resolveReflectionInvoker(node.alternate, scope, seen)
    );
  }

  if (t.isLogicalExpression(node)) {
    return (
      resolveReflectionInvoker(node.left, scope, seen) ??
      resolveReflectionInvoker(node.right, scope, seen)
    );
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const invoker = reflectionInvokerForName(staticMemberName(node));

    return invoker && isReflectionNamespace(node.object, scope)
      ? invoker
      : null;
  }

  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    const { callee } = node;

    if (
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      staticMemberName(callee) === "bind"
    ) {
      return resolveReflectionInvoker(callee.object, scope, seen);
    }

    return null;
  }

  if (!t.isIdentifier(node)) {
    return null;
  }

  const binding = scope.getBinding(node.name);

  if (!binding || seen.has(binding)) {
    return null;
  }

  seen.add(binding);

  try {
    return reflectionInvokerFromBinding(binding, node.name, seen);
  } finally {
    seen.delete(binding);
  }
}

function reflectionInvokerFromBinding(
  binding: Binding,
  name: string,
  seen: Set<Binding>
) {
  const bindingPath = binding.path;

  if (!bindingPath?.isVariableDeclarator()) {
    return null;
  }

  const { id, init } = bindingPath.node;

  if (!init) {
    return null;
  }

  if (t.isIdentifier(id) && id.name === name) {
    const declared = resolveReflectionInvoker(init, bindingPath.scope, seen);

    if (declared) {
      return declared;
    }
  } else if (
    t.isObjectPattern(id) &&
    isReflectionNamespace(init, bindingPath.scope)
  ) {
    for (const property of id.properties) {
      if (!t.isObjectProperty(property) || property.computed) {
        continue;
      }

      const invoker = reflectionInvokerForName(
        staticMemberNameFromKey(property.key)
      );

      if (
        invoker &&
        Object.hasOwn(t.getBindingIdentifiers(property.value), name)
      ) {
        return invoker;
      }
    }
  }

  for (const violation of binding.constantViolations) {
    if (
      violation.isAssignmentExpression() &&
      t.isIdentifier(violation.node.left, { name })
    ) {
      const assigned = resolveReflectionInvoker(
        violation.node.right,
        violation.scope,
        seen
      );

      if (assigned) {
        return assigned;
      }
    }
  }

  return null;
}

/** `Reflect.apply` / `Reflect.construct` 的目标函数可能是反射写入方法。 */
function handleReflectionInvoker(
  args: CallArguments,
  scope: Scope,
  mark: () => void
) {
  const target = args[0];

  if (!target) {
    return;
  }

  if (!t.isExpression(target) || t.isSpreadElement(target)) {
    mark();
    return;
  }

  if (resolveSinkMethod(target, scope)) {
    mark();
    return;
  }

  if (!isProvablyNonSinkCallable(target, scope)) {
    mark();
  }
}

/** 目标函数是否可证明不是原型 / 全局写入方法（否则保守拒绝）。 */
function isProvablyNonSinkCallable(node: t.Expression, scope: Scope): boolean {
  if (t.isParenthesizedExpression(node)) {
    return isProvablyNonSinkCallable(node.expression, scope);
  }

  if (
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node) ||
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  ) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope.getBinding(node.name);

    if (!binding) {
      return true;
    }

    if (binding.path.isFunctionDeclaration()) {
      return true;
    }

    if (
      binding.path.isVariableDeclarator() &&
      t.isIdentifier(binding.path.node.id)
    ) {
      const init = binding.path.node.init;

      return Boolean(
        init &&
        binding.constant &&
        isProvablyNonSinkCallable(init, binding.path.scope)
      );
    }

    return false;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const name = staticMemberName(node);

    if (name === null) {
      return false;
    }

    return !PROTOTYPE_SINK_METHODS.has(name) && !CALL_WRAPPER_METHODS.has(name);
  }

  if (t.isConditionalExpression(node)) {
    return (
      isProvablyNonSinkCallable(node.consequent, scope) &&
      isProvablyNonSinkCallable(node.alternate, scope)
    );
  }

  if (t.isLogicalExpression(node)) {
    return (
      isProvablyNonSinkCallable(node.left, scope) &&
      isProvablyNonSinkCallable(node.right, scope)
    );
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return last ? isProvablyNonSinkCallable(last, scope) : false;
  }

  if (t.isAssignmentExpression(node)) {
    return isProvablyNonSinkCallable(node.right, scope);
  }

  if (t.isCallExpression(node)) {
    const callee = node.callee;

    return (
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      staticMemberName(callee) === "bind" &&
      t.isExpression(callee.object) &&
      isProvablyNonSinkCallable(callee.object, scope)
    );
  }

  return false;
}

function hasUnsafeAssignSource(node: t.ObjectExpression) {
  return node.properties.some((property) => {
    if (t.isObjectMethod(property) || !t.isObjectProperty(property)) {
      return true;
    }

    // 计算键可能写入任意属性（包括 helper 名）或替换目标原型。
    return property.computed;
  });
}

function staticMemberNameFromKey(key: t.Node) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  return null;
}

/** 计算属性名表达式是否静态指向 `Object` / `Reflect` 或其原型对象。 */
function isReflectionNamespace(node: t.Node, scope: Scope): boolean {
  if (t.isIdentifier(node)) {
    return (
      (node.name === "Object" || node.name === "Reflect") &&
      !scope.getBinding(node.name)
    );
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return (
      staticMemberName(node) === "prototype" &&
      isReflectionNamespace(node.object, scope)
    );
  }

  return false;
}

/** 解析经由常量别名引用的反射 / 原型写入方法名。 */
function resolveSinkMethod(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen = new Set<Binding>()
): string | null {
  if (!node || !scope) {
    return null;
  }

  if (t.isParenthesizedExpression(node)) {
    return resolveSinkMethod(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return resolveSinkMethod(node.expressions.at(-1), scope, seen);
  }

  if (t.isConditionalExpression(node)) {
    return (
      resolveSinkMethod(node.consequent, scope, seen) ??
      resolveSinkMethod(node.alternate, scope, seen)
    );
  }

  if (t.isLogicalExpression(node)) {
    return (
      resolveSinkMethod(node.left, scope, seen) ??
      resolveSinkMethod(node.right, scope, seen)
    );
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const name = staticMemberName(node);

    return name && PROTOTYPE_SINK_METHODS.has(name) ? name : null;
  }

  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    const { callee } = node;

    if (
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      staticMemberName(callee) === "bind"
    ) {
      return resolveSinkMethod(callee.object, scope, seen);
    }

    return null;
  }

  if (!t.isIdentifier(node)) {
    return null;
  }

  const binding = scope.getBinding(node.name);

  if (!binding || seen.has(binding)) {
    return null;
  }

  seen.add(binding);

  try {
    const declared = sinkMethodFromBinding(binding, node.name, seen);

    if (declared) {
      return declared;
    }

    for (const violation of binding.constantViolations) {
      if (
        violation.isAssignmentExpression() &&
        t.isIdentifier(violation.node.left, { name: node.name })
      ) {
        const assigned = resolveSinkMethod(
          violation.node.right,
          violation.scope,
          seen
        );

        if (assigned) {
          return assigned;
        }
      }
    }

    return null;
  } finally {
    seen.delete(binding);
  }
}

function sinkMethodFromBinding(
  binding: Binding,
  name: string,
  seen: Set<Binding>
) {
  const bindingPath = binding.path;

  if (!bindingPath?.isVariableDeclarator()) {
    return null;
  }

  const { id, init } = bindingPath.node;

  if (!init) {
    return null;
  }

  if (t.isIdentifier(id) && id.name === name) {
    return resolveSinkMethod(init, bindingPath.scope, seen);
  }

  if (!t.isObjectPattern(id)) {
    return null;
  }

  for (const property of id.properties) {
    if (!t.isObjectProperty(property) || property.computed) {
      continue;
    }

    const key = staticMemberNameFromKey(property.key);

    if (!key || !PROTOTYPE_SINK_METHODS.has(key)) {
      continue;
    }

    const identifiers = t.getBindingIdentifiers(property.value);

    if (Object.hasOwn(identifiers, name)) {
      return key;
    }
  }

  return null;
}

function isPlainLocalLiteral(node: t.Node) {
  return (
    t.isObjectExpression(node) ||
    t.isArrayExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node) ||
    t.isRegExpLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isTemplateLiteral(node)
  );
}

/**
 * 判断对象表达式是否可能指向全局对象、内建原型或其未知别名。
 *
 * 对无法静态证明为局部字面量的标识符 / 调用结果 / 成员表达式一律保守视为
 * 危险（helper 函数参数、helper 返回值、`Object.prototype` 别名等）。
 */
function isDangerousProtoObject(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen = new Set<Binding>()
): boolean {
  if (!node) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isDangerousProtoObject(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node)) {
    return isDangerousProtoObject(node.expressions.at(-1), scope, seen);
  }

  if (isGlobalObjectExpression(node, scope)) {
    return true;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    if (!binding || seen.has(binding) || !binding.constant) {
      return true;
    }

    const bindingPath = binding.path;

    if (!bindingPath?.isVariableDeclarator()) {
      return true;
    }

    const id = bindingPath.node.id;

    if (!t.isIdentifier(id) || id.name !== node.name) {
      return true;
    }

    const init = bindingPath.node.init;

    if (!init) {
      return false;
    }

    seen.add(binding);

    try {
      return isDangerousProtoObject(init, bindingPath.scope, seen);
    } finally {
      seen.delete(binding);
    }
  }

  return !isPlainLocalLiteral(node);
}

function isDangerousProtoWrite(node: t.Node | null | undefined, scope: Scope) {
  if (
    !node ||
    (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node))
  ) {
    return false;
  }

  if (staticMemberName(node) !== "__proto__") {
    return false;
  }

  return isDangerousProtoObject(node.object, scope);
}

/** 展开赋值目标中的解构模式，收集实际写入的成员 / 标识符节点。 */
function assignmentTargetNodes(node: t.Node | null | undefined) {
  const targets: t.Node[] = [];
  const stack = node ? [node] : [];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    if (t.isAssignmentPattern(current)) {
      stack.push(current.left);
      continue;
    }

    if (t.isRestElement(current)) {
      stack.push(current.argument);
      continue;
    }

    if (t.isArrayPattern(current)) {
      for (const element of current.elements) {
        if (element) {
          stack.push(element);
        }
      }

      continue;
    }

    if (t.isObjectPattern(current)) {
      for (const property of current.properties) {
        if (t.isRestElement(property)) {
          stack.push(property.argument);
        } else if (t.isObjectProperty(property)) {
          stack.push(property.value);
        }
      }

      continue;
    }

    targets.push(current);
  }

  return targets;
}

function hasStaticProtoKeyCall(node: t.Node | null | undefined) {
  if (!node) {
    return false;
  }

  if (t.isStringLiteral(node)) {
    return node.value === "__proto__";
  }

  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    const quasi = node.quasis[0];

    return (quasi?.value.cooked ?? quasi?.value.raw) === "__proto__";
  }

  return false;
}

function isInsideIgnoredBody(path: NodePath, bodies: ReadonlySet<t.Node>) {
  if (bodies.size === 0) {
    return false;
  }

  let current: NodePath | null = path;

  while (current?.node) {
    if (bodies.has(current.node)) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}
