import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { isBindingInitializedBefore } from "./binding-initialization.js";
import { getConstantArgumentNodes } from "./constant-arguments.js";
import { isPureSmallExpression } from "./expression-purity.js";
import { validateFreeReferences } from "./free-references.js";
import { resolveInlineFunction } from "./resolve-function.js";
import { getReturnExpressionPath } from "./return-expression.js";
import { simplifyInlinedExpression } from "./simplify-inlined-expression.js";
import { substituteExpression } from "./substitute-expression.js";
import { isInsideWith } from "./with-scope.js";

/**
 * 受限函数内联 / 特化。
 *
 * 目标形态：
 *
 *     function d(i) { return table[i - 0x10]; }
 *     use(d(0x13));        →  use("value")
 *
 * 只处理：
 * - 本地函数声明 / 函数表达式 / 箭头函数绑定；
 * - 单一 return 表达式（多语句 / 循环留给沙箱阶段）；
 * - 纯表达式体：无调用、赋值、this、arguments、嵌套函数、eval、with；
 * - 所有实参是常量；
 * - 自由引用在调用点解析到同一 Binding，且初始化顺序可证明。
 *
 * 内联后必须化简成字面量或常量表读取结果，否则放弃，不留半成品。
 */
export function inlineSimpleFunctions() {
  return {
    name: "inline-simple-functions",
    visitor: {
      CallExpression: {
        exit(path) {
          inlineCall(path);
        },
      },
    },
  };
}

function inlineCall(callPath) {
  if (isInsideWith(callPath)) {
    return;
  }

  const calleePath = callPath.get("callee");

  if (!calleePath.isIdentifier()) {
    return;
  }

  const resolved = resolveInlineFunction(calleePath);

  if (!resolved) {
    return;
  }

  const { binding, functionNode, functionPath, params } = resolved;

  if (isInsideWith(functionPath)) {
    return;
  }

  if (!isBindingInitializedBefore(binding, callPath)) {
    return;
  }

  const returnExpressionPath = getReturnExpressionPath(
    functionPath,
    functionNode
  );

  if (!returnExpressionPath) {
    return;
  }

  if (!isPureSmallExpression(returnExpressionPath)) {
    return;
  }

  const paramBindings = new Set();

  for (const param of params) {
    const paramBinding = returnExpressionPath.scope.getBinding(param.name);

    if (paramBinding) {
      paramBindings.add(paramBinding);
    }
  }

  if (
    !validateFreeReferences(
      returnExpressionPath,
      paramBindings,
      binding,
      callPath
    )
  ) {
    return;
  }

  const argumentNodes = getConstantArgumentNodes(callPath, params);

  if (!argumentNodes) {
    return;
  }

  const substitutions = new Map(
    params.map((param, index) => [param.name, argumentNodes[index]])
  );

  const inlined = substituteExpression(
    returnExpressionPath.node,
    substitutions
  );

  if (!inlined) {
    return;
  }

  const replacement = simplifyInlinedExpression(
    inlined,
    returnExpressionPath.scope,
    callPath
  );

  if (!replacement) {
    return;
  }

  if (!canReplaceWithStringLiteral(callPath, replacement)) {
    return;
  }

  callPath.replaceWith(replacement);
}
