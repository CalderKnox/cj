import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import { flattenSequenceExpression } from "../expression/index.js";
import { isProgramCompletionPosition } from "./completion-value.js";
import {
  isInDirectivePrologue,
  isStringLiteralExpression,
} from "./directive.js";
import { replaceStatementWithStatements } from "./statement.js";

/**
 * 表达式语句 → if 语句。
 *
 * 只在 **ExpressionStatement** 位置生效：表达式的值本来就会被丢弃，因此
 * “短路 / 三元”的控制流可以还原成显式分支：
 *
 *     a && b();           → if (a) b();
 *     a || b();           → if (!a) b();
 *     c ? a() : b();      → if (c) a(); else b();
 *     a(), b && c(), d(); → a(); if (b) c(); d();
 *
 * 值被使用的位置（return / 赋值 / 实参 / 初始化器）不处理：例如
 * `return a && b` 需要把 `a` 求值两次或引入临时变量，安全约束复杂得多。
 *
 * 为什么 `&&` / `||` 可以安全改写？
 * - ExpressionStatement 丢弃表达式值，只保留副作用；
 * - `a && b` 在 `a` 为真时求 `b`，与 `if (a) b` 的 ToBoolean 判定完全一致；
 * - `a || b` 在 `a` 为假时求 `b`，与 `if (!a) b` 完全一致；
 * - `a` 只求值一次，求值顺序（左 → 右）不变。
 *
 * 安全边界：
 * - 存在直接 eval 时整体跳过：eval 会读取表达式语句的 completion value，
 *   而 `if` 的 completion value 与原逻辑表达式不同；
 * - 脚本完成值位置（Program 最后一条语句链）的最后一个元素保持原样：
 *   `a && b()` 的完成值是 `a` 或 `b()`，`if (a) b();` 则是 undefined；
 *   逗号表达式前面的元素仍可安全语句化；
 * - 逗号表达式拆成多条语句时，若第一条是字符串字面量且位于 directive
 *   prologue，则跳过，避免把它变成真正的 directive；
 * - `??` 不转换：`document.all` 这类 IsHTMLDDA 对象满足 `x == null` 却
 *   不满足 `x ?? y` 的 IsNullOrUndefined；而 `=== null || === void 0`
 *   会重复求值左侧。
 */
export function convertExpressionsToIf() {
  return {
    name: "convert-expressions-to-if",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          if (collectGlobalTaint(programPath).hasDirectEval) {
            return;
          }

          // 先收集、再替换：避免在 traverse 过程中修改当前正在访问的语句。
          const targets: {
            stmtPath: NodePath<t.ExpressionStatement>;
            statements: t.Statement[];
          }[] = [];

          programPath.traverse({
            ExpressionStatement(stmtPath) {
              const statements = buildStatements(stmtPath);

              if (statements) {
                targets.push({ stmtPath, statements });
              }
            },
          });

          for (const { stmtPath, statements } of targets) {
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

/**
 * 把一条 ExpressionStatement 展开成若干语句；没有可转换的内容时返回 null。
 *
 * 顶层逗号表达式会被拆开（求值顺序不变、值同样被丢弃），这样
 * `a(), b && c(), d()` 里的逻辑表达式也能被还原。
 */
function buildStatements(stmtPath: NodePath<t.ExpressionStatement>) {
  const { expression } = stmtPath.node;

  if (expression == null) {
    return null;
  }

  const elements = flattenSequenceExpression(expression);

  if (elements.length > 1 && splitsIntoDirective(stmtPath, elements)) {
    return null;
  }

  // 脚本完成值可被宿主观察：`a && b()` 的完成值是 a 或 b()，而
  // `if (a) b()` 是 undefined。只保护可能构成完成值的**最后一个元素**；
  // 逗号表达式前面的元素仍可安全语句化。
  const completionSensitive = isProgramCompletionPosition(stmtPath);

  let changed = false;

  const statements = elements.map((element, index) => {
    if (completionSensitive && index === elements.length - 1) {
      return t.expressionStatement(element);
    }

    const statement = expressionToStatement(element);

    if (statement) {
      changed = true;

      return statement;
    }

    return t.expressionStatement(element);
  });

  return changed ? statements : null;
}

/** 拆分逗号表达式是否会把首元素变成 directive prologue 中的字符串指令。 */
function splitsIntoDirective(
  stmtPath: NodePath<t.ExpressionStatement>,
  elements: readonly t.Expression[]
) {
  if (!isStringLiteralExpression(elements[0])) {
    return false;
  }

  return isInDirectivePrologue(stmtPath.get("expression"));
}

/** 只转换表达式的“值会被丢弃”的语句形态；值仍然被使用的位置返回 null。 */
const expressionToStatement: (
  expression: t.Expression
) => t.Statement | null = (expression) => {
  if (t.isLogicalExpression(expression)) {
    // `&&` / `||` 的短路结果可以被语句化；`??` 见文件头说明。
    if (expression.operator === "&&") {
      return t.ifStatement(expression.left, branchStatement(expression.right));
    }

    if (expression.operator === "||") {
      return t.ifStatement(
        t.unaryExpression("!", expression.left),
        branchStatement(expression.right)
      );
    }

    return null;
  }

  if (t.isConditionalExpression(expression)) {
    return t.ifStatement(
      expression.test,
      branchStatement(expression.consequent),
      branchStatement(expression.alternate)
    );
  }

  return null;
};

/**
 * if 的分支位置可以容纳任意语句：可继续语句化的表达式就递归转换，
 * 逗号表达式拆成 BlockStatement，其余保持为 ExpressionStatement。
 */
const branchStatement: (expression: t.Expression) => t.Statement = (
  expression
) => {
  const elements = flattenSequenceExpression(expression);

  if (elements.length === 1) {
    const element = elements[0];

    if (element) {
      return elementToStatement(element);
    }
  }

  return t.blockStatement(elements.map(elementToStatement));
};

const elementToStatement: (expression: t.Expression) => t.Statement = (
  expression
) => expressionToStatement(expression) ?? t.expressionStatement(expression);
