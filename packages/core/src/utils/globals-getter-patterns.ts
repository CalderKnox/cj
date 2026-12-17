import * as t from "@babel/types";

import {
  UNKNOWN_VALUE_NODE,
  isUnknownValueNode,
} from "./globals-alias-values.js";

/** Getter 局部绑定表：绑定名到可能的表达式来源列表。 */
export type GetterLocalValueMap = Map<string, t.Node[]>;

/** 静态解析对象属性键；动态键返回 null。 */
export function staticPatternKey(property: t.ObjectProperty | t.ObjectMethod) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  if (t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}

/** 解开括号 / 序列 / 简单赋值，返回最内层可能来源表达式。 */
export function unwrapPatternSource(node: t.Node | null | undefined) {
  let current = node;

  while (current) {
    if (t.isParenthesizedExpression(current)) {
      current = current.expression;
      continue;
    }

    if (t.isSequenceExpression(current)) {
      const last = current.expressions.at(-1);

      if (!last) {
        return null;
      }

      current = last;
      continue;
    }

    if (t.isAssignmentExpression(current) && current.operator === "=") {
      current = current.right;
      continue;
    }

    return current;
  }

  return null;
}

function combinePatternSources(left: t.Node[] | null, right: t.Node[] | null) {
  const leftValues = left ?? [UNKNOWN_VALUE_NODE];
  const rightValues = right ?? [UNKNOWN_VALUE_NODE];
  return [...leftValues, ...rightValues];
}

function extractObjectLiteralProperty(node: t.ObjectExpression, key: string) {
  let found: t.Node[] = [];

  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      return null;
    }

    if (t.isObjectMethod(property)) {
      const methodKey = staticPatternKey(property);

      if (methodKey === null || methodKey === key) {
        return null;
      }

      continue;
    }

    if (!t.isObjectProperty(property)) {
      continue;
    }

    const propertyKey = staticPatternKey(property);

    if (propertyKey === null) {
      return null;
    }

    if (propertyKey === key) {
      found = [property.value];
    }
  }

  return found;
}

/** 从数组字面量中取指定下标元素；存在 spread 时返回 null 失败关闭。 */
export function extractArrayLiteralElement(
  node: t.ArrayExpression,
  index: number
) {
  for (let position = 0; position <= index; position += 1) {
    const element = node.elements[position];

    if (position === index) {
      if (!element) {
        return [];
      }

      if (t.isSpreadElement(element)) {
        return null;
      }

      return [element];
    }

    if (element && t.isSpreadElement(element)) {
      return null;
    }
  }

  return [];
}

function patternMemberExpression(
  source: t.Expression,
  key: string,
  computed: boolean
) {
  const simple = !computed && /^[A-Za-z_$][\w$]*$/.test(key);

  return t.memberExpression(
    source,
    simple ? t.identifier(key) : t.stringLiteral(key),
    !simple
  );
}

function localPatternValueSources(
  source: t.Identifier,
  locals: GetterLocalValueMap,
  seen: Set<string>
) {
  if (!locals.has(source.name) || seen.has(source.name) || seen.size >= 8) {
    return null;
  }

  const values = locals.get(source.name) ?? [];
  const nextSeen = new Set(seen);

  nextSeen.add(source.name);

  return { values, seen: nextSeen };
}

/** 从对象模式右值中提取指定键的可能来源；无法静态确定时返回 null。 */
export function extractObjectPatternSources(
  rawSource: t.Node,
  key: string,
  computed: boolean,
  locals: GetterLocalValueMap,
  seen: Set<string>
): t.Node[] | null {
  const source = unwrapPatternSource(rawSource);

  if (!source) {
    return null;
  }

  if (isUnknownValueNode(source)) {
    return null;
  }

  if (t.isConditionalExpression(source)) {
    return combinePatternSources(
      extractObjectPatternSources(
        source.consequent,
        key,
        computed,
        locals,
        seen
      ),
      extractObjectPatternSources(source.alternate, key, computed, locals, seen)
    );
  }

  if (t.isLogicalExpression(source)) {
    return combinePatternSources(
      extractObjectPatternSources(source.left, key, computed, locals, seen),
      extractObjectPatternSources(source.right, key, computed, locals, seen)
    );
  }

  if (t.isObjectExpression(source)) {
    return extractObjectLiteralProperty(source, key);
  }

  if (t.isArrayExpression(source)) {
    const index = arrayPatternIndex(key);

    return index === null ? null : extractArrayLiteralElement(source, index);
  }

  if (t.isIdentifier(source)) {
    const resolved = localPatternValueSources(source, locals, seen);

    if (!resolved) {
      return t.isExpression(source)
        ? [patternMemberExpression(source, key, computed)]
        : null;
    }

    const combined: t.Node[] = [];

    for (const value of resolved.values) {
      if (isUnknownValueNode(value)) {
        return null;
      }

      const extracted = extractObjectPatternSources(
        value,
        key,
        computed,
        locals,
        resolved.seen
      );

      if (!extracted) {
        return null;
      }

      combined.push(...extracted);
    }

    return combined;
  }

  return t.isExpression(source)
    ? [patternMemberExpression(source, key, computed)]
    : null;
}

/** 从数组模式右值中提取指定下标的可能来源；无法静态确定时返回 null。 */
export function extractArrayPatternSources(
  rawSource: t.Node,
  index: number,
  locals: GetterLocalValueMap,
  seen: Set<string>
): t.Node[] | null {
  const source = unwrapPatternSource(rawSource);

  if (!source) {
    return null;
  }

  if (isUnknownValueNode(source)) {
    return null;
  }

  if (t.isConditionalExpression(source)) {
    return combinePatternSources(
      extractArrayPatternSources(source.consequent, index, locals, seen),
      extractArrayPatternSources(source.alternate, index, locals, seen)
    );
  }

  if (t.isLogicalExpression(source)) {
    return combinePatternSources(
      extractArrayPatternSources(source.left, index, locals, seen),
      extractArrayPatternSources(source.right, index, locals, seen)
    );
  }

  if (t.isArrayExpression(source)) {
    return extractArrayLiteralElement(source, index);
  }

  if (t.isObjectExpression(source)) {
    return extractObjectLiteralProperty(source, String(index));
  }

  if (t.isIdentifier(source)) {
    const resolved = localPatternValueSources(source, locals, seen);

    if (!resolved) {
      return t.isExpression(source)
        ? [t.memberExpression(source, t.numericLiteral(index), true)]
        : null;
    }

    const combined: t.Node[] = [];

    for (const value of resolved.values) {
      if (isUnknownValueNode(value)) {
        return null;
      }

      const extracted = extractArrayPatternSources(
        value,
        index,
        locals,
        resolved.seen
      );

      if (!extracted) {
        return null;
      }

      combined.push(...extracted);
    }

    return combined;
  }

  return t.isExpression(source)
    ? [t.memberExpression(source, t.numericLiteral(index), true)]
    : null;
}

/** 规范数组下标键转安全整数；非规范下标返回 null。 */
export function arrayPatternIndex(key: string) {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key))
    ? Number(key)
    : null;
}
