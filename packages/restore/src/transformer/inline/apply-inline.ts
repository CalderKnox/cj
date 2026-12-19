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
  inlineDynamicScopeReason,
  inlineFactsFor,
  programPathOf,
} from "./program-facts.js";
import type { InlineProgramFacts } from "./program-facts.js";
import { getReturnExpressionPath } from "./return-expression.js";
import { simplifyInlinedExpression } from "./simplify-inlined-expression.js";
import { substituteExpression } from "./substitute-expression.js";
import { isInsideWith } from "./with-scope.js";

interface ResolvedCalleeTarget {
  readonly targetPath: NodePath<t.Function> | null;
  readonly targetNode: t.Function | null;
  readonly params: t.Identifier[] | null;
  readonly binding: Binding | null;
  readonly containerBinding: Binding | null;
}

interface InlineApplicationOptions {
  readonly facts?: InlineProgramFacts;
}

const MAX_ARGUMENTS = 8;

/** 检查已解析的调用目标，返回替换表达式或拒绝原因。 */
export function applyInline(
  callPath: NodePath<t.CallExpression>,
  resolved: ResolvedCalleeTarget,
  options: InlineApplicationOptions = {}
) {
  const { targetPath, targetNode, params, binding, containerBinding } =
    resolved;

  if (!targetPath?.node || !targetNode || !Array.isArray(params)) {
    return failApplication("supported-shape", "missing-target");
  }

  if (targetNode.async || targetNode.generator) {
    return failApplication("supported-shape", "async-or-generator");
  }

  if (!hasUniqueIdentifierParams(params)) {
    return failApplication("supported-shape", "duplicate-parameter");
  }

  // 直接 eval 会在调用者 / 目标作用域链上动态创建或改写绑定，静态自由
  // 引用校验无法证明解析结果；动态代码同理。按当前 AST 现算事实并
  // fail-closed 拒绝，不信任 resolver 之外的陈旧缓存。
  const facts = inlineFactsFor(programPathOf(callPath), options.facts);

  if (!facts) {
    return failApplication("dynamic-scope-clean", "program-unavailable");
  }

  const dynamicReason = inlineDynamicScopeReason(facts.dynamicScope);

  if (dynamicReason) {
    return failApplication("dynamic-scope-clean", dynamicReason);
  }

  if (isInsideWith(callPath) || isInsideWith(targetPath)) {
    return failApplication("dynamic-scope-clean", "with-statement");
  }

  const initBinding = binding ?? containerBinding;

  if (
    !initBinding ||
    (!isBindingInitializedBefore(initBinding, callPath) &&
      !isBindingInitializedBeforeUse(initBinding, callPath))
  ) {
    return failApplication("initialization-order", "tdz");
  }

  const returnExpressionPath = getReturnExpressionPath(targetPath, targetNode);

  if (!returnExpressionPath) {
    return failApplication("supported-shape", "multi-statement-body");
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
    return failApplication("impure-body", "impure-return-expression");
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
      {
        allowNonConstantReferences: pureCallThrough,
        memberWrites: facts.memberWrites,
        dynamicScope: facts.dynamicScope,
      }
    )
  ) {
    return failApplication("capture-free", "capture");
  }

  const argumentNodes = identityCallThrough
    ? getCallThroughArgumentNodes(callPath, params)
    : pureCallThrough
      ? getConstantArgumentNodes(callPath, params)
      : getInlineArgumentNodes(callPath, params, returnExpressionPath);

  if (!argumentNodes) {
    return failApplication("argument-purity", "non-constant");
  }

  const substitutions = buildSubstitutions(params, argumentNodes);

  const inlined = substituteExpression(
    returnExpressionPath.node,
    substitutions
  );

  if (!inlined) {
    return failApplication("supported-shape", "substitution-failed");
  }

  // SAFETY: simplifyInlinedExpression() returns an AST expression or null; its
  // literal-table branch is typed as `object` only because that helper is still
  // on the checked JavaScript boundary.
  const simplified = simplifyInlinedExpression(
    inlined,
    returnExpressionPath.scope,
    callPath,
    { memberWrites: facts.memberWrites }
  ) as t.Expression | null;

  // 常量实参通常应化简成字面量 / 查表结果；纯 call-through 或纯算术体
  // 即使无法进一步化简，替换后的表达式也已被证明安全。
  const replacement: t.Expression | null =
    simplified ??
    (identityCallThrough ||
    pureCallThrough ||
    isArithmeticBody(returnExpressionPath, params)
      ? inlined
      : null);

  if (!replacement) {
    return failApplication("supported-shape", "not-simplifiable");
  }

  if (!canReplaceWithStringLiteral(callPath, replacement)) {
    return failApplication("directive-position", "directive-position");
  }

  return { ok: true as const, replacement };
}

function failApplication(check: string, code: string) {
  return { ok: false as const, check, code };
}

function hasUniqueIdentifierParams(params: readonly t.Node[]) {
  const names = new Set<string>();

  for (const param of params) {
    if (!t.isIdentifier(param) || names.has(param.name)) {
      return false;
    }

    names.add(param.name);
  }

  return true;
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
 */
function getCallThroughArgumentNodes(
  callPath: NodePath<t.CallExpression>,
  params: readonly t.Identifier[]
) {
  // 禁止把间接 eval 改写为直接 eval。
  return collectInlineArguments(
    callPath,
    params,
    (argument) => argument.node.name !== "eval"
  );
}

/**
 * 普通内联实参：优先完全常量；否则只允许“纯算术体 + 已初始化标识符 /
 * 字面量”这一与现有 inline 相同的保守退路。
 */
function getInlineArgumentNodes(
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

  return collectInlineArguments(callPath, params, (argument) => {
    const binding = argument.scope.getBinding(argument.node.name);

    return Boolean(
      binding &&
      !isScriptGlobalObjectBinding(binding) &&
      isBindingInitializedBeforeUse(binding, callPath) &&
      isPrimitiveIdentifierBinding(binding)
    );
  });
}

/**
 * 标识符实参必须静态证明为原始值绑定：对象实参的 ToPrimitive / valueOf
 * 可能带副作用并改写其它实参绑定；内联会把实参读取移动到返回表达式中的
 * 求值位置，改变读取时机。初始化器与全部赋值为原始常量时读取无副作用。
 */
function isPrimitiveIdentifierBinding(binding: Binding) {
  const bindingPath = binding.path;

  if (!bindingPath.isVariableDeclarator()) {
    return false;
  }

  const { id, init } = bindingPath.node;
  const name = binding.identifier?.name;

  if (!name || !t.isIdentifier(id) || id.name !== name) {
    return false;
  }

  if (init && !evaluateConstant(init).ok) {
    return false;
  }

  for (const violation of binding.constantViolations ?? []) {
    if (!isPrimitivePreservingViolation(violation, id.name)) {
      return false;
    }
  }

  return true;
}

function isPrimitivePreservingViolation(violation: NodePath, name: string) {
  const { node } = violation;

  if (t.isUpdateExpression(node)) {
    return t.isIdentifier(node.argument, { name });
  }

  if (t.isAssignmentExpression(node)) {
    return (
      t.isIdentifier(node.left, { name }) && evaluateConstant(node.right).ok
    );
  }

  return false;
}

/**
 * 脚本顶层 `var` / 同名函数声明是全局对象属性；读取可能触发宿主访问器。
 * 内联后参数可能被复制到多个位置或短路跳过，读取次数 / 顺序会改变，
 * 因此这类标识符实参保持原样。
 */
function isScriptGlobalObjectBinding(binding: Binding) {
  const scopePath = binding.scope.path;

  return Boolean(
    scopePath.isProgram() &&
    scopePath.node.sourceType !== "module" &&
    (binding.kind === "var" || binding.kind === "hoisted")
  );
}

function collectInlineArguments(
  callPath: NodePath<t.CallExpression>,
  params: readonly t.Identifier[],
  allowIdentifier: (path: NodePath<t.Identifier>) => boolean
) {
  const args = callPath.get("arguments");

  if (args.length !== params.length || args.length > MAX_ARGUMENTS) {
    return null;
  }

  const nodes: t.Expression[] = [];

  for (const argumentPath of args) {
    if (!argumentPath?.node || argumentPath.isSpreadElement()) {
      return null;
    }

    if (argumentPath.isIdentifier()) {
      if (!allowIdentifier(argumentPath)) {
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
