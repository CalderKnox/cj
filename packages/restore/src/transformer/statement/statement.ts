import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 这些父节点的子节点是“语句列表”，可以在其中安全地删除 / 插入语句。
 * SwitchCase 的 `consequent`、StaticBlock 的 `body` 也是列表。
 */
const STATEMENT_LIST_PARENT_TYPES = new Set([
  "Program",
  "BlockStatement",
  "SwitchCase",
  "StaticBlock",
]);

/** 该父节点的子节点是否是语句列表。 */
export function isStatementListParent(parentPath: NodePath | null | undefined) {
  return Boolean(
    parentPath &&
    parentPath.node &&
    STATEMENT_LIST_PARENT_TYPES.has(parentPath.node.type)
  );
}

/** 同一语句列表中的下一条语句路径。 */
export type StatementSiblingPath = NodePath<t.Statement>;

/** 取当前语句在同一个语句列表中的下一条语句。 */
export function getNextStatementSibling(path: NodePath | null | undefined) {
  if (!path || !path.node) {
    return null;
  }

  const next = path.getNextSibling();

  const sibling: StatementSiblingPath | null =
    next && next.node && next.isStatement() ? next : null;

  return sibling;
}

/**
 * 用若干语句替换一条语句。
 *
 * 若原语句位于单语句上下文（例如 `if (c) stmt;` 或循环体），
 * 多条语句必须包进一个 BlockStatement，否则 AST 会非法。
 */
export function replaceStatementWithStatements(
  stmtPath: NodePath,
  statements: t.Statement[]
) {
  if (statements.length === 0) {
    removeStatementOrEmpty(stmtPath);

    return;
  }

  if (statements.length === 1) {
    const replacement = statements[0];

    if (replacement) {
      stmtPath.replaceWith(replacement);
    }

    return;
  }

  if (isStatementListParent(stmtPath.parentPath)) {
    stmtPath.replaceWithMultiple(statements);
  } else {
    stmtPath.replaceWith(t.blockStatement(statements));
  }
}

/**
 * 删除一条语句；如果它处于不能为空的单语句位置，则替换成空语句。
 *
 * 注意：不能用 `path.remove()` 处理任意非列表父节点——例如
 * LabeledStatement 会得到 `body: null` 的非法 AST。
 */
export function removeStatementOrEmpty(stmtPath: NodePath | null | undefined) {
  if (!stmtPath || !stmtPath.node) {
    return;
  }

  const parent = stmtPath.parentPath;

  if (isStatementListParent(parent)) {
    stmtPath.remove();

    return;
  }

  // `if (c) stmt; else other;` 的 alternate 可以为 null
  if (
    parent &&
    parent.isIfStatement() &&
    parent.node.alternate === stmtPath.node
  ) {
    parent.node.alternate = null;
    stmtPath.remove();

    return;
  }

  stmtPath.replaceWith(t.emptyStatement());
}
