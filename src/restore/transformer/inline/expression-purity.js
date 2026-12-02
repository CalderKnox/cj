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

/**
 * 内联候选的返回表达式必须是“纯且小”的：不含调用、赋值、this、
 * arguments、嵌套函数等。这样参数替换后可以安全地交给常量折叠 / 查表。
 */
export function isPureSmallExpression(returnExpressionPath) {
  const expression = returnExpressionPath.node;

  let nodeCount = 0;
  let supported = true;

  t.traverseFast(expression, (node) => {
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
