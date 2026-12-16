import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectPatternNames, isSameBinding } from "@cj/core/utils/scope.js";

import {
  flattenSequenceExpression,
  isUnchainedAssignmentTo,
  isStaticInitializer,
} from "../expression/index.js";
import { isProgramCompletionPosition } from "../statement/completion-value.js";
import {
  getNextStatementSibling,
  isStatementListParent,
} from "../statement/index.js";
import {
  findProgramPath,
  hasUnsafeLetInitializerRead,
} from "../statement/lint-safe.js";

/**
 * 情况 1：声明语句的下一条语句就是赋值。
 *
 *     var a, b;
 *     a = <rhs>;
 *     // => var a = <rhs>, b;
 *
 * 也支持下一条语句是逗号表达式、并且**第一个元素**是目标赋值：
 *
 *     var a, b;
 *     a = f(), b = g();
 *     // => var a = f(), b;  b = g();
 *     // 再迭代一轮后 => var a = f(), b = g();
 *
 * 只允许目标是逗号表达式的第一个元素，否则把初始化器提前到声明处会
 * 改变求值顺序。
 */
export function tryFoldAdjacentStatement(
  declPath: NodePath<t.VariableDeclaration>,
  hostPath: NodePath<t.Statement>,
  index: number,
  name: string,
  binding: Binding
) {
  const next = getAdjacentStatement(hostPath);

  if (!next || !next.isExpressionStatement()) {
    return false;
  }

  const elements: t.Expression[] = flattenSequenceExpression(
    next.node.expression
  );
  const first = elements[0];

  if (
    !first ||
    !t.isAssignmentExpression(first) ||
    !isUnchainedAssignmentTo(first, name)
  ) {
    return false;
  }

  // 最后一条表达式语句可能构成脚本完成值；把它并入声明会把它变成空值。
  const rest = elements.slice(1);

  if (rest.length === 0 && isProgramCompletionPosition(next)) {
    return false;
  }

  // 同名不代表同一个变量：必须解析到同一个 Binding
  if (!isSameBinding(next.scope, name, binding)) {
    return false;
  }

  const declarators = declPath.node.declarations;

  // 保持求值顺序：如果目标 declarator 后面还有带初始化器的 declarator，
  // 把 <rhs> 提前到声明处会让它先于后面的初始化器执行。
  //
  //     var a, b = f();
  //     a = g();          // 不能合并成 var a = g(), b = f();
  for (let i = index + 1; i < declarators.length; i++) {
    if (declarators[i]?.init) {
      return false;
    }
  }

  if (binding.kind === "let") {
    // let 的声明与赋值必须处于同一个块作用域
    if (next.scope !== binding.scope) {
      return false;
    }

    // TDZ：`let a; a = <init>;` 中 a 已经被初始化为 undefined；
    // 而 `let a = <init>;` 在 <init> 求值期间 a 仍处于 TDZ。
    // 右值必须不执行用户代码，也不读取 a 或后续 declarator。
    const forbidden = new Set([name]);

    for (let i = index + 1; i < declarators.length; i++) {
      const declarator = declarators[i];

      if (declarator) {
        collectPatternNames(declarator.id, forbidden);
      }
    }

    if (
      !isStaticInitializer(first.right, forbidden) ||
      hasUnsafeLetInitializerRead(
        first.right,
        next.scope,
        findProgramPath(next),
        Boolean(next.findParent((parent) => parent.isWithStatement()))
      )
    ) {
      return false;
    }
  }

  // 执行合并
  const target = declarators[index];

  if (!target) {
    return false;
  }

  target.init = first.right;

  if (rest.length === 0) {
    next.remove();
  } else {
    const single = rest[0];
    const replacement =
      rest.length === 1 && single ? single : t.sequenceExpression(rest);

    next.replaceWith(t.expressionStatement(replacement));
  }

  return true;
}

function getAdjacentStatement(hostPath: NodePath<t.Statement>) {
  if (!isStatementListParent(hostPath.parentPath)) {
    return null;
  }

  return getNextStatementSibling(hostPath);
}
