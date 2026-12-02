import * as t from "@babel/types";

const STATIC_LITERAL_TYPES = new Set([
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "DecimalLiteral",
  "RegExpLiteral",
]);

/**
 * 判断一个表达式在求值时是否 **不可能执行用户代码**，也不会读取
 * `forbiddenNames` 中的绑定。
 *
 * 这个检查只用于 `let` 的“就地合并”：
 *
 *     let x;
 *     x = <init>;
 *     // 合并为
 *     let x = <init>;
 *
 * `let x;` 会先把 x 初始化为 undefined，而 `let x = <init>` 在 <init>
 * 求值期间 x 仍处于 TDZ。只要 <init>
 *   1. 不直接读取 x（以及后续 declarator，它们此时也处于 TDZ），且
 *   2. 不调用任何可能间接读取 x 的用户代码（函数调用、getter、eval、await…），
 * 合并就是安全的。
 *
 * 因此这里刻意保守：允许字面量、纯字面量运算、数组/对象字面量、
 * 模板字符串、函数/箭头函数表达式；其余一律拒绝。
 */
export function isStaticInitializer(node, forbiddenNames = new Set()) {
  if (node == null) {
    return true;
  }

  if (STATIC_LITERAL_TYPES.has(node.type)) {
    return true;
  }

  switch (node.type) {
    case "Identifier": {
      // 读取普通变量本身不会执行用户代码；但不能读取正在初始化的绑定。
      return !forbiddenNames.has(node.name);
    }

    case "ThisExpression": {
      return true;
    }

    case "ParenthesizedExpression": {
      return isStaticInitializer(node.expression, forbiddenNames);
    }

    case "UnaryExpression": {
      return isStaticInitializer(node.argument, forbiddenNames);
    }

    case "BinaryExpression":
    case "LogicalExpression": {
      return (
        isStaticInitializer(node.left, forbiddenNames) &&
        isStaticInitializer(node.right, forbiddenNames)
      );
    }

    case "ConditionalExpression": {
      return (
        isStaticInitializer(node.test, forbiddenNames) &&
        isStaticInitializer(node.consequent, forbiddenNames) &&
        isStaticInitializer(node.alternate, forbiddenNames)
      );
    }

    case "SequenceExpression": {
      return node.expressions.every((expression) =>
        isStaticInitializer(expression, forbiddenNames)
      );
    }

    case "TemplateLiteral": {
      return node.expressions.every((expression) =>
        isStaticInitializer(expression, forbiddenNames)
      );
    }

    case "ArrayExpression": {
      return node.elements.every((element) => {
        if (element == null) {
          return true;
        } // 数组空位

        if (t.isSpreadElement(element)) {
          return isStaticInitializer(element.argument, forbiddenNames);
        }

        return isStaticInitializer(element, forbiddenNames);
      });
    }

    case "ObjectExpression": {
      return node.properties.every((property) => {
        if (t.isSpreadElement(property)) {
          return isStaticInitializer(property.argument, forbiddenNames);
        }

        if (t.isObjectProperty(property)) {
          const keyIsSafe =
            !property.computed ||
            isStaticInitializer(property.key, forbiddenNames);

          return (
            keyIsSafe && isStaticInitializer(property.value, forbiddenNames)
          );
        }

        if (t.isObjectMethod(property)) {
          // 方法体 / getter / setter 在对象创建时不会执行
          return (
            !property.computed ||
            isStaticInitializer(property.key, forbiddenNames)
          );
        }

        return false;
      });
    }

    case "FunctionExpression":
    case "ArrowFunctionExpression": {
      // 创建闭包本身不执行函数体，也不读取体里的标识符
      return true;
    }

    default: {
      // Call/New/Member（getter）/Await/Yield/Assignment/Update/
      // TaggedTemplate/Class/Import 等一律视为不安全
      return false;
    }
  }
}
