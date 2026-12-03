import * as t from "@babel/types";

import { evaluateConstant } from "../expression/evaluator.js";
import { toLiteralNode } from "../expression/literal-node.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import {
  isBindingInitializedBefore,
  isBindingInitializedBeforeUse,
} from "./binding-initialization.js";
import { getConstantArgumentNodes } from "./constant-arguments.js";
import { isPureSmallExpression } from "./expression-purity.js";
import { validateFreeReferences } from "./free-references.js";
import {
  resolveInlineFunction,
  resolvePoolMethod,
} from "./resolve-function.js";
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

  const resolved = calleePath.isIdentifier()
    ? resolveInlineFunction(calleePath)
    : resolvePoolMethod(calleePath);

  if (!resolved) {
    return;
  }

  const { binding, functionNode, functionPath, params } = resolved;

  if (isInsideWith(functionPath)) {
    return;
  }

  const initBinding = binding ?? resolved.containerBinding;

  if (
    !initBinding ||
    (!isBindingInitializedBefore(initBinding, callPath) &&
      !isBindingInitializedBeforeUse(initBinding, callPath))
  ) {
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

  const argumentNodes = getInlineArguments(
    callPath,
    params,
    returnExpressionPath
  );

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

  // 常量实参通常应化简成字面量 / 查表结果；纯算术体（参数或已初始化
  // 标识符实参）即使无法进一步化简，替换后的表达式也已被证明安全。
  const replacement =
    simplifyInlinedExpression(inlined, returnExpressionPath.scope, callPath) ??
    (isArithmeticBody(returnExpressionPath, params) ? inlined : null);

  if (!replacement) {
    return;
  }

  if (!canReplaceWithStringLiteral(callPath, replacement)) {
    return;
  }

  callPath.replaceWith(replacement);
}

/**
 * 内联实参：
 * - 优先使用完全常量实参（现有行为）；
 * - 否则，仅当返回表达式是“只对参数 / 字面量做运算”的纯算术体时，允许
 *   已初始化绑定标识符与字面量实参。此时实参读取无副作用、不会抛错，
 *   替换不会改变求值顺序或副作用。
 */
function getInlineArguments(callPath, params, returnExpressionPath) {
  const constant = getConstantArgumentNodes(callPath, params);

  if (constant) {
    return constant;
  }

  if (!isArithmeticBody(returnExpressionPath, params)) {
    return null;
  }

  const args = callPath.get("arguments");

  if (args.length !== params.length || args.length > 8) {
    return null;
  }

  const nodes = [];

  for (const argumentPath of args) {
    if (argumentPath.isSpreadElement()) {
      return null;
    }

    if (argumentPath.isIdentifier()) {
      const binding = argumentPath.scope.getBinding(argumentPath.node.name);

      if (!binding || !isBindingInitializedBeforeUse(binding, callPath)) {
        return null;
      }

      nodes.push(t.cloneNode(argumentPath.node, true));
      continue;
    }

    const value = evaluateConstant(argumentPath.node);

    if (!value.ok) {
      return null;
    }

    const node = toLiteralNode(value.value);

    if (!node) {
      return null;
    }

    nodes.push(node);
  }

  return nodes;
}

/** 返回表达式是否只由参数 / 原始字面量与纯算术运算组成。 */
function isArithmeticBody(returnExpressionPath, params) {
  const names = new Set(params.map((param) => param.name));
  let ok = true;

  // traverseFast 包含根节点，避免裸 `return a` / `return a + 1` 漏检。
  t.traverseFast(returnExpressionPath.node, (node) => {
    if (!ok) {
      return;
    }

    if (t.isIdentifier(node)) {
      if (!names.has(node.name)) {
        ok = false;
      }

      return;
    }

    if (t.isUnaryExpression(node)) {
      // `delete a` 变成 `delete x` 后，在 strict 调用方中是语法错误。
      if (node.operator === "delete") {
        ok = false;
      }

      return;
    }

    if (
      t.isStringLiteral(node) ||
      t.isNumericLiteral(node) ||
      t.isBooleanLiteral(node) ||
      t.isNullLiteral(node) ||
      t.isBigIntLiteral(node) ||
      t.isTemplateLiteral(node) ||
      t.isTemplateElement(node) ||
      t.isParenthesizedExpression(node) ||
      t.isBinaryExpression(node) ||
      t.isLogicalExpression(node) ||
      t.isConditionalExpression(node) ||
      t.isSequenceExpression(node)
    ) {
      return;
    }

    ok = false;
  });

  return ok;
}
