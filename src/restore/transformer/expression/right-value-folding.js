import * as t from "@babel/types";

import { collectGlobalTaint } from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import { processExpression } from "./constant-propagation-evaluator.js";
import { toLiteralNode } from "./literal-node.js";

const ASSIGNABLE_KINDS = new Set(["var", "let", "param", "hoisted"]);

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
  const state = { shared: null };

  return {
    name: "fold-right-hand-sides",
    visitor: {
      Program: {
        exit() {
          state.shared = null;
        },
      },

      AssignmentExpression: {
        exit(path) {
          foldAssignment(path, state);
        },
      },

      VariableDeclarator: {
        exit(path) {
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
 *
 * @returns {"none" | "eligible" | "blocked"}
 */
function scanRightValue(path, target) {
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
    Function(inner) {
      inner.skip();
    },
    AssignmentExpression(assignmentPath) {
      const kind = classifyWrite(assignmentPath, target);

      if (kind === "blocked") {
        blocked = true;
        assignmentPath.stop();
      } else if (kind === "self") {
        writes++;
      }
    },
    UpdateExpression(updatePath) {
      blocked = true;
      updatePath.stop();
    },
  });

  if (blocked) {
    return "blocked";
  }

  return writes > 0 ? "eligible" : "none";
}

function classifyWrite(path, target) {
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

/** 纯 AST 预扫描：右值里是否存在写操作（跳过不会立即执行的函数体）。 */
function containsWriteNode(node) {
  if (!node || typeof node !== "object") {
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
    const value = node[key];

    if (Array.isArray(value)) {
      for (const entry of value) {
        if (containsWriteNode(entry)) {
          return true;
        }
      }
    } else if (containsWriteNode(value)) {
      return true;
    }
  }

  return false;
}

function ensureShared(path, state) {
  if (state.shared) {
    return state.shared;
  }

  const programPath = path.scope.getProgramParent().path;
  const taint = collectGlobalTaint(programPath);
  state.shared =
    taint.hasDirectEval || taint.hasWith
      ? { disabled: true }
      : {
          disabled: false,
          taint,
          captured: collectCapturedBindings(programPath),
        };

  return state.shared;
}

function foldAssignment(path, state) {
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

  const ctx = createContext(current, binding, null);
  const info = processExpression(right, ctx);

  if (!info.known || ctx.externalEffects || ctx.unsafeWrite) {
    return;
  }

  replaceRightValue(right, info.value);
}

function foldDeclarator(path, state) {
  const { node } = path;

  if (!t.isIdentifier(node.id) || !node.init) {
    return;
  }

  const binding = path.scope.getBinding(node.id.name);

  if (!binding) {
    return;
  }

  const init = path.get("init");

  if (scanRightValue(init, binding) !== "eligible") {
    return;
  }

  const current = ensureShared(path, state);

  if (!current || current.disabled) {
    return;
  }

  const kind = path.parentPath?.node?.kind;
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

function createContext(shared, target, tdz) {
  return {
    env: new Map(),
    taint: shared.taint,
    captured: shared.captured,
    target,
    tdz,
    externalEffects: false,
    hasWrite: false,
    unsafeWrite: false,
  };
}

function replaceRightValue(path, value) {
  const literal = toLiteralNode(value);

  if (!literal || sameLiteral(path.node, literal)) {
    return;
  }

  if (!canReplaceWithStringLiteral(path, literal)) {
    return;
  }

  path.replaceWith(literal);
}

function sameLiteral(left, right) {
  if (left.type !== right.type) {
    return false;
  }

  switch (right.type) {
    case "StringLiteral":
    case "BooleanLiteral": {
      return left.value === right.value;
    }

    case "NumericLiteral": {
      return Object.is(left.value, right.value);
    }

    case "NullLiteral": {
      return true;
    }

    case "BigIntLiteral": {
      return left.value === right.value;
    }

    case "UnaryExpression": {
      if (left.operator !== right.operator) {
        return false;
      }

      const leftArg = left.argument;
      const rightArg = right.argument;

      if (!leftArg || !rightArg || leftArg.type !== rightArg.type) {
        return false;
      }

      if (t.isNumericLiteral(leftArg)) {
        return Object.is(leftArg.value, rightArg.value);
      }

      if (t.isBigIntLiteral(leftArg)) {
        return leftArg.value === rightArg.value;
      }

      return false;
    }

    default: {
      return false;
    }
  }
}
