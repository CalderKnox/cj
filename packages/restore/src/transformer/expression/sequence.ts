import * as t from "@babel/types";

/** 把嵌套逗号表达式按求值顺序展平。 */
export function flattenSequenceExpression(node: t.Expression) {
  const out: t.Expression[] = [];
  const stack: t.Expression[] = [node];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    if (t.isSequenceExpression(current)) {
      for (let index = current.expressions.length - 1; index >= 0; index--) {
        const expression = current.expressions[index];

        if (expression) {
          stack.push(expression);
        }
      }

      continue;
    }

    out.push(current);
  }

  return out;
}
