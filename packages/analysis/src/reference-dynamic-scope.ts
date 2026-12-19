import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

type CallNode = t.CallExpression | t.NewExpression | t.OptionalCallExpression;

/** direct eval / Function 构造器 / with 会改写作用域或对象形状，拒绝静态目标。 */
export function dynamicScopeReason(callPath: NodePath<CallNode>) {
  const programPath = callPath.findParent((path) => path.isProgram());

  if (!programPath || !t.isProgram(programPath.node)) {
    return null;
  }

  // SAFETY: the `t.isProgram()` guard above proves the resolved node is a Program.
  const programNodePath = programPath as NodePath<t.Program>;
  const taint = collectGlobalTaint(programNodePath);

  if (taint.hasDirectEval) {
    return "direct-eval";
  }

  if (taint.hasDynamicCode) {
    return "function-constructor";
  }

  if (taint.hasWith) {
    return "with-statement";
  }

  return null;
}
