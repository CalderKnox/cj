import * as t from "@babel/types";

import { resolveInlineFunction } from "../inline/resolve-function.js";
import { evaluateConstant } from "./evaluator.js";
import { MAX_ALIAS_DEPTH } from "./hybrid-analysis.js";
import { getStaticPropertyKey } from "./literal-lookup.js";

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
 * @param {import("@babel/traverse").NodePath} calleePath
 * @param {(() => object | null) | undefined} getAnalysis
 * @param {number} [depth]
 * @param {{ allowSelfMutation?: boolean }} [options]
 * @returns {{ binding: object | null, functionNode: object, functionPath: object, params: object[] } | null}
 */
export function resolveDecoderFunction(
  calleePath,
  getAnalysis,
  depth = 0,
  options = {}
) {
  if (!calleePath?.node || depth > MAX_ALIAS_DEPTH) {
    return null;
  }

  const direct = resolveInlineFunction(calleePath, options);

  if (direct) {
    return direct;
  }

  if (calleePath.isIdentifier()) {
    return resolveAlias(calleePath, getAnalysis, depth, options);
  }

  if (calleePath.isMemberExpression() && !calleePath.node.optional) {
    return resolveTable(calleePath, getAnalysis, depth, options);
  }

  return null;
}

function resolveAlias(calleePath, getAnalysis, depth, options) {
  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  if (!binding.path?.isVariableDeclarator()) {
    return null;
  }

  const initPath = binding.path.get("init");

  if (!initPath?.node) {
    return null;
  }

  if (!initPath.isIdentifier() && !initPath.isMemberExpression()) {
    return null;
  }

  const analysis = getAnalysis?.() ?? null;

  if (!analysis) {
    return null;
  }

  if (!analysis.provesBindingValue(calleePath)) {
    return null;
  }

  return resolveDecoderFunction(initPath, getAnalysis, depth + 1, options);
}

function resolveTable(calleePath, getAnalysis, depth, options) {
  const key = getStaticPropertyKey(calleePath.node);

  if (key == null || key === "__proto__") {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  if (!binding.path?.isVariableDeclarator()) {
    return null;
  }

  const initPath = binding.path.get("init");

  if (!initPath?.node) {
    return null;
  }

  if (!initPath.isObjectExpression() && !initPath.isArrayExpression()) {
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

  if (!analysis.provesBindingValue(objectPath)) {
    return null;
  }

  if (!analysis.abstractIsReference(objectPath)) {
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
    return resolveDecoderFunction(valuePath, getAnalysis, depth + 1, options);
  }

  return null;
}

function asResolvedFunction(functionPath) {
  const { node } = functionPath;

  if (node.async || node.generator) {
    return null;
  }

  if (!node.params.every((param) => t.isIdentifier(param))) {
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
function findTableValue(initPath, key) {
  if (initPath.isObjectExpression()) {
    let found = null;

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

function staticObjectKey(property) {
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
