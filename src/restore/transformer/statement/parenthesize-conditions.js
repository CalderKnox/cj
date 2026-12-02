import * as t from "@babel/types";

/**
 * 为条件位置上的赋值表达式恢复显式括号。
 *
 * `if ((e = f()))` 与 `if (e = f())` 语义完全相同，但 Babel 生成器只保留
 * 语法上必需的括号，会丢掉输入里用于表达“这是有意的赋值”的那层额外括号。
 * 产物因此会触发 oxlint correctness 分类的 `no-cond-assign`，导致 clean
 * 门禁把一份本来等价的输出回退。
 *
 * 该 pass 在 `Program.exit` 末尾把条件测试位置的 `AssignmentExpression`
 * 包进 `ParenthesizedExpression`：
 *
 * - 求值顺序、次数、异常与绑定写入都不变（括号是透明节点）；
 * - 多轮 pipeline 下稳定：下一轮解析后仍会重新加回括号，最终达到固定点；
 * - 不由 lint 结果驱动，也不读取 lint 诊断；它只是恢复源码的分组写法。
 */
export function parenthesizeConditions() {
  return {
    name: "parenthesize-conditions",
    visitor: {
      Program: {
        exit(programPath) {
          programPath.traverse({
            IfStatement(path) {
              wrapTest(path);
            },
            WhileStatement(path) {
              wrapTest(path);
            },
            DoWhileStatement(path) {
              wrapTest(path);
            },
            ForStatement(path) {
              if (path.node.test) {
                wrapTest(path);
              }
            },
            ConditionalExpression(path) {
              wrapTest(path);
            },
          });
        },
      },
    },
  };
}

function wrapTest(path) {
  const test = path.get("test");

  if (!test?.node || !test.isAssignmentExpression()) {
    return;
  }

  test.replaceWith(t.parenthesizedExpression(test.node));
}
