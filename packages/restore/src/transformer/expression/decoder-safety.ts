import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { isSafeCallee } from "./decoder-check-callee.js";
import { isSafeMember } from "./decoder-check-member.js";
import { isSafeReference } from "./decoder-check-reference.js";
import { isSafeWriteTarget } from "./decoder-check-write-target.js";
import { MAX_FUNCTION_NODES } from "./decoder-safety-constants.js";
import type {
  AllowedDecodeBindings,
  DecoderTaint,
} from "./decoder-safety-constants.js";

const EMPTY_BINDINGS = new Set<Binding>();

// 解码沙箱的重放确定性证明来自“两个全新 VM 结果一致”；真实时间与
// Math.random 会让同一源码在不同 VM / 不同墙钟时刻产生不同结果，必须在
// 候选阶段拒绝，而不是依赖两次执行碰巧相同。
const NONDETERMINISTIC_GLOBALS = new Set(["Date", "performance"]);

interface SandboxSafetyOptions {
  readonly writableBindings?: ReadonlySet<Binding>;
  readonly readOnlyBindings?: ReadonlySet<Binding>;
  readonly allowArguments?: boolean;
  readonly maxNodes?: number;
}

function isNondeterministicReference(
  path: NodePath<t.Identifier>,
  functionScope: Scope
) {
  const { node } = path;
  const name = node?.name;

  if (!name || functionScope.hasBinding(name)) {
    return false;
  }

  return NONDETERMINISTIC_GLOBALS.has(name);
}

function isMathRandomMember(
  path: NodePath<t.MemberExpression>,
  functionScope: Scope
) {
  if (!path.isMemberExpression()) {
    return false;
  }

  const object = path.get("object");

  if (
    !object.isIdentifier({ name: "Math" }) ||
    functionScope.hasBinding("Math")
  ) {
    return false;
  }

  const property = path.node.property;

  if (path.node.computed) {
    return t.isStringLiteral(property) && property.value === "random";
  }

  return t.isIdentifier(property, { name: "random" });
}

/**
 * 沙箱执行只接受“自包含 + 纯”的候选函数。
 *
 * `allowedBindings` 是依赖闭包（顶层纯 helper / 只读常量表）的绑定集合：
 * 读取它们是被允许的，但**写入仍然禁止**——沙箱运行的是副本，写入会与
 * 宿主状态分叉。
 *
 * 本文件只负责遍历与门禁编排，具体判断拆在：
 * - `decoder-check-reference.js`：自由标识符；
 * - `decoder-check-member.js`：成员访问 / 原型污染 / 逃逸入口；
 * - `decoder-check-write-target.js`：赋值 / update / delete 目标；
 * - `decoder-check-callee.js`：调用目标；
 * - `decoder-safety-constants.js`：白名单与常量。
 *
 *   `writableBindings`：允许写入的闭包绑定（仅重放前导使用）；
 *   `readOnlyBindings`：闭包中的只读数据表，任何写入都拒绝；
 *   `allowArguments`：允许裸 `arguments` 引用（`arguments.callee` 仍然拒绝）。
 */
export function isSandboxSafeFunction(
  functionPath: NodePath<t.Function>,
  taint: DecoderTaint,
  allowedBindings: AllowedDecodeBindings = EMPTY_BINDINGS,
  options: SandboxSafetyOptions = {}
) {
  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return false;
  }

  // 沙箱是干净 realm：宿主任何原型改写（包括用户原型上的同名方法）都
  // 无法被候选函数观察到；整体拒绝而不是逐名猜测，避免 JSON.stringify /
  // 数组空洞等间接原型读取与宿主行为分叉。
  if ((taint.prototypeTainted?.size ?? 0) > 0) {
    return false;
  }

  if (functionPath.findParent((path) => path.isWithStatement())) {
    return false;
  }

  const writableBindings = options.writableBindings ?? EMPTY_BINDINGS;
  const readOnlyBindings = options.readOnlyBindings ?? EMPTY_BINDINGS;
  const allowArguments = options.allowArguments === true;
  const maxNodes = options.maxNodes ?? MAX_FUNCTION_NODES;
  const functionScope = functionPath.scope;
  let safe = true;
  let nodeCount = 0;

  const reject = () => {
    safe = false;
  };

  functionPath.traverse({
    enter() {
      if (!safe) {
        return;
      }

      nodeCount++;

      if (nodeCount > maxNodes) {
        reject();
      }
    },

    ThisExpression: reject,
    Super: reject,
    MetaProperty: reject,
    YieldExpression: reject,
    AwaitExpression: reject,
    WithStatement: reject,
    ImportExpression: reject,
    TaggedTemplateExpression: reject,
    OptionalMemberExpression: reject,
    OptionalCallExpression: reject,

    Function(path) {
      if (path.node.async || path.node.generator) {
        reject();
      }
    },

    ReferencedIdentifier(path) {
      if (!path.isIdentifier()) {
        return;
      }

      if (
        safe &&
        (isNondeterministicReference(path, functionScope) ||
          !isSafeReference(
            path,
            functionScope,
            taint,
            allowedBindings,
            allowArguments
          ))
      ) {
        reject();
      }
    },

    MemberExpression(path) {
      if (
        safe &&
        (isMathRandomMember(path, functionScope) ||
          !isSafeMember(path, functionScope, taint, allowedBindings))
      ) {
        reject();
      }
    },

    AssignmentExpression(path) {
      if (
        safe &&
        !isSafeWriteTarget(
          path.get("left"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    UpdateExpression(path) {
      if (
        safe &&
        !isSafeWriteTarget(
          path.get("argument"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    UnaryExpression(path) {
      if (safe && path.node.operator === "delete") {
        if (
          !isSafeWriteTarget(
            path.get("argument"),
            functionScope,
            writableBindings,
            readOnlyBindings
          )
        ) {
          reject();
        }
      }
    },

    ForInStatement(path) {
      if (!safe) {
        return;
      }

      const { left } = path.node;

      if (
        !t.isVariableDeclaration(left) &&
        !isSafeWriteTarget(
          path.get("left"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    ForOfStatement(path) {
      if (!safe) {
        return;
      }

      const { left } = path.node;

      if (
        !t.isVariableDeclaration(left) &&
        !isSafeWriteTarget(
          path.get("left"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    CallExpression(path) {
      if (safe && !isSafeCallee(path, functionScope, taint, allowedBindings)) {
        reject();
      }
    },

    NewExpression(path) {
      if (safe && !isSafeCallee(path, functionScope, taint, allowedBindings)) {
        reject();
      }
    },
  });

  return safe;
}
