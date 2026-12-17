import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { GlobalTaint } from "@cj/core/utils/globals.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import { processExpression } from "./constant-propagation-evaluator.js";
import { isObservableScriptGlobalBinding } from "./constant-propagation-guards.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";

const ASSIGNABLE_KINDS = new Set(["var", "let", "param", "hoisted"]);

type SharedState =
  | { readonly disabled: true }
  | {
      readonly disabled: false;
      readonly taint: GlobalTaint;
      readonly memberWrites: ReadonlySet<string>;
      readonly captured: Set<Binding>;
    };

interface SharedStateHolder {
  shared: SharedState | null;
}

const DISABLED_STATE: SharedState = { disabled: true };

/** 纯 AST 子节点：单个节点、节点数组，或空槽。 */
type AstChild = t.Node | t.Node[] | null | undefined;

/**
 * 右值折叠。
 *
 * 对 `x = <rhs>` 与 `var x = <rhs>` 求值右值；当右值的**全部副作用都只是
 * 对目标绑定本身的写入**、且最终值已知时，把整个右值替换成字面量：
 *
 *     var a;
 *     a = (a = (a = "…").slice(0, a.length - 4)).slice(0, a.length - 4);
 *     //                              ↓
 *     a = "…";
 *
 * 中间写入之所以可以删除：右值内部没有未知调用 / getter 可以观察它们，
 * 外层赋值最终会写入同一个绑定。只要出现以下任一情况就放弃：
 * - 写入了别的绑定、成员或全局（`externalEffects`）；
 * - 右值读取未声明 / 可能处于 TDZ 的绑定（读取可能抛 ReferenceError）；
 * - 右值调用未知函数、触发成员读取或迭代；
 * - `let` / `const` 初始化器内部存在写入（可能触发 TDZ 异常）。
 *
 * 该 pass 不跨语句传播；跨语句的常量传播由 `foldLocalConstants` 负责，
 * 两者叠加后右值里的已初始化常量读取也能被折叠。
 */
export function foldRightHandSides() {
  const state: SharedStateHolder = { shared: null };

  return {
    name: "fold-right-hand-sides",
    visitor: {
      Program: {
        exit() {
          state.shared = null;
        },
      },

      AssignmentExpression: {
        exit(path: NodePath<t.AssignmentExpression>) {
          foldAssignment(path, state);
        },
      },

      VariableDeclarator: {
        exit(path: NodePath<t.VariableDeclarator>) {
          foldDeclarator(path, state);
        },
      },
    },
  };
}

/**
 * 只有右值内部存在“对目标绑定自身的简单赋值”时才值得求值。
 *
 * 右值没有写入时，纯常量折叠 / 局部常量传播已经覆盖；写入其它绑定或
 * 使用复合赋值时则根本不允许整体替换。先做一次廉价扫描，避免对每个
 * 赋值都建立环境并求值（大 bundle 上这是主要的性能开销）。
 */
function scanRightValue(path: NodePath, target: Binding) {
  if (path.isFunctionExpression() || path.isArrowFunctionExpression()) {
    return "none";
  }

  // 先做纯 AST 的廉价预扫描，避免为没有写入的右值创建 NodePath 遍历。
  if (!containsWriteNode(path.node)) {
    return "none";
  }

  const root = classifyWrite(path, target);

  if (root === "blocked") {
    return "blocked";
  }

  let writes = root === "self" ? 1 : 0;
  let blocked = false;

  path.traverse({
    Function(inner: NodePath<t.Function>) {
      inner.skip();
    },
    AssignmentExpression(assignmentPath: NodePath<t.AssignmentExpression>) {
      const kind = classifyWrite(assignmentPath, target);

      if (kind === "blocked") {
        blocked = true;
        assignmentPath.stop();
      } else if (kind === "self") {
        writes++;
      }
    },
    UpdateExpression(updatePath: NodePath<t.UpdateExpression>) {
      blocked = true;
      updatePath.stop();
    },
  });

  if (blocked) {
    return "blocked";
  }

  return writes > 0 ? "eligible" : "none";
}

function classifyWrite(path: NodePath, target: Binding) {
  const { node } = path;

  if (node.type === "UpdateExpression") {
    return "blocked";
  }

  if (node.type !== "AssignmentExpression") {
    return "none";
  }

  const binding = t.isIdentifier(node.left)
    ? path.scope.getBinding(node.left.name)
    : null;

  if (node.operator === "=" && binding === target) {
    return "self";
  }

  return "blocked";
}

function hasNode(path: NodePath<t.Node | null>): path is NodePath {
  return Boolean(path.node);
}

const MAX_WRITE_SCAN_DEPTH = 256;

/** 纯 AST 预扫描：右值里是否存在写操作（跳过不会立即执行的函数体）。 */
const containsWriteNode: (
  node: t.Node | null | undefined,
  depth?: number
) => boolean = (node, depth = 0) => {
  if (!node || depth > MAX_WRITE_SCAN_DEPTH) {
    return false;
  }

  if (
    node.type === "AssignmentExpression" ||
    node.type === "UpdateExpression"
  ) {
    return true;
  }

  if (t.isFunction(node)) {
    return false;
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value: AstChild = Reflect.get(node, key);

    if (Array.isArray(value)) {
      for (const entry of value) {
        if (containsWriteNode(entry, depth + 1)) {
          return true;
        }
      }
    } else if (containsWriteNode(value, depth + 1)) {
      return true;
    }
  }

  return false;
};

function ensureShared(path: NodePath, state: SharedStateHolder) {
  if (state.shared) {
    return state.shared;
  }

  const programPath = path.scope.getProgramParent().path;

  if (!programPath.isProgram()) {
    return DISABLED_STATE;
  }

  const taint = collectGlobalTaint(programPath);
  state.shared =
    taint.hasDirectEval || taint.hasWith
      ? { disabled: true }
      : {
          disabled: false,
          taint,
          memberWrites: collectGlobalMemberWrites(programPath),
          captured: collectCapturedBindings(programPath),
        };

  return state.shared;
}

function foldAssignment(
  path: NodePath<t.AssignmentExpression>,
  state: SharedStateHolder
) {
  const { node } = path;

  if (node.operator !== "=" || !t.isIdentifier(node.left)) {
    return;
  }

  const binding = path.scope.getBinding(node.left.name);

  // 只处理可赋值且有绑定的局部名字；全局 / const / import 跳过
  if (!binding || !ASSIGNABLE_KINDS.has(binding.kind)) {
    return;
  }

  const right = path.get("right");

  if (scanRightValue(right, binding) !== "eligible") {
    return;
  }

  const current = ensureShared(path, state);

  if (!current || current.disabled) {
    return;
  }

  if (
    isObservableScriptGlobalBinding(
      binding,
      current.taint,
      current.memberWrites
    )
  ) {
    return;
  }

  const ctx = createContext(current, binding, null);
  const info = processExpression(right, ctx);

  if (!info.known || ctx.externalEffects || ctx.unsafeWrite) {
    return;
  }

  replaceRightValue(right, info.value);
}

function foldDeclarator(
  path: NodePath<t.VariableDeclarator>,
  state: SharedStateHolder
) {
  const { node } = path;

  if (!t.isIdentifier(node.id) || !node.init) {
    return;
  }

  const binding = path.scope.getBinding(node.id.name);

  if (!binding) {
    return;
  }

  const init = path.get("init");

  if (!hasNode(init)) {
    return;
  }

  if (scanRightValue(init, binding) !== "eligible") {
    return;
  }

  const current = ensureShared(path, state);

  if (!current || current.disabled) {
    return;
  }

  if (
    isObservableScriptGlobalBinding(
      binding,
      current.taint,
      current.memberWrites
    )
  ) {
    return;
  }

  const parent = path.parentPath;
  const kind = parent?.isVariableDeclaration() ? parent.node.kind : undefined;
  const tdz = kind === "var" ? null : new Set([binding]);
  const ctx = createContext(current, binding, tdz);
  const info = processExpression(init, ctx);

  if (!info.known || ctx.externalEffects || ctx.unsafeWrite) {
    return;
  }

  // let / const 初始化器里的写入可能是 TDZ 异常，不能整体删除
  if (kind !== "var" && ctx.hasWrite) {
    return;
  }

  replaceRightValue(init, info.value);
}

function createContext(
  shared: Extract<SharedState, { disabled: false }>,
  target: Binding,
  tdz: Set<Binding> | null
) {
  return {
    env: new Map<Binding, LiteralValue>(),
    taint: shared.taint,
    captured: shared.captured,
    memberWrites: shared.memberWrites,
    target,
    tdz,
    externalEffects: false,
    hasWrite: false,
    unsafeWrite: false,
  };
}

function replaceRightValue(path: NodePath, value: LiteralValue) {
  const literal = toLiteralNode(value);

  if (!literal || sameLiteral(path.node, literal)) {
    return;
  }

  if (!canReplaceWithStringLiteral(path, literal)) {
    return;
  }

  path.replaceWith(literal);
}

function sameLiteral(left: t.Node, right: t.Node) {
  if (left.type !== right.type) {
    return false;
  }

  switch (right.type) {
    case "StringLiteral": {
      return t.isStringLiteral(left) && left.value === right.value;
    }

    case "BooleanLiteral": {
      return t.isBooleanLiteral(left) && left.value === right.value;
    }

    case "NumericLiteral": {
      return t.isNumericLiteral(left) && Object.is(left.value, right.value);
    }

    case "NullLiteral": {
      return true;
    }

    case "BigIntLiteral": {
      return t.isBigIntLiteral(left) && left.value === right.value;
    }

    case "UnaryExpression": {
      if (!t.isUnaryExpression(left) || left.operator !== right.operator) {
        return false;
      }

      const leftArg = left.argument;
      const rightArg = right.argument;

      if (leftArg.type !== rightArg.type) {
        return false;
      }

      if (t.isNumericLiteral(leftArg)) {
        return (
          t.isNumericLiteral(rightArg) &&
          Object.is(leftArg.value, rightArg.value)
        );
      }

      if (t.isBigIntLiteral(leftArg)) {
        return t.isBigIntLiteral(rightArg) && leftArg.value === rightArg.value;
      }

      return false;
    }

    default: {
      return false;
    }
  }
}
