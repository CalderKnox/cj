import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalTaint,
  dynamicScopeReason,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";

import {
  containsIdentifier,
  containsNewTarget,
  containsSuper,
  containsThis,
  memberName,
  propertyKeyName,
  unwrapNode,
} from "./ast.js";
import type { AsyncChain } from "./chain.js";
import {
  ASYNC_AWAIT_CHECKS,
  DEFINE_METHODS,
  DEFINE_RECEIVERS,
  GLOBAL_OBJECT_NAMES,
  HELPER_NAMES,
  LINK_NAMES,
  PROMISE_ARRAY_METHODS,
  PROMISE_ROOT_METHODS,
} from "./constants.js";

const CHECK = ASYNC_AWAIT_CHECKS;

/** 程序级守卫：dynamic scope / Promise 改写 / 自定义 thenable。 */
export function analyzeProgram(programPath: NodePath<t.Program>) {
  const taint = collectGlobalTaint(programPath);

  return {
    dynamic: dynamicScopeReason(programPath),
    promiseTampered: detectPromiseTampering(programPath, taint),
    customThenable: detectCustomThenable(programPath),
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
  taint: ReturnType<typeof collectGlobalTaint>
) {
  if (taint.tainted.has("Promise")) {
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
      found ??= classifyPromiseWrite(path.node.left, path.scope);
    },
    UpdateExpression(path) {
      found ??= classifyPromiseWrite(path.node.argument, path.scope);
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        found ??= classifyPromiseWrite(path.node.argument, path.scope);
      }
    },
    CallExpression(path) {
      found ??= classifyDefineCall(path.node, path.scope);
    },
    OptionalCallExpression(path) {
      found ??= classifyDefineCall(path.node, path.scope);
    },
  });

  return found;
}

/** 写入目标是 Promise 命名空间或 `Promise.prototype` 时返回拒绝码。 */
function classifyPromiseWrite(target: t.Node | null | undefined, scope: Scope) {
  const kind = promiseTargetKind(target, scope);

  if (kind === null) {
    return null;
  }

  return kind === "prototype"
    ? "promise-prototype-rewritten"
    : "promise-static-rewritten";
}

/**
 * `Object.defineProperty(Promise, ...)` / `Reflect.set(Promise.prototype, ...)`
 * 等 API 形式的改写。
 */
function classifyDefineCall(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope
) {
  const callee = unwrapNode(node.callee);

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return null;
  }

  const method = memberName(callee);

  if (method === null || !DEFINE_METHODS.has(method)) {
    return null;
  }

  const object = unwrapNode(callee.object);

  if (!t.isIdentifier(object)) {
    return null;
  }

  if (!DEFINE_RECEIVERS.has(object.name)) {
    return null;
  }

  if (scope.getBinding(object.name)) {
    return null;
  }

  const target = node.arguments[0];
  const kind = promiseTargetKind(target, scope);

  if (kind !== null) {
    return kind === "prototype"
      ? "promise-prototype-rewritten"
      : "promise-static-rewritten";
  }

  return globalPromiseWriteKey(method, node, scope);
}

/**
 * `Object.defineProperty(globalThis, "Promise", ...)` / `Reflect.set(window,
 * "Promise", ...)` 等以全局对象为目标、键为 `Promise` 的写入。
 */
function globalPromiseWriteKey(
  method: string,
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope
) {
  if (
    method !== "defineProperty" &&
    method !== "defineProperties" &&
    method !== "set" &&
    method !== "assign"
  ) {
    return null;
  }

  const args = node.arguments;

  if (!isGlobalObject(args[0], scope)) {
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

function staticKeyName(node: t.Node | null | undefined) {
  const key = unwrapNode(node);

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  if (t.isTemplateLiteral(key) && key.expressions.length === 0) {
    const quasi = key.quasis[0];

    return quasi?.value.cooked ?? quasi?.value.raw ?? null;
  }

  return null;
}

/**
 * 对象字面量形式的源（`Object.assign` 实参 / `defineProperties` 描述符表）
 * 是否可能写入 `Promise`。未知形态或动态键 fail-closed。
 */
function writeBagDefinesPromise(sources: readonly (t.Node | null)[]) {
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

/** Promise 命名空间内的目标类别。 */
type PromiseTargetKind = "promise" | "prototype" | "member";

/** 目标表达式是否落在 Promise 命名空间内。 */
function promiseTargetKind(
  node: t.Node | null | undefined,
  scope: Scope
): PromiseTargetKind | null {
  const target = unwrapNode(node);

  if (t.isIdentifier(target)) {
    if (target.name === "Promise" && !scope.getBinding("Promise")) {
      return "promise";
    }

    return null;
  }

  if (!t.isMemberExpression(target) && !t.isOptionalMemberExpression(target)) {
    return null;
  }

  const name = memberName(target);

  if (name === "Promise" && isGlobalObject(target.object, scope)) {
    return "promise";
  }

  const objectKind = promiseTargetKind(target.object, scope);

  if (objectKind === null) {
    return null;
  }

  return name === "prototype" ? "prototype" : "member";
}

function isGlobalObject(node: t.Node | null | undefined, scope: Scope) {
  const object = unwrapNode(node);

  return (
    t.isIdentifier(object) &&
    GLOBAL_OBJECT_NAMES.has(object.name) &&
    !scope.getBinding(object.name)
  );
}

/** `Object?.defineProperty(target, "then", ...)` 一类的定义调用。 */
function isThenDefineCall(node: t.CallExpression | t.OptionalCallExpression) {
  const callee = unwrapNode(node.callee);

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return false;
  }

  const method = memberName(callee);

  if (method === null || !DEFINE_METHODS.has(method)) {
    return false;
  }

  const key = node.arguments[1];

  return t.isStringLiteral(key) && key.value === "then";
}

/** 检测自定义 thenable 定义（对象 / class / 写 `then` / defineProperty）。 */
function detectCustomThenable(programPath: NodePath<t.Program>) {
  let found = false;

  programPath.traverse({
    ObjectProperty(path) {
      if (propertyKeyName(path.node) === "then") {
        found = true;
      }
    },
    ObjectMethod(path) {
      if (propertyKeyName(path.node) === "then") {
        found = true;
      }
    },
    ClassMethod(path) {
      if (propertyKeyName(path.node) === "then") {
        found = true;
      }
    },
    ClassProperty(path) {
      if (propertyKeyName(path.node) === "then") {
        found = true;
      }
    },
    AssignmentExpression(path) {
      const target = unwrapNode(path.node.left);

      if (t.isMemberExpression(target) && memberName(target) === "then") {
        found = true;
      }
    },
    CallExpression(path) {
      if (isThenDefineCall(path.node)) {
        found = true;
      }
    },
    OptionalCallExpression(path) {
      if (isThenDefineCall(path.node)) {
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

    return isSafeLiteral(value.argument);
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
