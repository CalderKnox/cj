import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import {
  applyBinaryOperator,
  applyUnaryOperator,
} from "../expression/evaluator.js";

/** 对同一 dispatcher 上下文中的子表达式求值。 */
export type EvaluateStateNode = (
  node: t.Node | null | undefined
) => PrimitiveConstant;

/** 共享字面量和运算语义，其余节点由各 dispatcher 决定如何读取或拒绝。 */
export function evaluateStateNode(
  root: t.Node | null | undefined,
  read: (
    node: t.Node | null | undefined,
    evaluate: EvaluateStateNode
  ) => PrimitiveConstant
) {
  const evaluate: EvaluateStateNode = (node) => {
    if (
      t.isStringLiteral(node) ||
      t.isNumericLiteral(node) ||
      t.isBooleanLiteral(node)
    ) {
      return node.value;
    }
    if (t.isNullLiteral(node)) {
      return null;
    }
    if (t.isParenthesizedExpression(node)) {
      return evaluate(node.expression);
    }
    if (t.isUnaryExpression(node)) {
      return applyUnaryOperator(node.operator, evaluate(node.argument));
    }
    if (t.isBinaryExpression(node)) {
      return applyBinaryOperator(
        node.operator,
        evaluate(node.left),
        evaluate(node.right)
      );
    }
    if (t.isLogicalExpression(node)) {
      const left = evaluate(node.left);
      if (node.operator === "&&") {
        return left && evaluate(node.right);
      }
      if (node.operator === "||") {
        return left || evaluate(node.right);
      }
      return left ?? evaluate(node.right);
    }
    if (t.isConditionalExpression(node)) {
      return evaluate(node.test)
        ? evaluate(node.consequent)
        : evaluate(node.alternate);
    }
    return read(node, evaluate);
  };
  return evaluate(root);
}
