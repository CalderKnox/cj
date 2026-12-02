import * as t from "@babel/types";

import { collectGlobalTaint } from "../../../utils/globals.js";
import {
  isStatementListParent,
  replaceStatementWithStatements,
} from "../statement/index.js";

/**
 * 声明 / 赋值 / 初始化的单一化。
 *
 * 目标规范形：
 * - 一条 `VariableDeclaration` 只含一个 declarator；
 * - 一条 `ExpressionStatement` 只做一次赋值；
 * - 每个 declarator 只保留自己的初始化器。
 *
 * 变换：
 *
 *     var a = 1, b = 2;        → var a = 1; var b = 2;
 *     let a = 1, b = 2;        → let a = 1; let b = 2;
 *     if (c) var a = 1, b = 2; → if (c) { var a = 1; var b = 2; }
 *     a = b = c = 1;           → c = 1; b = c; a = b;
 *
 * 安全边界：
 * - 出现直接 `eval` / `with` 时整体跳过：它们可以观察 completion value
 *   或动态解析标识符；
 * - 声明拆分只处理 `var` / `let` / `const`，跳过 `export`、`for` 头部、
 *   `for-in/of` 左侧、label 与 TS `declare`；
 * - 非语句列表位置（如 `if (c) var ...`）只拆 `var`，并用 BlockStatement
 *   包住；`let` / `const` 在该位置本来就不是合法单语句；
 * - 链式赋值只拆“所有目标都是函数局部 Identifier 绑定”的链。局部标识符
 *   读取不会被 getter / Proxy 观察，因此 `b = c; a = b;` 与
 *   `a = b = c;` 的求值顺序、写入次数和 completion value 一致；
 * - 成员表达式、解构目标、全局绑定、`arguments`、复合赋值（`+=` 等）
 *   一律不拆。
 */
export function normalizeSingleBindings() {
  return {
    name: "normalize-single-bindings",
    visitor: {
      Program: {
        exit(programPath) {
          const taint = collectGlobalTaint(programPath);

          if (taint.hasDirectEval || taint.hasWith) {
            return;
          }

          const declarations = [];
          const assignments = [];

          programPath.traverse({
            VariableDeclaration(declPath) {
              if (canSplitDeclaration(declPath)) {
                declarations.push(declPath);
              }
            },
            ExpressionStatement(stmtPath) {
              const statements = buildAssignmentStatements(stmtPath);

              if (statements) {
                assignments.push({ stmtPath, statements });
              }
            },
          });

          for (const declPath of declarations) {
            if (!declPath.node || declPath.removed) {
              continue;
            }

            splitDeclaration(declPath);
          }

          for (const { stmtPath, statements } of assignments) {
            if (!stmtPath.node || stmtPath.removed) {
              continue;
            }

            replaceStatementWithStatements(stmtPath, statements);
          }
        },
      },
    },
  };
}

function canSplitDeclaration(declPath) {
  const { node } = declPath;

  if (node.declarations.length <= 1) {
    return false;
  }

  if (node.kind !== "var" && node.kind !== "let" && node.kind !== "const") {
    return false;
  }

  if (node.declare) {
    return false;
  }

  const parent = declPath.parentPath;

  if (!parent) {
    return false;
  }

  if (
    parent.isExportNamedDeclaration() ||
    parent.isExportDefaultDeclaration()
  ) {
    return false;
  }

  if (parent.isForStatement() && parent.node.init === node) {
    return false;
  }

  if (parent.isForInStatement() || parent.isForOfStatement()) {
    return false;
  }

  if (parent.isLabeledStatement()) {
    return false;
  }

  // 语句列表里可以安全地换成多条声明；单语句位置只有 var 可以包成 block。
  return isStatementListParent(parent) || node.kind === "var";
}

function splitDeclaration(declPath) {
  const declarations = declPath.node.declarations.map((declarator) =>
    t.variableDeclaration(declPath.node.kind, [declarator])
  );

  // 注释只保留在第一段，避免同一段注释在每条声明上重复。
  if (declarations[0]) {
    t.inheritsComments(declarations[0], declPath.node);
  }

  replaceStatementWithStatements(declPath, declarations);
}

/**
 * 把 `a = b = c` 拆成 `b = c; a = b;`；不满足安全条件时返回 null。
 *
 * 所有目标都必须是函数局部的简单 Identifier：局部读取不会被 getter 或
 * Proxy 观察，额外的 `b` 读取因此不可观测。
 */
function buildAssignmentStatements(stmtPath) {
  const { expression } = stmtPath.node;

  if (!t.isAssignmentExpression(expression) || expression.operator !== "=") {
    return null;
  }

  const targets = [];
  let right = expression;

  while (t.isAssignmentExpression(right) && right.operator === "=") {
    if (!t.isIdentifier(right.left)) {
      return null;
    }

    if (!isLocalWriteTarget(right.left, stmtPath.scope)) {
      return null;
    }

    targets.push(right.left);
    right = right.right;
  }

  if (targets.length < 2) {
    return null;
  }

  const statements = [];

  for (let index = targets.length - 1; index >= 0; index--) {
    const left = t.cloneNode(targets[index], true);

    const value =
      index === targets.length - 1
        ? right
        : t.cloneNode(targets[index + 1], true);

    statements.push(
      t.expressionStatement(t.assignmentExpression("=", left, value))
    );
  }

  return statements;
}

function isLocalWriteTarget(identifier, scope) {
  if (identifier.name === "arguments") {
    return false;
  }

  const binding = scope.getBinding(identifier.name);

  if (!binding) {
    return false;
  }

  // 只允许函数内部的绑定；顶层 var 是全局对象属性，读取可能触发 getter。
  return binding.scope.getFunctionParent() != null;
}
