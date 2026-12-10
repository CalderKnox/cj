import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

type ConditionPath =
  | NodePath<t.IfStatement>
  | NodePath<t.WhileStatement>
  | NodePath<t.DoWhileStatement>
  | NodePath<t.ForStatement>
  | NodePath<t.ConditionalExpression>;

/** 为条件位置上的赋值表达式恢复显式括号。 */
export function parenthesizeConditions() {
  return {
    name: "parenthesize-conditions",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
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

function wrapTest(path: ConditionPath) {
  const test = path.get("test");

  if (!test?.node || !test.isAssignmentExpression()) {
    return;
  }

  test.replaceWith(t.parenthesizedExpression(test.node));
}
