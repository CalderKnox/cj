import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isArithmeticBody } from "@cj/core/shared/ast-predicates.js";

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
  isIdentityCallThrough,
  isPureCallThrough,
} from "./identity-call-through.js";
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
        exit(path: NodePath<t.CallExpression>) {
          inlineCall(path);
        },
      },
    },
  };
}

function inlineCall(callPath: NodePath<t.CallExpression>) {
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

  const identityCallThrough = isIdentityCallThrough(
    returnExpressionPath,
    params
  );
  const pureCallThrough =
    !identityCallThrough && isPureCallThrough(returnExpressionPath, params);

  if (
    !identityCallThrough &&
    !pureCallThrough &&
    !isPureSmallExpression(returnExpressionPath)
  ) {
    return;
  }

  const paramBindings = new Set<Binding>();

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
      callPath,
      { allowNonConstantReferences: pureCallThrough }
    )
  ) {
    return;
  }

  const argumentNodes = identityCallThrough
    ? getCallThroughArgumentNodes(callPath, params)
    : pureCallThrough
      ? getLiteralOnlyArgumentNodes(callPath, params)
      : getInlineArguments(callPath, params, returnExpressionPath);

  if (!argumentNodes) {
    return;
  }

  const substitutions = buildSubstitutions(params, argumentNodes);

  const inlined = substituteExpression(
    returnExpressionPath.node,
    substitutions
  );

  if (!inlined) {
    return;
  }

  // SAFETY: simplifyInlinedExpression() returns an AST expression or null; its
  // literal-table branch is typed as `object` only because that helper is still
  // on the checked JavaScript boundary.
  const simplified = simplifyInlinedExpression(
    inlined,
    returnExpressionPath.scope,
    callPath
  ) as t.Expression | null;

  // 常量实参通常应化简成字面量 / 查表结果；纯算术体（参数或已初始化
  // 标识符实参）即使无法进一步化简，替换后的表达式也已被证明安全。
  const replacement: t.Expression | null =
    simplified ??
    (identityCallThrough ||
    pureCallThrough ||
    isArithmeticBody(returnExpressionPath, params)
      ? inlined
      : null);

  if (!replacement) {
    return;
  }

  if (!canReplaceWithStringLiteral(callPath, replacement)) {
    return;
  }

  callPath.replaceWith(replacement);
}

function buildSubstitutions(
  params: readonly t.Identifier[],
  argumentNodes: readonly t.Expression[]
) {
  const substitutions = new Map<string, t.Expression>();

  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];
    const argument = argumentNodes[index];

    if (param && argument) {
      substitutions.set(param.name, argument);
    }
  }

  return substitutions;
}

/**
 * 恒等 call-through 的实参：只接受字面量与普通标识符。
 *
 * 这些表达式在内联后会移动到“被调 / 实参”位置，但求值时机与顺序不变
 * （标识符读取仍发生在调用之前，字面量没有副作用）。成员表达式会改变
 * 被调函数的 `this`，因此拒绝。
 */
function getCallThroughArgumentNodes(
  callPath: NodePath<t.CallExpression>,
  params: readonly t.Identifier[]
) {
  const args = callPath.get("arguments");

  if (args.length !== params.length || args.length > 8) {
    return null;
  }

  const nodes: t.Expression[] = [];

  for (const argumentPath of args) {
    if (!argumentPath?.node || argumentPath.isSpreadElement()) {
      return null;
    }

    if (argumentPath.isIdentifier()) {
      // 实参可能被替换到“被调”位置；`eval` 在调用语法位置会被引擎当作
      // 直接 eval，作用域与原始间接调用不同，必须拒绝。
      if (argumentPath.node.name === "eval") {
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

/**
 * 纯偏移 call-through 的实参：必须是字面量。
 *
 * 字面量没有副作用、不会抛错，因此形参可以在表达式任意位置使用，未使用
 * 形参对应的实参也可以安全丢弃。
 */
function getLiteralOnlyArgumentNodes(
  callPath: NodePath<t.CallExpression>,
  params: readonly t.Identifier[]
) {
  const args = callPath.get("arguments");

  if (args.length !== params.length || args.length > 8) {
    return null;
  }

  const nodes: t.Expression[] = [];

  for (const argumentPath of args) {
    if (!argumentPath?.node || argumentPath.isSpreadElement()) {
      return null;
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

/**
 * 内联实参：
 * - 优先使用完全常量实参（现有行为）；
 * - 否则，仅当返回表达式是“只对参数 / 字面量做运算”的纯算术体时，允许
 *   已初始化绑定标识符与字面量实参。此时实参读取无副作用、不会抛错，
 *   替换不会改变求值顺序或副作用。
 */
function getInlineArguments(
  callPath: NodePath<t.CallExpression>,
  params: readonly t.Identifier[],
  returnExpressionPath: NodePath<t.Expression>
) {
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

  const nodes: t.Expression[] = [];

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
