import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

interface BabelPathLike {
  readonly node: t.Node | null;
}

type PathArrayInput =
  | BabelPathLike
  | readonly BabelPathLike[]
  | null
  | undefined;

/** 将 Babel 子路径查询结果统一为数组，缺失时返回空数组。 */
export function pathArray(value: PathArrayInput) {
  if (!value) {
    return [];
  }

  // SAFETY: every pathArray() call site passes a Babel child-path or child-path list.
  return Array.isArray(value)
    ? ([...value] as NodePath<t.Node | null>[])
    : [value as NodePath<t.Node | null>];
}

/** 提取成员访问或对象属性的静态键名，动态键返回 null。 */
export function staticName(
  node: t.MemberExpression | t.OptionalMemberExpression | t.ObjectProperty
) {
  const key = node.type === "ObjectProperty" ? node.key : node.property;
  if (!node.computed && t.isIdentifier(key)) {
    return key.name;
  }
  if (key.type === "StringLiteral" || key.type === "NumericLiteral") {
    return String(key.value);
  }
  return null;
}

/** 为语句求值提取单个子路径，数组或缺失值返回 null。 */
export function asStatementPath(
  // oxlint-disable-next-line sonarjs/max-union-size -- Babel child lookups return path-or-array unions.
  value: NodePath<t.Node | null> | NodePath[] | null | undefined
) {
  if (!value || Array.isArray(value)) {
    return null;
  }
  return value;
}

/** 检查节点类型名是否以 Expression 结尾。 */
export function isExpressionType(type: unknown): type is string {
  return typeof type === "string" && type.endsWith("Expression");
}
