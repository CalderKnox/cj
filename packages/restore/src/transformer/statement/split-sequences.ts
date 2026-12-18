import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import { isStringLiteralExpression } from "./directive.js";
import {
  isAfterUnconditionalTerminator,
  isLintSafeStatementExpression,
} from "./lint-safe.js";
import { isStatementListParent } from "./statement.js";

/**
 * 把两元素逗号表达式的前一元素提升为独立语句。
 *
 * 目标形态（只处理值被丢弃、且求值顺序不变的位置）：
 *
 *     return (a(), b);        →  a(); return b;
 *     if ((a(), b)) ...       →  a(); if (b) ...
 *     throw (a(), b);         →  a(); throw b;
 *     for ((a(), b); t; u)    →  a(); for (b; t; u)
 *     var x = (a(), b);       →  a(); var x = b;
 *
 * 为什么只做两元素：`SequenceExpression` 是一个 AST 节点，拆成 n-1 条
 * 表达式语句后节点数变为 n-1。两元素时节点数不变（sequence → statement），
 * 三元素以上会增加节点；本 pass 只取严格不回退的最小收益切口。
 *
 * 安全约束：
 * - 目标语句必须位于语句列表（Program / Block / SwitchCase / StaticBlock），
 *   不能是 label / 循环 / if 的单语句体；
 * - 必须位于函数内部：脚本顶层的完成值（completion value）可被宿主观察，
 *   提前求值会改变它；
 * - 前一元素不能是字符串字面量（含括号包裹）：提升到函数体开头会意外制造
 *   directive（改变严格模式与 `this`）；
 * - 存在直接 `eval` / `with` 时整体跳过：动态作用域下提前求值的名称解析
 *   不再与原地一致。
 *
 * 该 pass 不改变任何求值次数与顺序：目标表达式在原位置从 `(e1, e2)` 变成
 * `e2`，而 `e1` 被移动到紧邻的语句位置，仍在 `e2` 之前求值。
 */
export function splitSequences() {
  return {
    name: "split-sequences",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          const taint = collectGlobalTaint(programPath);

          if (taint.hasDirectEval || taint.hasWith) {
            return;
          }

          programPath.traverse({
            SequenceExpression(path) {
              const { expressions } = path.node;

              if (expressions.length !== 2) {
                return;
              }

              if (!path.getFunctionParent()) {
                return;
              }

              const target = hoistTarget(path);

              if (
                !target ||
                !isStatementListParent(target.parentPath) ||
                isAfterUnconditionalTerminator(target)
              ) {
                return;
              }

              const [first, second] = expressions;

              if (
                !first ||
                !second ||
                isStringLiteralExpression(first) ||
                !isLintSafeStatementExpression(first)
              ) {
                return;
              }

              path.replaceWith(second);
              target.insertBefore(t.expressionStatement(first));
              // 插入的语句可能还含逗号表达式；交给下一轮固定点处理。
              path.skip();
            },
          });
        },
      },
    },
  };
}

/** 返回可以安全插入前置语句的宿主语句；不合格时返回 null。 */
function hoistTarget(path: NodePath<t.SequenceExpression>) {
  const parent = path.parentPath;

  if (!parent) {
    return null;
  }

  if (parent.isReturnStatement() || parent.isThrowStatement()) {
    return parent.node.argument === path.node ? parent : null;
  }

  if (parent.isIfStatement()) {
    return parent.node.test === path.node ? parent : null;
  }

  // `for ((a(), b); test; update)` 的初始化器只求值一次，且紧挨 for 语句；
  // 把前导元素提到 for 之前保持同一求值位置。update 每次迭代都执行，不能拆。
  // 词法声明初始化器（`for (let x = ...)`）经 VariableDeclarator 分支处理，
  // 那里必须拒绝，避免把求值移出循环头的 TDZ 作用域。
  if (parent.isForStatement()) {
    return parent.node.init === path.node ? parent : null;
  }

  if (parent.isVariableDeclarator()) {
    if (parent.node.init !== path.node) {
      return null;
    }

    const declaration = parent.parentPath;

    if (!declaration?.isVariableDeclaration()) {
      return null;
    }

    // for 头部的词法声明作用域仅覆盖循环头 / body；把初始化器前导元素提到
    // for 之前会绕过 TDZ 并可能改写外层同名绑定，必须 fail closed 拒绝。
    if (isForHeadDeclaration(declaration)) {
      return null;
    }

    // 直接把匿名函数 / 类作为标识符初始化器会触发 name inference：
    // `const x = (a(), () => {})` 在拆分后变成 `const x = () => {}`，
    // 从而把原本的空 name 改成 `x`。命名定义与普通值不受影响。
    if (
      t.isIdentifier(parent.node.id) &&
      anonymousDefinitionAfterParentheses(path.node.expressions[1])
    ) {
      return null;
    }

    // 多声明符时把前置语句移出 declarator 会改变后续 declarator 的求值
    // 顺序（例如 `var x = (a(), b), y = (c(), d)`）；单声明符才安全。
    return declaration.node.declarations.length === 1 ? declaration : null;
  }

  return null;
}

function anonymousDefinitionAfterParentheses(node: t.Node | null | undefined) {
  let current = node;

  while (current) {
    if (t.isParenthesizedExpression(current)) {
      current = current.expression;
      continue;
    }

    if (
      t.isTSAsExpression(current) ||
      t.isTSTypeAssertion(current) ||
      t.isTSNonNullExpression(current) ||
      t.isTSSatisfiesExpression(current) ||
      t.isTSInstantiationExpression(current) ||
      t.isTypeCastExpression(current)
    ) {
      current = current.expression;
      continue;
    }

    break;
  }

  return Boolean(
    current &&
    ((t.isFunctionExpression(current) && current.id === null) ||
      t.isArrowFunctionExpression(current) ||
      (t.isClassExpression(current) && current.id === null))
  );
}

function isForHeadDeclaration(path: NodePath<t.VariableDeclaration>) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isForStatement()) {
    return parent.node.init === path.node;
  }

  if (parent.isForInStatement() || parent.isForOfStatement()) {
    return parent.node.left === path.node;
  }

  return false;
}
