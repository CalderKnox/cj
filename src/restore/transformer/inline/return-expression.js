import * as t from "@babel/types";

/**
 * 取得函数唯一的 return 表达式路径。
 *
 * 支持：
 * - 箭头函数表达式体；
 * - 只包含一条 `return <expr>;` 的块体。
 *
 * 多语句函数（循环解密等）留给沙箱阶段处理。
 */
export function getReturnExpressionPath(functionPath, functionNode) {
  if (
    t.isArrowFunctionExpression(functionNode) &&
    !t.isBlockStatement(functionNode.body)
  ) {
    return functionPath.get("body");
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

  if (!statement.isReturnStatement() || !statement.node.argument) {
    return null;
  }

  return statement.get("argument");
}
