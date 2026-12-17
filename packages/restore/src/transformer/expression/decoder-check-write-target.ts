import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { isScopeInside } from "@cj/core/utils/scope.js";

import { getMemberChain } from "./decoder-member-chain.js";
import {
  SAFE_CALL_GLOBALS,
  FORBIDDEN_MEMBER_NAMES,
} from "./decoder-safety-constants.js";

/**
 * 赋值 / update / delete 目标是否只影响候选函数内部状态。
 *
 * 只允许：
 * - 指向候选函数作用域内的标识符；
 * - 根对象是候选函数作用域内绑定的成员写入（局部数组 / 对象 mutation）；
 * - 由上述目标组成的解构模式。
 */
export function isSafeWriteTarget(
  path: NodePath | null | undefined,
  functionScope: Scope,
  writableBindings: ReadonlySet<Binding> | null = null,
  readOnlyBindings: ReadonlySet<Binding> | null = null
): boolean {
  if (!path || !path.node) {
    return false;
  }

  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);

    return isWritableBinding(
      binding,
      functionScope,
      writableBindings,
      readOnlyBindings
    );
  }

  if (path.isMemberExpression()) {
    const chain = getMemberChain(path);

    if (!chain) {
      return false;
    }

    if (chain.names.some((name) => FORBIDDEN_MEMBER_NAMES.has(name))) {
      return false;
    }

    const { root } = chain;

    if (root.isIdentifier()) {
      const binding = root.scope.getBinding(root.node.name);

      if (!binding) {
        return false;
      }

      if (
        isScopeInside(binding.scope, functionScope) &&
        !isFreshLocalRoot(binding)
      ) {
        // 局部别名（例如 `var self = dec; self.n = ...`）可能指向依赖 /
        // 函数对象；对它的成员写入会泄漏到共享状态，不能按本地 mutation 放行。
        return false;
      }

      return isWritableBinding(
        binding,
        functionScope,
        writableBindings,
        readOnlyBindings
      );
    }

    // 只允许字面量 / 函数表达式这类每次求值都产生全新本地对象的值。
    // 调用 / new / 条件 / 序列等表达式可能返回依赖表或全局对象的别名，
    // 对其成员写入会泄漏到宿主状态（或在重放副本里丢失可观察副作用）。
    return (
      root.isObjectExpression() ||
      root.isArrayExpression() ||
      root.isFunctionExpression() ||
      root.isArrowFunctionExpression()
    );
  }

  if (path.isObjectPattern()) {
    return path.get("properties").every((property) => {
      if (property.isRestElement()) {
        return isSafeWriteTarget(
          property.get("argument"),
          functionScope,
          writableBindings,
          readOnlyBindings
        );
      }

      if (property.isObjectProperty()) {
        return isSafeWriteTarget(
          property.get("value"),
          functionScope,
          writableBindings,
          readOnlyBindings
        );
      }

      return false;
    });
  }

  if (path.isArrayPattern()) {
    return path
      .get("elements")
      .every(
        (element) =>
          !element?.node ||
          isSafeWriteTarget(
            element,
            functionScope,
            writableBindings,
            readOnlyBindings
          )
      );
  }

  if (path.isAssignmentPattern()) {
    return isSafeWriteTarget(
      path.get("left"),
      functionScope,
      writableBindings,
      readOnlyBindings
    );
  }

  if (path.isRestElement()) {
    return isSafeWriteTarget(
      path.get("argument"),
      functionScope,
      writableBindings,
      readOnlyBindings
    );
  }

  return false;
}

/**
 * 函数内部 bindings 的成员写入是否指向一个每次求值都新建的本地对象。
 * 参数保持允许（解码器实参是常量原始值；辅助函数的本地数组参数很常见）。
 */
function isFreshLocalRoot(binding: Binding) {
  if (binding.kind === "param") {
    return true;
  }

  const path = binding.path;

  if (path.isFunctionDeclaration() || path.isClassDeclaration()) {
    return true;
  }

  if (!path.isVariableDeclarator()) {
    return false;
  }

  const init = path.get("init");

  if (!init?.node) {
    return false;
  }

  return isFreshLocalValue(init.node, path.scope, 0);
}

const MAX_FRESH_DEPTH = 32;

function isFreshLocalValue(
  node: t.Node | null | undefined,
  scope: Scope,
  depth: number
): boolean {
  if (!node || depth > MAX_FRESH_DEPTH) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isFreshLocalValue(node.expression, scope, depth + 1);
  }

  if (
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node)
  ) {
    return true;
  }

  if (
    t.isIdentifier(node, { name: "arguments" }) &&
    !scope.getBinding("arguments")
  ) {
    // `var d = arguments; d[i] = ...` 是解码器本地缓存；arguments 对象本身
    // 在函数内可安全持有 / 修改（参数映射风险由 mapped-arguments 守卫单独判断）。
    return true;
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every(
      (element) =>
        element == null ||
        (!t.isSpreadElement(element) &&
          isFreshLocalValue(element, scope, depth + 1))
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((property) => {
      if (t.isSpreadElement(property)) {
        return false;
      }

      if (t.isObjectProperty(property)) {
        if (property.computed || property.shorthand) {
          return false;
        }

        const key = staticLocalKey(property.key);

        return (
          key !== "__proto__" &&
          isFreshLocalValue(property.value, scope, depth + 1)
        );
      }

      if (t.isObjectMethod(property)) {
        return !property.computed;
      }

      return false;
    });
  }

  if (t.isNewExpression(node)) {
    const callee = node.callee;

    return (
      t.isIdentifier(callee) &&
      !scope.getBinding(callee.name) &&
      SAFE_CALL_GLOBALS.has(callee.name)
    );
  }

  if (t.isCallExpression(node)) {
    const callee = node.callee;

    return (
      t.isMemberExpression(callee) &&
      isFreshLocalReceiver(callee.object, scope, depth + 1)
    );
  }

  return false;
}

function isFreshLocalReceiver(
  node: t.Node | null | undefined,
  scope: Scope,
  depth: number
) {
  if (!node || depth > MAX_FRESH_DEPTH) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isFreshLocalReceiver(node.expression, scope, depth + 1);
  }

  return (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isBigIntLiteral(node) ||
    (t.isArrayExpression(node) && isFreshLocalValue(node, scope, depth))
  );
}

function staticLocalKey(key: t.Node) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  return null;
}

/**
 * 写入目标绑定是否安全：
 * - 函数内部绑定：允许；
 * - 闭包绑定：只有在 `writableBindings` 中且不在 `readOnlyBindings` 中才允许
 *   （重放前导可以旋转表；解码函数体不行）。
 */
function isWritableBinding(
  binding: Binding | null | undefined,
  functionScope: Scope,
  writableBindings: ReadonlySet<Binding> | null,
  readOnlyBindings: ReadonlySet<Binding> | null
) {
  if (!binding) {
    return false;
  }

  if (isScopeInside(binding.scope, functionScope)) {
    return true;
  }

  if (!(writableBindings?.has(binding) ?? false)) {
    return false;
  }

  return !(readOnlyBindings?.has(binding) ?? false);
}
