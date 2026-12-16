import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { evaluateConstant } from "./evaluator.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";

const PATTERN_TYPES = new Set([
  "ArrayPattern",
  "ObjectPattern",
  "AssignmentPattern",
  "RestElement",
]);

/** MemberExpression 是否处于“读取”位置（而不是赋值 / 更新 / delete / 模式）。 */
export function isReadUse(memberPath: NodePath) {
  if (
    !t.isMemberExpression(memberPath.node) &&
    !t.isOptionalMemberExpression(memberPath.node)
  ) {
    return false;
  }

  // 解构赋值目标里也可能出现 MemberExpression，例如 `[arr[0]] = x`
  let ancestor: NodePath | null = memberPath.parentPath;

  while (ancestor) {
    // 之前的 pass 可能移除 / 替换节点，留下 node 为 null 的路径；
    // 这种状态无法证明读取安全，按“非纯读取”处理。
    if (!ancestor.node) {
      return false;
    }

    if (PATTERN_TYPES.has(ancestor.node.type)) {
      return false;
    }

    if (ancestor.isStatement()) {
      break;
    }

    ancestor = ancestor.parentPath;
  }

  let current: NodePath = memberPath;
  let parent = memberPath.parentPath;

  while (
    parent?.isParenthesizedExpression() &&
    parent.node.expression === current.node
  ) {
    current = parent;
    parent = parent.parentPath;
  }

  if (!parent || !parent.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === current.node) {
    return false;
  }

  if (parent.isUpdateExpression() && parent.node.argument === current.node) {
    return false;
  }

  if (
    parent.isUnaryExpression({ operator: "delete" }) &&
    parent.node.argument === current.node
  ) {
    return false;
  }

  if (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === current.node
  ) {
    return false;
  }

  return true;
}

/** 取得 `obj[key]` 的静态属性键；无法静态确定时返回 null。 */
export function getStaticPropertyKey(
  memberNode: t.MemberExpression | t.OptionalMemberExpression
) {
  if (!memberNode.computed) {
    return t.isIdentifier(memberNode.property)
      ? memberNode.property.name
      : null;
  }

  const result = evaluateConstant(memberNode.property);

  if (!result.ok) {
    return null;
  }

  return propertyKeyFromValue(result.value);
}

/**
 * 解析数组字面量的自身属性。
 *
 * 只处理：
 * - `length`（无 spread）；
 * - 位于数组边界内的数字索引（自身元素）。
 *
 * 越界索引可能是不可见的原型属性，缺失属性同理，因此不折叠。
 */
export function resolveArrayLiteralProperty(
  arrayNode: t.ArrayExpression,
  key: string
) {
  const { elements } = arrayNode;

  if (elements.some((element) => t.isSpreadElement(element))) {
    return null;
  }

  // 数组字面量会求值全部元素。只有每个非空洞元素都是自包含常量时，
  // 替换成员读取才不丢失副作用（例如 `[n++].length` 不能折叠成 1）。
  if (
    !elements.every(
      (element) => element == null || resolveConstantNode(element) != null
    )
  ) {
    return null;
  }

  if (key === "length") {
    return t.numericLiteral(elements.length);
  }

  const index = arrayIndexFromKey(key);

  if (index == null || index >= elements.length) {
    return null;
  }

  const element = elements[index];

  if (element == null) {
    return null;
  }

  return resolveConstantNode(element);
}

/** 解析对象字面量的自身数据属性；缺失 / 访问器 / spread 一律不折叠。 */
export function resolveObjectLiteralProperty(
  objectNode: t.ObjectExpression,
  key: string
) {
  const entries = new Map<string, t.Expression>();

  for (const property of objectNode.properties) {
    if (!t.isObjectProperty(property)) {
      return null;
    } // spread / method / getter / setter

    const propertyKey = getObjectPropertyKey(property);

    if (propertyKey == null || propertyKey === "__proto__") {
      return null;
    }

    const value = resolveConstantNode(property.value);

    if (value == null) {
      return null;
    }

    // 重复键：后者覆盖前者（与对象字面量语义一致）
    entries.set(propertyKey, value);
  }

  // 缺失键不要折叠成 undefined：它可能来自原型链
  return entries.get(key) ?? null;
}

/** 解析字符串字面量的 length / 数字索引。 */
export function resolveStringLiteralProperty(
  stringNode: t.StringLiteral,
  key: string
) {
  const { value } = stringNode;

  if (key === "length") {
    return t.numericLiteral(value.length);
  }

  const index = arrayIndexFromKey(key);

  if (index == null || index >= value.length) {
    return null;
  }

  const character = value[index];

  return character === undefined ? null : t.stringLiteral(character);
}

function resolveConstantNode(node: t.Node | null | undefined) {
  if (!node) {
    return null;
  }

  const result = evaluateConstant(node);

  if (!result.ok) {
    return null;
  }

  return toLiteralNode(result.value);
}

/** 读取对象属性的静态键（标识符 / 字符串 / 数字 / BigInt），动态键返回 null。 */
export function getObjectPropertyKey(property: t.ObjectProperty) {
  if (property.computed) {
    const result = evaluateConstant(property.key);

    if (!result.ok) {
      return null;
    }

    return propertyKeyFromValue(result.value);
  }

  const { key } = property;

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

function propertyKeyFromValue(value: LiteralValue) {
  if (typeof value === "symbol") {
    return null;
  }

  if (typeof value === "string") {
    return value;
  }

  return String(value); // number / bigint / boolean / null / undefined
}

function arrayIndexFromKey(key: string) {
  if (!/^(?:0|[1-9]\d*)$/.test(key)) {
    return null;
  }

  const index = Number(key);

  return Number.isSafeInteger(index) ? index : null;
}
