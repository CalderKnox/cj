import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { getReturnExpressionPath } from "./return-expression.js";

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
  "SpreadElement",
  "OptionalMemberExpression",
  "ChainExpression",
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

    if (
      t.isUnaryExpression(node, { operator: "delete" }) ||
      t.isIdentifier(node, { name: "arguments" })
    ) {
      supported = false;
    }
  });

  if (!supported) {
    return false;
  }

  return !returnExpressionPath.findParent((path) => path.isWithStatement());
}

/**
 * 返回表达式节点数是否在内联预算内。call-through 形态跳过
 * `isPureSmallExpression` 的类型过滤，但仍需限制体量。
 */
export function isWithinExpressionNodeBudget(node: t.Node) {
  let nodeCount = 0;

  t.traverseFast(node, () => {
    nodeCount += 1;
  });

  return nodeCount <= MAX_EXPRESSION_NODES;
}

/**
 * 池 / 表方法纯度：必须是非 async/generator、只有唯一简单形参且返回体
 * 为纯小表达式。形参默认值 / 解构 / rest 会在调用时执行用户代码，不能
 * 仅凭返回表达式判定为纯。
 */
export function isPureSmallFunction(
  functionPath: NodePath<t.Function>,
  functionNode: t.Function
) {
  if (functionNode.async || functionNode.generator) {
    return false;
  }

  const names = new Set<string>();

  for (const param of functionNode.params) {
    if (!t.isIdentifier(param) || names.has(param.name)) {
      return false;
    }

    names.add(param.name);
  }

  const returnPath = getReturnExpressionPath(functionPath, functionNode);

  return Boolean(returnPath && isPureSmallExpression(returnPath));
}
