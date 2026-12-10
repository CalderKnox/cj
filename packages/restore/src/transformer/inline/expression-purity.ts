import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

const MAX_EXPRESSION_NODES = 100;

const UNSUPPORTED_EXPRESSION_TYPES = new Set([
  "CallExpression",
  "OptionalCallExpression",
  "NewExpression",
  "TaggedTemplateExpression",
  "AssignmentExpression",
  "UpdateExpression",
  "ThisExpression",
  "Super",
  "MetaProperty",
  "AwaitExpression",
  "YieldExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "ImportExpression",
  "ObjectMethod",
  "JSXElement",
  "JSXFragment",
]);

/** 内联候选的返回表达式必须“纯且小”。 */
export function isPureSmallExpression(
  returnExpressionPath: NodePath<t.Expression>
) {
  let nodeCount = 0;
  let supported = true;

  t.traverseFast(returnExpressionPath.node, (node) => {
    if (!supported) {
      return;
    }

    nodeCount++;

    if (nodeCount > MAX_EXPRESSION_NODES) {
      supported = false;
      return;
    }

    if (UNSUPPORTED_EXPRESSION_TYPES.has(node.type)) {
      supported = false;
    }

    if (t.isIdentifier(node, { name: "arguments" })) {
      supported = false;
    }
  });

  if (!supported) {
    return false;
  }

  return !returnExpressionPath.findParent((path) => path.isWithStatement());
}
