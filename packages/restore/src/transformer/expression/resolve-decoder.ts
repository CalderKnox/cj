import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isNonWritableGlobalBinding } from "@cj/core/utils/scope.js";

import { resolveInlineFunction } from "../inline/resolve-function.js";
import type { ResolvedSandboxFunction } from "./decoder-source.js";
import { evaluateConstant } from "./evaluator.js";
import { MAX_ALIAS_DEPTH } from "./hybrid-analysis.js";
import { getStaticPropertyKey } from "./literal-lookup.js";

/** 由混合分析提供的解码器证明能力。 */
export interface DecoderAnalysis {
  provesBindingValue: (path: NodePath) => boolean;
  hasObjectMutation: (binding: Binding) => boolean;
  hasObjectEscape: (binding: Binding) => boolean;
  abstractIsReference: (path: NodePath) => boolean;
}

interface ResolveDecoderOptions {
  readonly allowSelfMutation?: boolean;
}

/**
 * 把解码被调表达式解析为“可执行的本地函数”。
 *
 * 在原有的直接函数绑定之外，额外支持两类常见混淆形态；两者都必须先
 * 通过混合分析（数据流唯一到达定义 + 抽象解释引用值 + 符号可达性）：
 *
 *     var d = dec;            d("...", k)      // 常量别名链
 *     var T = { a: dec };     T.a("...", k)    // 常量池 / 分派表
 *     var A = [dec];          A[0]("...", k)
 *
 * 常量池对象一旦存在属性写入 / `Object.assign` / `Reflect.set` 等改写，
 * 就整体放弃；别名链有长度上限并做循环检测。
 *
 */
export const resolveDecoderFunction: (
  calleePath: NodePath,
  getAnalysis?: () => DecoderAnalysis | null,
  depth?: number,
  options?: ResolveDecoderOptions
) => ResolvedSandboxFunction | null = (
  calleePath,
  getAnalysis,
  depth = 0,
  options = {}
) => {
  if (!calleePath?.node || depth > MAX_ALIAS_DEPTH) {
    return null;
  }

  if (calleePath.isIdentifier()) {
    const binding = calleePath.scope.getBinding(calleePath.node.name);

    // `var NaN = fn` / `var undefined = ...` do not overwrite the non-writable
    // global property; resolving them as local functions / tables would fold
    // calls that throw at runtime.
    if (isNonWritableGlobalBinding(binding)) {
      return null;
    }
  }

  // SAFETY: resolveInlineFunction() returns the resolved-function contract below.
  const direct = calleePath.isIdentifier()
    ? (resolveInlineFunction(
        calleePath,
        options
      ) as ResolvedSandboxFunction | null)
    : null;

  if (direct) {
    return direct;
  }

  if (calleePath.isIdentifier()) {
    return resolveAlias(calleePath, getAnalysis, depth, options);
  }

  if (calleePath.isMemberExpression()) {
    return resolveTable(calleePath, getAnalysis, depth, options);
  }

  return null;
};

function resolveAlias(
  calleePath: NodePath<t.Identifier>,
  getAnalysis: (() => DecoderAnalysis | null) | undefined,
  depth: number,
  options: ResolveDecoderOptions
) {
  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding || !binding.constant || !binding.path?.isVariableDeclarator()) {
    return null;
  }

  const initPath = binding.path.get("init");

  if (
    !initPath?.node ||
    (!initPath.isIdentifier() && !initPath.isMemberExpression())
  ) {
    return null;
  }

  const analysis = getAnalysis?.() ?? null;

  if (!analysis || !analysis.provesBindingValue(calleePath)) {
    return null;
  }

  const resolved: ResolvedSandboxFunction | null = resolveDecoderFunction(
    initPath,
    getAnalysis,
    depth + 1,
    options
  );

  return resolved;
}

function resolveTable(
  calleePath: NodePath<t.MemberExpression>,
  getAnalysis: (() => DecoderAnalysis | null) | undefined,
  depth: number,
  options: ResolveDecoderOptions
) {
  const key = getStaticPropertyKey(calleePath.node);

  if (key == null || key === "__proto__") {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (
    !binding ||
    isNonWritableGlobalBinding(binding) ||
    !binding.constant ||
    !binding.path?.isVariableDeclarator()
  ) {
    return null;
  }

  const initPath = binding.path.get("init");

  if (
    !initPath?.node ||
    (!initPath.isObjectExpression() && !initPath.isArrayExpression())
  ) {
    return null;
  }

  const analysis = getAnalysis?.() ?? null;

  if (!analysis) {
    return null;
  }

  if (
    analysis.hasObjectMutation(binding) ||
    analysis.hasObjectEscape(binding)
  ) {
    return null;
  }

  if (
    !analysis.provesBindingValue(objectPath) ||
    !analysis.abstractIsReference(objectPath)
  ) {
    return null;
  }

  const valuePath = findTableValue(initPath, key);

  if (!valuePath) {
    return null;
  }

  if (
    valuePath.isFunctionExpression() ||
    valuePath.isArrowFunctionExpression()
  ) {
    return asResolvedFunction(valuePath);
  }

  if (valuePath.isIdentifier() || valuePath.isMemberExpression()) {
    const resolved: ResolvedSandboxFunction | null = resolveDecoderFunction(
      valuePath,
      getAnalysis,
      depth + 1,
      options
    );

    return resolved;
  }

  return null;
}

function asResolvedFunction(
  functionPath: NodePath<t.FunctionExpression | t.ArrowFunctionExpression>
) {
  const { node } = functionPath;

  if (node.async || node.generator) {
    return null;
  }

  const params = node.params.filter((param) => t.isIdentifier(param));

  if (params.length !== node.params.length) {
    return null;
  }

  return {
    binding: null,
    functionNode: node,
    functionPath,
    params: node.params,
  };
}

/**
 * 在对象 / 数组字面量里找静态键对应的值节点。
 *
 * - spread / 方法 / getter / setter / 无法静态求值的计算键一律拒绝；
 * - 对象重复键取最后一个（与 JS 求值语义一致）；
 * - 数组只接受边界内的数字索引。
 */
function findTableValue(
  initPath: NodePath<t.ObjectExpression | t.ArrayExpression>,
  key: string
) {
  if (initPath.isObjectExpression()) {
    let found: NodePath | null = null;

    for (const propertyPath of initPath.get("properties")) {
      if (!propertyPath.isObjectProperty()) {
        return null;
      }

      const propertyKey = staticObjectKey(propertyPath.node);

      if (propertyKey == null || propertyKey === "__proto__") {
        return null;
      }

      if (propertyKey === key) {
        found = propertyPath.get("value");
      }
    }

    return found;
  }

  const elements = initPath.get("elements");

  if (!/^(?:0|[1-9]\d*)$/.test(key)) {
    return null;
  }

  const index = Number(key);

  if (!Number.isSafeInteger(index) || index >= elements.length) {
    return null;
  }

  const element = elements[index];

  if (!element?.node || element.isSpreadElement()) {
    return null;
  }

  return element;
}

function staticObjectKey(property: t.ObjectProperty) {
  const { key } = property;

  if (!property.computed) {
    if (t.isIdentifier(key)) {
      return key.name;
    }

    if (t.isStringLiteral(key)) {
      return key.value;
    }

    if (t.isNumericLiteral(key)) {
      return String(key.value);
    }

    if (t.isBigIntLiteral(key)) {
      return String(key.value);
    }

    return null;
  }

  const result = evaluateConstant(key);

  if (!result.ok) {
    return null;
  }

  const { value } = result;

  if (
    typeof value === "symbol" ||
    (value !== null && typeof value === "object")
  ) {
    return null;
  }

  return String(value);
}
