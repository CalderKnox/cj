import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 取得函数唯一的 return 表达式路径。 */
export function getReturnExpressionPath(
  functionPath: NodePath<t.Function>,
  functionNode: t.Function
) {
  if (
    t.isArrowFunctionExpression(functionNode) &&
    !t.isBlockStatement(functionNode.body)
  ) {
    // SAFETY: an arrow body path of an expression-bodied arrow is an Expression.
    return functionPath.get("body") as NodePath<t.Expression>;
  }

  const bodyPath = functionPath.get("body");

  if (!bodyPath.isBlockStatement()) {
    return null;
  }

  const statements = bodyPath.get("body");

  if (statements.length !== 1) {
    return null;
  }

  const statement = statements[0];

  if (!statement?.isReturnStatement() || !statement.node.argument) {
    return null;
  }

  // SAFETY: a ReturnStatement argument path is always an Expression path.
  return statement.get("argument") as NodePath<t.Expression>;
}
