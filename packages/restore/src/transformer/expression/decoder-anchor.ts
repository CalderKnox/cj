import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  functionBindingOf,
  functionPathOfBinding,
  findDeclarator,
} from "@cj/core/utils/scope.js";

import { isAtMostOnceWithin } from "./decoder-dependencies.js";
import { getStaticPropertyKey, isReadUse } from "./literal-lookup.js";

/**
 * 前导重放的锚点证明（窄范围、fail-closed）。
 *
 * 在直接调用链之外，额外接受两类“函数值调用”：
 * 1. 作为本地 helper 的实参，且 helper 可证明只把该形参**直接调用一次**；
 * 2. 通过本地未逃逸对象字面量的**静态键**取出函数后直接调用。
 *
 * 逐层向上直到 Program 顶层语句；每一层都要求：
 * - 函数绑定唯一引用、未重赋值；
 * - 调用边至多执行一次（不在循环 / 条件 / try / 逻辑短路内）；
 * - 非直接调用边必须能解析为可证明的 helper。
 *
 * 任何不满足即返回 null。
 */

const MAX_ANCHOR_DEPTH = 8;

interface ReplayAnchorContext {
  readonly memberWrites?: Set<string>;
  readonly allowInitialLoop?: boolean;
}

/** Resolved top-level replay anchor for a decoder call. */
export interface ReplayAnchor {
  readonly statement: NodePath;
  readonly rootCall: NodePath;
}

/**
 * 解析调用点的重放锚点。
 *
 * `allowInitialLoop`：调用点本身位于循环内时跳过首层的“至多一次”检查；
 * 调用方必须另行证明逐迭代不变性（见 `decoder-prelude.js`）。更上层的
 * 调用边仍要求至多执行一次。
 */
export function findReplayAnchor(
  callPath: NodePath,
  context: ReplayAnchorContext = {}
) {
  const seen = new Set<t.Node>();
  let current = callPath;

  for (let depth = 0; depth < MAX_ANCHOR_DEPTH; depth++) {
    if (
      !(depth === 0 && context.allowInitialLoop) &&
      !isAtMostOnceWithin(current)
    ) {
      return null;
    }

    const functionPath = current.getFunctionParent();

    if (!functionPath) {
      const statement = current.getStatementParent();

      if (!statement || statement.parentPath?.isProgram() !== true) {
        return null;
      }

      if (!isEffectFreeAround(statement, current)) {
        return null;
      }

      const anchor: ReplayAnchor = { statement, rootCall: current };

      return anchor;
    }

    if (seen.has(functionPath.node)) {
      return null;
    }

    seen.add(functionPath.node);

    if (
      !functionBindingOf(functionPath) &&
      !isEffectFreeAround(functionPath, current)
    ) {
      return null;
    }

    const edge = resolveInvocationEdge(functionPath, context);

    if (!edge || !isAtMostOnceWithin(edge.callPath)) {
      return null;
    }

    current = edge.callPath;
  }

  return null;
}

function resolveInvocationEdge(
  functionPath: NodePath<t.Function>,
  context: ReplayAnchorContext
) {
  const parent = functionPath.parentPath;

  // 内联 IIFE / 内联回调：没有绑定，按父调用判断。
  if (!functionBindingOf(functionPath)) {
    if (!parent?.isCallExpression()) {
      return null;
    }

    if (parent.node.callee === functionPath.node) {
      return { callPath: parent };
    }

    return callbackEdge(parent, functionPath.node, context);
  }

  const binding = functionBindingOf(functionPath);

  if (!binding || !binding.constant || binding.referencePaths.length !== 1) {
    return null;
  }

  const [reference] = binding.referencePaths;

  if (!reference) {
    return null;
  }

  const referenceParent = reference.parentPath;

  if (!referenceParent?.isCallExpression()) {
    return null;
  }

  if (referenceParent.node.callee === reference.node) {
    return { callPath: referenceParent };
  }

  return callbackEdge(referenceParent, reference.node, context);
}

/** 函数值作为 helper 的第 k 个实参，且 helper 会直接调用它一次。 */
function callbackEdge(
  callPath: NodePath<t.CallExpression>,
  valueNode: t.Node,
  context: ReplayAnchorContext
) {
  let index = -1;
  const args = callPath.node.arguments;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === valueNode) {
      index = i;
      break;
    }
  }

  if (index < 0) {
    return null;
  }

  const helperPath = resolveHelperFunction(callPath.get("callee"), context);
  const paramCall = helperPath
    ? provesHelperInvokesParamOnce(helperPath, index)
    : null;

  if (!helperPath || !paramCall || !isEffectFreeAround(helperPath, paramCall)) {
    return null;
  }

  return { callPath };
}

/**
 * 解析 helper 被调表达式为本地函数：
 * - 直接标识符绑定；
 * - 本地未逃逸对象字面量上的静态键（`O.key` / `O["key"]`，且该键只被读取一次）。
 */
function resolveHelperFunction(
  calleePath: NodePath,
  context: ReplayAnchorContext
) {
  if (calleePath.isIdentifier()) {
    const binding = calleePath.scope.getBinding(calleePath.node.name);

    if (!binding || !binding.constant) {
      return null;
    }

    if (isGloballyRewritten(binding, context)) {
      return null;
    }

    return functionPathOfBinding(binding);
  }

  if (!calleePath.isMemberExpression()) {
    return null;
  }

  const key = getStaticPropertyKey(calleePath.node);

  if (key == null) {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (
    !binding ||
    !binding.constant ||
    !isHeldObject(binding, key, calleePath.node) ||
    isGloballyRewritten(binding, context)
  ) {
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

  const valuePath = objectPropertyValue(initPath, key);

  if (
    !valuePath ||
    (!valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression())
  ) {
    return null;
  }

  return valuePath;
}

function provesHelperInvokesParamOnce(
  helperPath: NodePath<t.Function>,
  index: number
) {
  const { node } = helperPath;

  if (node.async || node.generator || index >= node.params.length) {
    return null;
  }

  const param = node.params[index];

  if (!param || !t.isIdentifier(param)) {
    return null;
  }

  const binding = helperPath.scope.getBinding(param.name);

  if (!binding || !binding.constant || binding.referencePaths.length !== 1) {
    return null;
  }

  if (usesArguments(helperPath.node)) {
    return null;
  }

  const [reference] = binding.referencePaths;

  if (!reference) {
    return null;
  }

  const parent = reference.parentPath;

  if (
    !parent?.isCallExpression() ||
    parent.node.callee !== reference.node ||
    parent.node.arguments.some((argument) => t.isSpreadElement(argument)) ||
    !isAtMostOnceWithin(reference)
  ) {
    return null;
  }

  return parent;
}

/**
 * 对象绑定是否“未写入 / 未逃逸”，且目标键恰好只被静态读取一次、读取点就是
 * 本次被调。
 *
 * 其它键允许动态读取（混淆器常用 `O[decoder(...)]` 访问属性），只要它们不是
 * 写入、不会把整个对象传出去；我们只关心目标键的唯一静态读取。
 */
function isHeldObject(
  binding: Binding,
  key: string,
  calleeNode: t.MemberExpression
) {
  let keyReads = 0;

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

    const referenceKey = getStaticPropertyKey(memberPath.node);

    // 动态键读取：与目标键无关，也不影响对象未被写入的事实。
    if (referenceKey == null) {
      continue;
    }

    if (referenceKey !== key) {
      continue;
    }

    keyReads += 1;

    if (memberPath.node !== calleeNode) {
      return false;
    }
  }

  return keyReads === 1;
}

function objectPropertyValue(
  initPath: NodePath<t.ObjectExpression>,
  key: string
) {
  let found: NodePath | null = null;

  for (const propertyPath of initPath.get("properties")) {
    if (!propertyPath.isObjectProperty() || propertyPath.node.computed) {
      return null;
    }

    const propertyKey = staticKeyOf(propertyPath.node.key);

    if (propertyKey == null || propertyKey === "__proto__") {
      return null;
    }

    if (propertyKey === key) {
      found = propertyPath.get("value");
    }
  }

  return found;
}

function staticKeyOf(key: t.Node) {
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

function isGloballyRewritten(binding: Binding, context: ReplayAnchorContext) {
  const name = binding.identifier?.name;

  if (!name || binding.scope !== binding.scope.getProgramParent()) {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const writes = context.memberWrites;

  return Boolean(writes?.has(name) || writes?.has("*"));
}

function functionOwnerOf(path: NodePath | null | undefined) {
  let current: NodePath | null | undefined = path;

  while (current) {
    if (current.isFunction()) {
      return current;
    }

    current = current.parentPath;
  }

  return null;
}

type IsSafeLocalTarget = (
  path: NodePath | null | undefined,
  containerPath: NodePath
) => boolean;

const isSafeLocalTarget: IsSafeLocalTarget = (path, containerPath) => {
  if (!path?.node) {
    return false;
  }

  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);

    if (!binding) {
      return false;
    }

    const containerFunction = containerPath.isFunction() ? containerPath : null;
    const owner = functionOwnerOf(binding.scope.path);

    if (containerFunction) {
      if (owner?.node !== containerFunction.node) {
        return false;
      }
    } else if (owner) {
      return false;
    }

    return binding.referencePaths.every((reference) => {
      const referenceOwner = reference.getFunctionParent();

      return containerFunction
        ? referenceOwner?.node === containerFunction.node
        : referenceOwner == null;
    });
  }

  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    return false;
  }

  if (path.isObjectPattern()) {
    return path.get("properties").every((property) => {
      if (property.isRestElement()) {
        return isSafeLocalTarget(property.get("argument"), containerPath);
      }

      if (property.isObjectProperty()) {
        return isSafeLocalTarget(property.get("value"), containerPath);
      }

      return false;
    });
  }

  if (path.isArrayPattern()) {
    return path
      .get("elements")
      .every(
        (element) => !element?.node || isSafeLocalTarget(element, containerPath)
      );
  }

  if (path.isAssignmentPattern()) {
    return isSafeLocalTarget(path.get("left"), containerPath);
  }

  if (path.isRestElement()) {
    return isSafeLocalTarget(path.get("argument"), containerPath);
  }

  return false;
};

/** `obj.prop = <current>` 的左侧目标只做引用求值，不会在右侧求值前触发属性读取。 */
function isSimpleAssignmentTarget(path: NodePath) {
  const parent = path.parentPath;

  if (
    !parent?.isAssignmentExpression() ||
    parent.node.operator !== "=" ||
    parent.node.left !== path.node ||
    !path.isMemberExpression()
  ) {
    return false;
  }

  const { node } = path;

  if (!t.isIdentifier(node.object)) {
    return false;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property);
  }

  return t.isStringLiteral(node.property) || t.isNumericLiteral(node.property);
}

function isEffectFreeAround(containerPath: NodePath, currentPath: NodePath) {
  const ancestors = new Set<t.Node>();
  let ancestor = currentPath.parentPath;

  while (ancestor?.node && ancestor.node !== containerPath.node) {
    ancestors.add(ancestor.node);
    ancestor = ancestor.parentPath;
  }

  let unsafe = false;

  containerPath.traverse({
    enter(path) {
      if (unsafe || !path.node) {
        return;
      }

      if (path.node === currentPath.node) {
        path.skip();

        return;
      }

      if (ancestors.has(path.node)) {
        return;
      }

      if (path.isFunction()) {
        path.skip();

        return;
      }

      if (path.isClass()) {
        unsafe = true;
        path.skip();

        return;
      }

      if (
        path.isCallExpression() ||
        path.isOptionalCallExpression() ||
        path.isNewExpression() ||
        path.isTaggedTemplateExpression() ||
        path.isImportExpression() ||
        path.isAwaitExpression() ||
        path.isYieldExpression() ||
        path.isWithStatement()
      ) {
        unsafe = true;

        return;
      }

      if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
        if (!isSimpleAssignmentTarget(path)) {
          unsafe = true;
        }

        return;
      }

      if (path.isAssignmentExpression()) {
        if (!isSafeLocalTarget(path.get("left"), containerPath)) {
          unsafe = true;
        }

        return;
      }

      if (path.isUpdateExpression()) {
        if (!isSafeLocalTarget(path.get("argument"), containerPath)) {
          unsafe = true;
        }

        return;
      }

      if (path.isUnaryExpression({ operator: "delete" })) {
        unsafe = true;

        return;
      }

      if (path.isForInStatement() || path.isForOfStatement()) {
        const { left } = path.node;

        if (
          !t.isVariableDeclaration(left) &&
          !isSafeLocalTarget(path.get("left"), containerPath)
        ) {
          unsafe = true;
        }
      }
    },
  });

  return !unsafe;
}

function usesArguments(node: t.Node) {
  let found = false;

  t.traverseFast(node, (child) => {
    if (!found && t.isIdentifier(child, { name: "arguments" })) {
      found = true;
    }
  });

  return found;
}
