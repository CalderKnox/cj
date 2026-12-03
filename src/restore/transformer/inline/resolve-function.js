import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
} from "../../../utils/globals.js";
import {
  getStaticPropertyKey,
  isReadUse,
} from "../expression/literal-lookup.js";
import { isPureSmallExpression } from "./expression-purity.js";
import { getReturnExpressionPath } from "./return-expression.js";

const taintCache = new WeakMap();
const memberWritesCache = new WeakMap();

/**
 * 判断一个 callee Identifier 是否指向一个可以尝试内联的本地函数。
 *
 * 返回 `{ binding, functionNode, functionPath, params }` 或 null。
 *
 * 只接受：
 * - FunctionDeclaration；
 * - const/let/var 绑定到 FunctionExpression / ArrowFunctionExpression；
 * - 非 async / generator；
 * - 参数全部是简单 Identifier（无默认值 / rest / 解构）。
 *
 * `options.allowSelfMutation` 仅供沙箱解码路径使用：允许函数在**自身函数体
 * 内**把自己重赋值为一个新的函数表达式（常见的惰性记忆化 `fn = function...`
 * 形态）。函数体外的任何重赋值仍然拒绝。
 *
 * @param {import("@babel/traverse").NodePath} calleePath
 * @param {{ allowSelfMutation?: boolean }} [options]
 */
export function resolveInlineFunction(calleePath, options = {}) {
  if (!calleePath.isIdentifier()) {
    return null;
  }

  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding) {
    return null;
  }

  const programPath = calleePath.scope.getProgramParent().path;
  const taint = programTaint(programPath);

  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return null;
  }

  if (isGlobalAliasWritten(binding, programMemberWrites(programPath))) {
    return null;
  }

  if (!binding.constant && !isSelfMemoizing(binding, options)) {
    return null;
  }

  if (binding.path.isFunctionDeclaration()) {
    const functionPath = binding.path;

    if (!isSupportedFunction(functionPath.node)) {
      return null;
    }

    return {
      binding,
      functionNode: functionPath.node,
      functionPath,
      params: functionPath.node.params,
    };
  }

  if (binding.path.isVariableDeclarator()) {
    const initPath = binding.path.get("init");

    if (!initPath.node) {
      return null;
    }

    if (
      !initPath.isFunctionExpression() &&
      !initPath.isArrowFunctionExpression()
    ) {
      return null;
    }

    if (!isSupportedFunction(initPath.node)) {
      return null;
    }

    return {
      binding,
      functionNode: initPath.node,
      functionPath: initPath,
      params: initPath.node.params,
    };
  }

  return null;
}

function isSupportedFunction(node) {
  if (node.async || node.generator) {
    return false;
  }

  return node.params.every((param) => t.isIdentifier(param));
}

/**
 * 解析常量池上的方法调用：`POOL.key(args)`。
 *
 * POOL 必须是“只读常量池”：绑定未重赋值，所有引用都是成员读取
 * （动态键读取允许；写入 / 逃逸 / 解构都拒绝），且目标键是普通数据属性
 * 上的函数表达式 / 箭头函数。
 *
 * @param {import("@babel/traverse").NodePath} calleePath
 * @returns {{
 *   binding: null,
 *   containerBinding: object,
 *   functionNode: object,
 *   functionPath: object,
 *   params: object[],
 * } | null}
 */
export function resolvePoolMethod(calleePath) {
  if (!calleePath.isMemberExpression() || calleePath.node.optional) {
    return null;
  }

  const key = getStaticPropertyKey(calleePath.node);

  if (key == null || key === "__proto__") {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const programPath = calleePath.scope.getProgramParent().path;
  const taint = programTaint(programPath);

  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  if (isGlobalAliasWritten(binding, programMemberWrites(programPath))) {
    return null;
  }

  const declarator = findDeclarator(binding);

  if (!declarator) {
    return null;
  }

  const initPath = declarator.get("init");

  if (!initPath?.isObjectExpression()) {
    return null;
  }

  if (!isReadOnlyPool(binding, initPath)) {
    return null;
  }

  const valuePath = lastPropertyValue(initPath, key);

  if (
    !valuePath ||
    (!valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression()) ||
    !isSupportedFunction(valuePath.node)
  ) {
    return null;
  }

  return {
    binding: null,
    containerBinding: binding,
    functionNode: valuePath.node,
    functionPath: valuePath,
    params: valuePath.node.params,
  };
}

function programTaint(programPath) {
  let taint = taintCache.get(programPath.node);

  if (!taint) {
    taint = collectGlobalTaint(programPath);
    taintCache.set(programPath.node, taint);
  }

  return taint;
}

function programMemberWrites(programPath) {
  let writes = memberWritesCache.get(programPath.node);

  if (!writes) {
    writes = collectGlobalMemberWrites(programPath);
    memberWritesCache.set(programPath.node, writes);
  }

  return writes;
}

/**
 * 脚本顶层 `var` / 函数声明同时是全局对象属性；`globalThis.name = ...`
 * 或 `globalThis.name.x = ...` 会绕过本地 binding 的常量性。let/const 不是
 * 全局对象属性，不受此路径影响（动态代码另行由 programTaint 拒绝）。
 */
function isGlobalAliasWritten(binding, memberWrites) {
  if (!binding || !memberWrites?.size) {
    return false;
  }

  const programPath = binding.scope?.path;

  if (!programPath?.isProgram?.() || programPath.node.sourceType === "module") {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const name = binding.identifier?.name;

  return Boolean(
    name && (memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD))
  );
}

function isReadOnlyPool(binding, initPath) {
  for (const reference of binding.referencePaths) {
    if (!reference.node) {
      return false;
    }

    const memberPath = reference.parentPath;

    if (
      !memberPath?.isMemberExpression() ||
      memberPath.node.object !== reference.node ||
      !isReadUse(memberPath)
    ) {
      return false;
    }

    const parent = memberPath.parentPath;

    // `pool.m.call(...)` / `pool.m.bind(...)`：方法逃逸，可能以不同 this 调用。
    if (
      (parent?.isMemberExpression() &&
        parent.node.object === memberPath.node) ||
      (parent?.isOptionalMemberExpression() &&
        parent.node.object === memberPath.node)
    ) {
      return false;
    }

    // 当前正在解析的调用本身是允许的；其它调用必须是纯方法。
    if (
      parent &&
      isCallLike(parent) &&
      parent.node.callee === memberPath.node
    ) {
      const key = getStaticPropertyKey(memberPath.node);
      const valuePath = key == null ? null : lastPropertyValue(initPath, key);

      if (!isPurePoolMethodValue(valuePath)) {
        return false;
      }

      continue;
    }

    if (escapesOrInvokes(memberPath)) {
      return false;
    }
  }

  return true;
}

/** 被调用的池方法必须只有一条纯表达式 return；`this` / 调用 / 写入都拒绝。
 *  恒等 call-through 方法（`return f(v);`）**不**在此放宽：它会把调用点
 *  实参重新发射成被调，回调可通过闭包/别名改写池，因此池整体只能按
 *  普通非纯方法处理（即拒绝该池）。 */
function isPurePoolMethodValue(valuePath) {
  if (
    !valuePath ||
    (!valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression())
  ) {
    return false;
  }

  const returnPath = getReturnExpressionPath(valuePath, valuePath.node);

  return Boolean(returnPath && isPureSmallExpression(returnPath));
}

function isCallLike(path) {
  return (
    path.isCallExpression() ||
    path.isNewExpression() ||
    path.isTaggedTemplateExpression() ||
    path.isOptionalCallExpression()
  );
}

/**
 * 成员链最终被调用 / new / 作为实参时，该方法可能通过 `this` 或回调改写池。
 * 即使是 `pool.m.call(...)` / `pool.m.bind(...)`，也从最外层成员判断。
 */
function escapesOrInvokes(memberPath) {
  let current = memberPath;

  while (
    current.parentPath?.isMemberExpression() &&
    current.parentPath.node.object === current.node
  ) {
    current = current.parentPath;
  }

  const parent = current.parentPath;

  return Boolean(parent && isCallLike(parent));
}

/** 取对象字面量中最后一个静态键的数据属性值；getter/setter/spread 直接拒绝。 */
function lastPropertyValue(initPath, key) {
  let found = null;

  for (const propertyPath of initPath.get("properties")) {
    if (
      !propertyPath.isObjectProperty() ||
      propertyPath.node.computed ||
      propertyPath.node.shorthand
    ) {
      return null;
    }

    const propertyKey = staticKey(propertyPath.node.key);

    if (propertyKey == null || propertyKey === "__proto__") {
      return null;
    }

    if (propertyKey === key) {
      found = propertyPath.get("value");
    }
  }

  return found;
}

function staticKey(key) {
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

function findDeclarator(binding) {
  const name = binding.identifier?.name;

  if (!name) {
    return null;
  }

  if (binding.path.isVariableDeclarator()) {
    const { id } = binding.path.node;

    return t.isIdentifier(id) && id.name === name ? binding.path : null;
  }

  if (binding.path.isVariableDeclaration()) {
    for (const candidate of binding.path.get("declarations")) {
      const { id } = candidate.node;

      if (t.isIdentifier(id) && id.name === name) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * 所有重赋值都必须是“在自身函数体内把绑定重新赋值为函数表达式”。
 * 这是惰性记忆化实现的常见形态；函数体外的重赋值仍然拒绝。
 */
function isSelfMemoizing(binding, options) {
  return options.allowSelfMutation === true && isSelfMemoizingBinding(binding);
}

/**
 * 绑定的所有重赋值是否都是“在自身函数体内把自己重赋值为函数表达式”。
 *
 * 导出给重放规划器使用：这类绑定可以出现在依赖闭包里，但只允许沙箱内
 * 的写入（运行的是副本）。
 */
export function isSelfMemoizingBinding(binding) {
  const functionNode = functionNodeOf(binding);
  const violations = binding.constantViolations ?? [];

  if (!functionNode || violations.length === 0) {
    return false;
  }

  return violations.every((violation) => {
    if (
      !violation.isAssignmentExpression() ||
      violation.node.operator !== "="
    ) {
      return false;
    }

    const { left, right } = violation.node;

    return (
      t.isIdentifier(left, { name: binding.identifier.name }) &&
      (t.isFunctionExpression(right) || t.isArrowFunctionExpression(right)) &&
      !right.async &&
      !right.generator &&
      isInsideNode(violation.node, functionNode)
    );
  });
}

function functionNodeOf(binding) {
  if (binding.path.isFunctionDeclaration()) {
    return binding.path.node;
  }

  if (binding.path.isVariableDeclarator()) {
    const { init } = binding.path.node;

    if (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init)) {
      return init;
    }
  }

  return null;
}

function isInsideNode(node, ancestor) {
  return (
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    node.start >= ancestor.start &&
    node.end <= ancestor.end
  );
}
