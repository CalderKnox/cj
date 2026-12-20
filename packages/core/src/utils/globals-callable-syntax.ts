import type { Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { patternContainsIdentifier as patternContainsTarget } from "./globals-alias-values.js";

const inlineScopeCache = new WeakMap<t.Node, Scope | null>();

/** Resolve the Babel scope of an inline function node, caching the lookup. */
export function inlineFunctionScope(
  node: t.Function,
  fallback: Scope | null | undefined
) {
  if (inlineScopeCache.has(node)) {
    return inlineScopeCache.get(node) ?? null;
  }

  const programPath = fallback?.getProgramParent().path;
  let found: Scope | null = null;

  if (programPath?.isProgram()) {
    programPath.traverse({
      Function(path) {
        if (path.node === node) {
          found = path.scope;
          path.stop();
        }
      },
    });
  }

  inlineScopeCache.set(node, found);

  return found;
}

/** 解开括号与序列表达式，返回末尾表达式节点。 */
export function unwrapExpressionNode(node: t.Node | null | undefined) {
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

    return current;
  }

  return null;
}

type DefaultExpressionsForBinding = (
  pattern: t.Node,
  target: t.Identifier
) => t.Expression[];

/** 收集模式中绑定目标对应的默认值表达式。 */
export const defaultExpressionsForBinding: DefaultExpressionsForBinding = (
  pattern,
  target
) => {
  if (t.isIdentifier(pattern)) {
    return [];
  }

  if (t.isAssignmentPattern(pattern)) {
    return patternContainsTarget(pattern.left, target)
      ? [pattern.right, ...defaultExpressionsForBinding(pattern.left, target)]
      : [];
  }

  if (t.isObjectPattern(pattern)) {
    return pattern.properties.flatMap((property) => {
      if (t.isObjectProperty(property)) {
        return defaultExpressionsForBinding(property.value, target);
      }

      if (t.isRestElement(property)) {
        return defaultExpressionsForBinding(property.argument, target);
      }

      return [];
    });
  }

  if (t.isArrayPattern(pattern)) {
    return pattern.elements.flatMap((element) =>
      element ? defaultExpressionsForBinding(element, target) : []
    );
  }

  if (t.isRestElement(pattern)) {
    return defaultExpressionsForBinding(pattern.argument, target);
  }

  return [];
};

/** 静态解析对象成员键；动态键返回 null。 */
export function staticObjectMemberKey(
  property: t.ObjectProperty | t.ObjectMethod
) {
  if (!property.computed) {
    if (t.isIdentifier(property.key)) {
      return property.key.name;
    }

    if (t.isBigIntLiteral(property.key)) {
      return String(property.key.value);
    }
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  if (t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}

/** 是否为函数声明、内联函数表达式、箭头函数或对象方法。 */
export function isFunctionNode(
  node: t.Node | null | undefined
): node is t.Function {
  return (
    t.isFunctionDeclaration(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isObjectMethod(node)
  );
}
