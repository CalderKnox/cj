import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import { toLiteralNode } from "../expression/literal-node.js";

const MAX_ARGUMENTS = 8;

/**
 * 参数必须是可静态求值的原始常量。返回每个参数对应的安全字面量节点。
 *
 * 额外要求调用参数个数与形参完全一致，避免未使用参数 / 多余实参带来的
 * 求值顺序和副作用问题。
 */
export function getConstantArgumentNodes(callPath, params) {
  const args = callPath.node.arguments;

  if (args.length !== params.length || args.length > MAX_ARGUMENTS) return null;

  const nodes = [];

  for (const argument of args) {
    if (t.isSpreadElement(argument)) return null;

    const result = evaluateConstant(argument);
    if (!result.ok) return null;

    const node = toLiteralNode(result.value);
    if (!node) return null;

    nodes.push(node);
  }

  return nodes;
}
