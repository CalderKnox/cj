import * as t from "@babel/types";

import { isSafeCallee } from "./decoder-check-callee.js";
import { isSafeMember } from "./decoder-check-member.js";
import { isSafeReference } from "./decoder-check-reference.js";
import { isSafeWriteTarget } from "./decoder-check-write-target.js";
import { MAX_FUNCTION_NODES } from "./decoder-safety-constants.js";

/**
 * 沙箱执行只接受“自包含 + 纯”的候选函数。
 *
 * 本文件只负责遍历与门禁编排，具体判断拆在：
 * - `decoder-check-reference.js`：自由标识符；
 * - `decoder-check-member.js`：成员访问 / 原型污染 / 逃逸入口；
 * - `decoder-check-write-target.js`：赋值 / update / delete 目标；
 * - `decoder-check-callee.js`：调用目标；
 * - `decoder-safety-constants.js`：白名单与常量。
 *
 * @param {import("@babel/traverse").NodePath} functionPath
 * @param {{ tainted: Set<string>, prototypeTainted: Set<string>, hasDirectEval: boolean }} taint
 */
export function isSandboxSafeFunction(functionPath, taint) {
  if (taint.hasDirectEval) {
    return false;
  }

  if (functionPath.findParent((path) => path.isWithStatement())) {
    return false;
  }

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

      if (nodeCount > MAX_FUNCTION_NODES) {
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
      if (safe && !isSafeReference(path, functionScope, taint)) {
        reject();
      }
    },

    MemberExpression(path) {
      if (safe && !isSafeMember(path, functionScope, taint)) {
        reject();
      }
    },

    AssignmentExpression(path) {
      if (safe && !isSafeWriteTarget(path.get("left"), functionScope)) {
        reject();
      }
    },

    UpdateExpression(path) {
      if (safe && !isSafeWriteTarget(path.get("argument"), functionScope)) {
        reject();
      }
    },

    UnaryExpression(path) {
      if (safe && path.node.operator === "delete") {
        if (!isSafeWriteTarget(path.get("argument"), functionScope)) {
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
        !isSafeWriteTarget(path.get("left"), functionScope)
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
        !isSafeWriteTarget(path.get("left"), functionScope)
      ) {
        reject();
      }
    },

    CallExpression(path) {
      if (safe && !isSafeCallee(path, functionScope, taint)) {
        reject();
      }
    },

    NewExpression(path) {
      if (safe && !isSafeCallee(path, functionScope, taint)) {
        reject();
      }
    },
  });

  return safe;
}
