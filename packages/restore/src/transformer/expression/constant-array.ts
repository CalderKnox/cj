import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import { evaluateConstant } from "./evaluator.js";
import type { LiteralValue } from "./literal-node.js";

/** 常量数组元素：原始值或嵌套的常量数组。 */
type ConstantValue = LiteralValue | ConstantValue[];

const MAX_LENGTH = 4096;
const MAX_DEPTH = 8;

/** 以宿主 `Array.prototype.slice` 语义截取常量数组。 */
type SliceArray = (
  array: ConstantValue[],
  ...args: ConstantValue[]
) => ConstantValue[];

const sliceArray: SliceArray = Function.prototype.call.bind(
  Array.prototype.slice
);

/**
 * 静态解析“常量数组表达式”，支持：
 *
 *     [1, 2, 3]
 *     [...TABLE.slice(0, 2), 3]
 *     [...sliceHelper(0, 2), 3]        // helper: return TABLE.slice(a, b)
 *     [...OTHER_ARRAY]
 *
 * 只读取字面量 / 只读常量表，绝不执行输入。无法证明时返回 `null`。
 * 主要用于还原控制流平坦化里由 `slice` 拼出的状态向量。
 */
export const resolveConstantArray: (
  path: NodePath<t.Node | null> | null | undefined,
  depth?: number
) => ConstantValue[] | null = (path, depth = 0) => {
  if (!path?.node || depth > MAX_DEPTH) {
    return null;
  }

  if (path.isArrayExpression()) {
    return resolveArrayElements(path, depth);
  }

  if (path.isIdentifier()) {
    return resolveIdentifierArray(path, depth);
  }

  return null;
};

function resolveArrayElements(
  path: NodePath<t.ArrayExpression>,
  depth: number
) {
  const values: ConstantValue[] = [];

  for (const elementPath of path.get("elements")) {
    if (!elementPath?.node) {
      return null;
    }

    let elements;

    if (elementPath.isSpreadElement()) {
      elements = resolveSpreadElement(elementPath.get("argument"), depth);
    } else {
      const element = resolveArrayElement(elementPath);

      elements = element === null ? null : [element];
    }

    if (!elements) {
      return null;
    }

    values.push(...elements);

    if (values.length > MAX_LENGTH) {
      return null;
    }
  }

  return values;
}

function resolveArrayElement(path: NodePath) {
  if (path.isArrayExpression()) {
    // 嵌套数组作为元素：作为整体值保留，不做展开。
    return resolveConstantArray(path, 1);
  }

  if (path.isSpreadElement()) {
    return null;
  }

  const result = evaluateConstant(path.node);

  if (!result.ok) {
    return null;
  }

  return result.value;
}

function resolveSpreadElement(path: NodePath, depth: number) {
  if (!path?.node) {
    return null;
  }

  if (path.isArrayExpression()) {
    return resolveConstantArray(path, depth + 1);
  }

  if (path.isIdentifier()) {
    return resolveIdentifierArray(path, depth);
  }

  if (path.isCallExpression()) {
    return resolveSliceCall(path, depth);
  }

  return null;
}

function resolveIdentifierArray(path: NodePath<t.Identifier>, depth: number) {
  const binding = path.scope.getBinding(path.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  const declarator = findDeclarator(binding);

  if (!declarator) {
    return null;
  }

  const initPath = declarator.get("init");

  if (!initPath?.isArrayExpression()) {
    return null;
  }

  // 标识符引用的表必须通过只读常量表契约：未重赋值、所有引用只读。
  if (!safeLiteralTableForBinding(binding)) {
    return null;
  }

  return resolveConstantArray(initPath, depth + 1);
}

/**
 * 解析 `TABLE.slice(a, b)` 与 `sliceHelper(a, b)` 两类调用。
 *
 * helper 必须是单 return 的本地函数，return 表达式形如
 * `TABLE.slice(x, y)`；实参全部可静态求值。
 */
function resolveSliceCall(callPath: NodePath<t.CallExpression>, depth: number) {
  const calleePath = callPath.get("callee");

  if (!calleePath?.node) {
    return null;
  }

  if (calleePath.isMemberExpression()) {
    if (!isSliceMember(calleePath)) {
      return null;
    }

    const array = resolveConstantArray(calleePath.get("object"), depth + 1);

    if (!array) {
      return null;
    }

    return sliceValues(array, callPath.get("arguments"));
  }

  if (!calleePath.isIdentifier()) {
    return null;
  }

  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  const functionPath = functionPathOf(binding);

  if (!functionPath) {
    return null;
  }

  const returnExpression = singleReturnExpression(functionPath.node);

  if (!returnExpression) {
    return null;
  }

  const returnPath = functionPath.get("body.body.0.argument");

  if (!returnPath?.isCallExpression()) {
    return null;
  }

  const returnCalleePath = returnPath.get("callee");

  if (
    !returnCalleePath.isMemberExpression() ||
    !isSliceMember(returnCalleePath)
  ) {
    return null;
  }

  const arrayPath = returnCalleePath.get("object");

  // 形参 -> 实参的静态替换：只接受简单标识符形参 + 常量实参。
  const params = functionPath.node.params;
  const args = callPath.get("arguments");

  if (params.length !== args.length) {
    return null;
  }

  const bindings = new Map<string, ConstantValue>();

  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    const argument = args[i];

    if (!t.isIdentifier(param) || !argument || argument.isSpreadElement()) {
      return null;
    }

    const value = evaluateConstant(argument.node);

    if (!value.ok) {
      return null;
    }

    bindings.set(param.name, value.value);
  }

  const array = resolveConstantArray(arrayPath, depth + 1);

  if (!array) {
    return null;
  }

  return sliceValues(array, returnPath.get("arguments"), bindings);
}

/**
 * 解析 slice 的调用实参：位置实参可以是字面量或已绑定的形参名。
 */
function sliceValues(
  array: ConstantValue[],
  argumentPaths: NodePath[],
  bindings = new Map<string, ConstantValue>()
) {
  const values: ConstantValue[] = [];

  for (const argumentPath of argumentPaths) {
    if (argumentPath.isSpreadElement()) {
      return null;
    }

    const value = evaluateBound(argumentPath, bindings);

    if (value === null) {
      return null;
    }

    values.push(value);
  }

  return sliceArray(array, ...values);
}

function evaluateBound(path: NodePath, bindings: Map<string, ConstantValue>) {
  const result = evaluateConstant(path.node);

  if (result.ok) {
    return result.value;
  }

  if (path.isIdentifier() && bindings.has(path.node.name)) {
    return bindings.get(path.node.name);
  }

  return null;
}

/** 表达式里的标识符若指向另一张只读常量表，先替换为该表的字面量。 */

function isSliceMember(memberPath: NodePath<t.MemberExpression>) {
  const property = memberPath.node.property;

  if (memberPath.node.computed) {
    return t.isStringLiteral(property) && property.value === "slice";
  }

  return t.isIdentifier(property, { name: "slice" });
}

function functionPathOf(binding: Binding) {
  if (binding.path.isFunctionDeclaration()) {
    return binding.path;
  }

  if (binding.path.isVariableDeclarator()) {
    const initPath = binding.path.get("init");

    if (
      initPath.isFunctionExpression() ||
      initPath.isArrowFunctionExpression()
    ) {
      return initPath;
    }
  }

  return null;
}

function singleReturnExpression(node: t.Function) {
  const body = node.body;

  if (t.isExpression(body)) {
    return body;
  }

  if (!t.isBlockStatement(body) || body.body.length !== 1) {
    return null;
  }

  const statement = body.body[0];

  return t.isReturnStatement(statement) ? statement.argument : null;
}

function findDeclarator(binding: Binding) {
  if (binding.path.isVariableDeclarator()) {
    return binding.path;
  }

  if (binding.path.isVariableDeclaration()) {
    for (const candidate of binding.path.get("declarations")) {
      if (candidate.node.id === binding.identifier) {
        return candidate;
      }
    }
  }

  return null;
}
