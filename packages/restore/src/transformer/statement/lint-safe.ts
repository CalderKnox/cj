import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 该表达式放在语句位置不会触发 `no-unused-expressions`。
 *
 * 结构变换把值被丢弃的表达式提升为独立语句时必须使用该白名单：clean 的
 * 差分 oxlint 门禁把新引入的诊断视为失败，`x;` / `tag\`x\`;` 这类语句虽然
 * 语义正确，但会新增 lint 诊断。
 */
export function isLintSafeStatementExpression(node: t.Expression): boolean {
  if (
    t.isAssignmentExpression(node) ||
    t.isUpdateExpression(node) ||
    t.isCallExpression(node) ||
    t.isNewExpression(node) ||
    t.isAwaitExpression(node) ||
    t.isYieldExpression(node)
  ) {
    return true;
  }

  if (t.isUnaryExpression(node) && node.operator === "delete") {
    return true;
  }

  return (
    t.isSequenceExpression(node) &&
    node.expressions.every(isLintSafeStatementExpression)
  );
}

/**
 * 语句是否位于同一语句列表中无条件终止语句（return / throw / break /
 * continue）之后。不可达代码保持原样：拆分只会把一条 `no-unreachable`
 * 诊断变成多条，让差分类 lint 门禁误判为“新引入诊断”。
 */
export function isAfterUnconditionalTerminator(path: NodePath) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  let list: readonly t.Statement[] | null = null;

  if (parent.isSwitchCase()) {
    list = parent.node.consequent;
  } else if (
    parent.isProgram() ||
    parent.isBlockStatement() ||
    parent.isStaticBlock()
  ) {
    list = parent.node.body;
  }

  if (!Array.isArray(list)) {
    return false;
  }

  const index = list.indexOf(path.node);

  for (let i = index - 1; i >= 0; i--) {
    const previous = list[i];

    if (!previous) {
      continue;
    }

    if (t.isEmptyStatement(previous)) {
      continue;
    }

    return (
      t.isReturnStatement(previous) ||
      t.isThrowStatement(previous) ||
      t.isBreakStatement(previous) ||
      t.isContinueStatement(previous)
    );
  }

  return false;
}
