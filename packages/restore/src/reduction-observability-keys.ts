import * as t from "@babel/types";

/** 静态键值：字符串 / 数字 / 无插值模板字面量；未知键返回 null。 */
function staticKeyName(node: t.Node | null | undefined = null) {
  let current = node;
  while (current && t.isParenthesizedExpression(current)) {
    current = current.expression ?? null;
  }
  if (t.isStringLiteral(current)) {
    return current.value;
  }
  if (t.isNumericLiteral(current)) {
    return String(current.value);
  }
  if (t.isTemplateLiteral(current) && current.expressions.length === 0) {
    const quasi = current.quasis[0];
    return quasi?.value.cooked ?? quasi?.value.raw ?? null;
  }
  return null;
}

/** 成员 / 属性静态键名：非计算标识符或静态字面量（含计算键）。 */
export function staticPropertyName(
  key: t.Node | null | undefined,
  computed: boolean
) {
  if (!computed && t.isIdentifier(key)) {
    return key.name;
  }
  return staticKeyName(key);
}

/** 表达式级静态键值（字符串 / 数字 / 无插值模板字面量）。 */
export function staticKeyValue(node: t.Node | null | undefined) {
  return staticKeyName(node);
}

/** 对象方法 / 属性节点的静态键名。 */
export function staticPropertyKey(property: t.ObjectMethod | t.ObjectProperty) {
  return staticPropertyName(property.key, property.computed);
}

/** 汇总 Object.assign 各源对象可能写入目标的属性键；未知来源以 null 表示。 */
export function objectAssignSourceProperties(
  args: readonly (t.Expression | t.SpreadElement | t.ArgumentPlaceholder)[]
) {
  const keys: (string | null)[] = [];
  for (const source of args.slice(1)) {
    if (!t.isObjectExpression(source)) {
      keys.push(null);
      continue;
    }
    for (const property of source.properties) {
      if (t.isSpreadElement(property)) {
        keys.push(null);
      } else if (t.isObjectProperty(property) || t.isObjectMethod(property)) {
        keys.push(staticPropertyKey(property));
      }
    }
  }
  return keys;
}
