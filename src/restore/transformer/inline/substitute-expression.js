import * as t from "@babel/types";

/**
 * 深拷贝表达式，同时把参数名替换成常量实参节点。
 *
 * 只支持纯表达式子集（调用方已用 isPureSmallExpression 过滤），因此不需要
 * 处理嵌套函数作用域 / 变量遮蔽。
 */
export function substituteExpression(node, substitutions) {
  try {
    return substitute(node, substitutions);
  } catch {
    return null;
  }
}

function substitute(node, substitutions) {
  if (node == null) {
    return null;
  }

  if (t.isIdentifier(node)) {
    const replacement = substitutions.get(node.name);

    return replacement ? t.cloneNode(replacement, true) : t.cloneNode(node);
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node) ||
    t.isRegExpLiteral(node)
  ) {
    return t.cloneNode(node, true);
  }

  switch (node.type) {
    case "ParenthesizedExpression": {
      return t.parenthesizedExpression(
        substitute(node.expression, substitutions)
      );
    }

    case "UnaryExpression": {
      const argument = substitute(node.argument, substitutions);

      return argument
        ? t.unaryExpression(node.operator, argument, node.prefix)
        : null;
    }

    case "BinaryExpression": {
      const left = substitute(node.left, substitutions);
      const right = substitute(node.right, substitutions);

      return left && right
        ? t.binaryExpression(node.operator, left, right)
        : null;
    }

    case "LogicalExpression": {
      const left = substitute(node.left, substitutions);
      const right = substitute(node.right, substitutions);

      return left && right
        ? t.logicalExpression(node.operator, left, right)
        : null;
    }

    case "ConditionalExpression": {
      const test = substitute(node.test, substitutions);
      const consequent = substitute(node.consequent, substitutions);
      const alternate = substitute(node.alternate, substitutions);

      return test && consequent && alternate
        ? t.conditionalExpression(test, consequent, alternate)
        : null;
    }

    case "SequenceExpression": {
      const expressions = [];

      for (const expression of node.expressions) {
        const substituted = substitute(expression, substitutions);

        if (!substituted) {
          return null;
        }

        expressions.push(substituted);
      }

      return t.sequenceExpression(expressions);
    }

    case "TemplateLiteral": {
      const expressions = [];

      for (const expression of node.expressions) {
        const substituted = substitute(expression, substitutions);

        if (!substituted) {
          return null;
        }

        expressions.push(substituted);
      }

      const quasis = node.quasis.map((quasi) => t.cloneNode(quasi, true));

      return t.templateLiteral(quasis, expressions);
    }

    case "CallExpression": {
      return substituteCallExpression(node, substitutions);
    }

    case "ArrayExpression": {
      const elements = [];

      for (const element of node.elements) {
        if (element == null) {
          elements.push(null);
        } else if (t.isSpreadElement(element)) {
          const argument = substitute(element.argument, substitutions);

          if (!argument) {
            return null;
          }

          elements.push(t.spreadElement(argument));
        } else {
          const substituted = substitute(element, substitutions);

          if (!substituted) {
            return null;
          }

          elements.push(substituted);
        }
      }

      return t.arrayExpression(elements);
    }

    case "ObjectExpression": {
      const properties = [];

      for (const property of node.properties) {
        if (t.isSpreadElement(property)) {
          const argument = substitute(property.argument, substitutions);

          if (!argument) {
            return null;
          }

          properties.push(t.spreadElement(argument));
          continue;
        }

        if (!t.isObjectProperty(property)) {
          return null;
        }

        const key = property.computed
          ? substitute(property.key, substitutions)
          : t.cloneNode(property.key);

        const value = substitute(property.value, substitutions);

        if (!key || !value) {
          return null;
        }

        properties.push(
          t.objectProperty(key, value, Boolean(property.computed), false)
        );
      }

      return t.objectExpression(properties);
    }

    case "MemberExpression": {
      const object = substitute(node.object, substitutions);

      if (!object) {
        return null;
      }

      const property = node.computed
        ? substitute(node.property, substitutions)
        : t.cloneNode(node.property);

      if (!property) {
        return null;
      }

      return t.memberExpression(object, property, Boolean(node.computed));
    }

    case "SpreadElement": {
      const argument = substitute(node.argument, substitutions);

      return argument ? t.spreadElement(argument) : null;
    }

    default: {
      return null;
    }
  }
}

/**
 * 恒等 call-through 内联：被调与实参都必须是可替换的简单表达式
 * （调用方已证明形状）。可选调用与 spread 不在该证明范围内。
 */
function substituteCallExpression(node, substitutions) {
  if (node.optional) {
    return null;
  }

  const callee = substitute(node.callee, substitutions);
  const args = [];

  for (const argument of node.arguments) {
    const substituted = substitute(argument, substitutions);

    if (!substituted) {
      return null;
    }

    args.push(substituted);
  }

  return callee ? t.callExpression(callee, args) : null;
}
