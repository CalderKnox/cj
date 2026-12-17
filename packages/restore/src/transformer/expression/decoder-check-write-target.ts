import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { functionBindingOf, isScopeInside } from "@cj/core/utils/scope.js";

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
 * 参数只有在调用点实参被证明为全新字面量 / 对象 / 数组时才算本地对象；
 * 解码器前导的 `d = arguments` 局部缓存保持允许。
 */
function isFreshLocalRoot(binding: Binding) {
  if (binding.kind === "param") {
    return isFreshParamBinding(binding);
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

  if (!isFreshLocalValue(init.node, path.scope, 0, false)) {
    return false;
  }

  return bindingViolationsAreFresh(binding);
}

function bindingViolationsAreFresh(binding: Binding) {
  for (const violation of binding.constantViolations) {
    let assignment: NodePath | null = null;

    if (violation.isAssignmentExpression()) {
      assignment = violation;
    } else {
      const parent = violation.parentPath;

      if (
        parent?.isAssignmentExpression() &&
        parent.node.left === violation.node
      ) {
        assignment = parent;
      }
    }

    if (
      !assignment?.isAssignmentExpression({ operator: "=" }) ||
      !t.isIdentifier(assignment.node.left) ||
      assignment.node.left.name !== binding.identifier?.name ||
      !isFreshLocalValue(assignment.node.right, assignment.scope, 0, false)
    ) {
      return false;
    }
  }

  return true;
}

function isFreshParamBinding(binding: Binding) {
  if (paramAssignedFromArguments(binding)) {
    return true;
  }

  return paramCallArgumentsAreFresh(binding);
}

function paramAssignedFromArguments(binding: Binding) {
  for (const violation of binding.constantViolations) {
    const assignment = violation.isAssignmentExpression()
      ? violation
      : violation.parentPath?.isAssignmentExpression() &&
          violation.parentPath.node.left === violation.node
        ? violation.parentPath
        : null;

    if (
      !assignment?.isAssignmentExpression({ operator: "=" }) ||
      !t.isIdentifier(assignment.node.left) ||
      assignment.node.left.name !== binding.identifier?.name
    ) {
      continue;
    }

    const right = assignment.node.right;

    if (
      t.isIdentifier(right, { name: "arguments" }) &&
      !assignment.scope.getBinding("arguments")
    ) {
      return true;
    }
  }

  return false;
}

function paramCallArgumentsAreFresh(binding: Binding) {
  const functionPath = binding.scope.path;

  if (!functionPath.isFunction()) {
    return false;
  }

  let parameterIndex = -1;

  for (let index = 0; index < functionPath.node.params.length; index++) {
    if (functionPath.node.params[index] === binding.path.node) {
      parameterIndex = index;
      break;
    }
  }

  if (parameterIndex < 0) {
    return false;
  }

  const functionBinding = functionBindingOf(functionPath);

  if (
    !functionBinding ||
    functionBinding.constantViolations.length > 0 ||
    functionBinding.referencePaths.length === 0
  ) {
    return false;
  }

  for (const reference of functionBinding.referencePaths) {
    const callPath = reference.parentPath;

    if (
      !callPath?.isCallExpression() ||
      callPath.node.callee !== reference.node
    ) {
      return false;
    }

    if (
      callPath.node.arguments.some((argument) => t.isSpreadElement(argument))
    ) {
      return false;
    }

    const argument = callPath.node.arguments[parameterIndex];

    if (argument === undefined) {
      continue;
    }

    if (!isFreshCallArgument(argument, callPath, 0)) {
      return false;
    }
  }

  return true;
}

function isFreshCallArgument(
  node: t.Node | null | undefined,
  callPath: NodePath,
  depth: number
) {
  if (!node || depth > MAX_FRESH_DEPTH) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isFreshCallArgument(node.expression, callPath, depth + 1);
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node)
  ) {
    return true;
  }

  if (t.isIdentifier(node)) {
    if (node.name === "arguments" && !callPath.scope.getBinding("arguments")) {
      return true;
    }

    const container = callPath.getFunctionParent();

    if (!container) {
      return false;
    }

    const binding = callPath.scope.getBinding(node.name);

    if (
      !binding ||
      binding.kind === "param" ||
      binding.kind === "module" ||
      binding.kind === "hoisted" ||
      binding.scope === callPath.scope.getProgramParent() ||
      !isScopeInside(binding.scope, container.scope) ||
      !binding.constant ||
      !binding.path.isVariableDeclarator()
    ) {
      return false;
    }

    return isFreshCallArgument(binding.path.node.init, callPath, depth + 1);
  }

  return isFreshLocalValue(node, callPath.scope, depth, false);
}

const MAX_FRESH_DEPTH = 32;

function isFreshLocalValue(
  node: t.Node | null | undefined,
  scope: Scope,
  depth: number,
  allowPrimitive: boolean
): boolean {
  if (!node || depth > MAX_FRESH_DEPTH) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isFreshLocalValue(node.expression, scope, depth + 1, allowPrimitive);
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node)
  ) {
    return allowPrimitive;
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
          isFreshLocalValue(element, scope, depth + 1, true))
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
          isFreshLocalValue(property.value, scope, depth + 1, true)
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
    (t.isArrayExpression(node) && isFreshLocalValue(node, scope, depth, false))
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
