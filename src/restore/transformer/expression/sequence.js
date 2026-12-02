import * as t from "@babel/types";

/**
 * 把嵌套的逗号表达式展平成按求值顺序排列的表达式数组。
 *
 * `(a, (b, c))` 与 `((a, b), c)` 都展平为 `[a, b, c]`。
 * 逗号表达式满足左结合且每一步只依赖求值顺序，所以展平是语义保持的。
 *
 * 使用显式栈而不是递归，避免超长逗号链（混淆代码里很常见）爆栈。
 */
export function flattenSequenceExpression(node) {
  const out = [];
  const stack = [node];

  while (stack.length > 0) {
    const current = stack.pop();

    if (t.isSequenceExpression(current)) {
      // 栈是后进先出，倒序压栈才能保持从左到右的求值顺序
      for (let i = current.expressions.length - 1; i >= 0; i--) {
        stack.push(current.expressions[i]);
      }

      continue;
    }

    out.push(current);
  }

  return out;
}
