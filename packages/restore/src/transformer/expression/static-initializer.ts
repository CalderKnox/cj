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

// 强制类型转换（ToPrimitive / ToString / ToNumber）只会对原始值安全；
// RegExp 字面量是对象，`+/re/` 会走 RegExp.prototype 的转换方法。
const PRIMITIVE_LITERAL_TYPES = new Set([
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "DecimalLiteral",
]);

/**
 * 表达式在隐式类型转换位置上是否只产生原始值，且不读取任何标识符。
 *
 * BinaryExpression（`a + b`）、TemplateLiteral（`${x}`）与计算键都会对
 * 操作数执行 ToPrimitive / ToString / ToPropertyKey；对象操作数因此可能
 * 调用用户改写过的 valueOf / toString / Symbol.toPrimitive。
 *
 */
function isPrimitiveExpression(node: t.Node | null | undefined): boolean {
  if (!node) {
    return false;
  }

  if (PRIMITIVE_LITERAL_TYPES.has(node.type)) {
    return true;
  }

  switch (node.type) {
    case "ParenthesizedExpression": {
      return isPrimitiveExpression(node.expression);
    }

    case "UnaryExpression": {
      return isPrimitiveExpression(node.argument);
    }

    case "BinaryExpression":
    case "LogicalExpression": {
      return (
        isPrimitiveExpression(node.left) && isPrimitiveExpression(node.right)
      );
    }

    case "ConditionalExpression": {
      return (
        isPrimitiveExpression(node.test) &&
        isPrimitiveExpression(node.consequent) &&
        isPrimitiveExpression(node.alternate)
      );
    }

    case "SequenceExpression": {
      return node.expressions.every((expression) =>
        isPrimitiveExpression(expression)
      );
    }

    case "TemplateLiteral": {
      return node.expressions.every((expression) =>
        isPrimitiveExpression(expression)
      );
    }

    default: {
      return false;
    }
  }
}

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
export function isStaticInitializer(
  node: t.Node | null | undefined,
  forbiddenNames: ReadonlySet<string> = new Set<string>()
): boolean {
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
      // `+ - ~` 会对对象操作数执行 ToPrimitive；typeof / ! / void 不会。
      return node.operator === "+" ||
        node.operator === "-" ||
        node.operator === "~"
        ? isPrimitiveExpression(node.argument)
        : isStaticInitializer(node.argument, forbiddenNames);
    }

    case "BinaryExpression":
    case "LogicalExpression": {
      // 两个操作数都会（或可能）参与隐式转换；只接受原始值表达式。
      return (
        isPrimitiveExpression(node.left) && isPrimitiveExpression(node.right)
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
      // `${x}` 会执行 ToString(x)。
      return node.expressions.every((expression) =>
        isPrimitiveExpression(expression)
      );
    }

    case "ArrayExpression": {
      return node.elements.every((element) => {
        if (element == null) {
          return true;
        } // 数组空位

        if (t.isSpreadElement(element)) {
          // 展开会调用 Symbol.iterator，可能执行用户代码。
          return false;
        }

        return isStaticInitializer(element, forbiddenNames);
      });
    }

    case "ObjectExpression": {
      return node.properties.every((property) => {
        if (t.isSpreadElement(property)) {
          // 对象展开会读取源对象的 getter。
          return false;
        }

        if (t.isObjectProperty(property)) {
          const keyIsSafe =
            !property.computed || isPrimitiveExpression(property.key);

          return (
            keyIsSafe && isStaticInitializer(property.value, forbiddenNames)
          );
        }

        if (t.isObjectMethod(property)) {
          // 方法体 / getter / setter 在对象创建时不会执行
          return !property.computed || isPrimitiveExpression(property.key);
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
