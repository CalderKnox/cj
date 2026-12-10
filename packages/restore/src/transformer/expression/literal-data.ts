import * as t from "@babel/types";

type PrimitiveValue = string | number | boolean | bigint | null | undefined;

/** 纯字面量对象：字符串键映射到递归字面量值。 */
export interface LiteralDataObject {
  [key: string]: LiteralData;
}

/** 可被静态求值的纯字面量值。 */
export type LiteralData = PrimitiveValue | LiteralData[] | LiteralDataObject;

/** 字面量转换选项。 */
export interface LiteralDataOptions {
  holes?: "null" | "absent";
}

/** 字面量转换结果：成功时携带宿主值，失败时不带值。 */
export type LiteralDataResult =
  | { ok: true; value: LiteralData }
  | { ok: false };

const UNARY_OPERATORS = new Set(["-", "+", "!", "~", "void"]);

type LiteralDataToValue = (
  node: t.Node | null | undefined,
  options?: LiteralDataOptions
) => LiteralDataResult;

/** 把纯字面量 AST 变成宿主值。 */
export const literalDataToValue: LiteralDataToValue = (node, options = {}) => {
  const holes = options.holes ?? "null";

  if (!node) {
    return { ok: false };
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node)
  ) {
    return { ok: true, value: node.value };
  }

  if (t.isNullLiteral(node)) {
    return { ok: true, value: null };
  }

  if (t.isUnaryExpression(node) && UNARY_OPERATORS.has(node.operator)) {
    const argument = literalDataToValue(node.argument);

    if (!argument.ok || isObjectValue(argument.value)) {
      return { ok: false };
    }

    if (node.operator === "void") {
      return { ok: true, value: undefined };
    }

    if (
      node.operator !== "-" &&
      node.operator !== "+" &&
      node.operator !== "!" &&
      node.operator !== "~"
    ) {
      return { ok: false };
    }

    return { ok: true, value: applyUnary(node.operator, argument.value) };
  }

  if (t.isArrayExpression(node)) {
    const value: LiteralData[] = [];

    if (holes === "absent") {
      value.length = node.elements.length;
    }

    for (let index = 0; index < node.elements.length; index++) {
      const element = node.elements[index];

      if (element == null) {
        if (holes !== "absent") {
          value.push(null);
        }

        continue;
      }

      if (t.isSpreadElement(element)) {
        return { ok: false };
      }

      const child = literalDataToValue(element, options);

      if (!child.ok) {
        return { ok: false };
      }

      if (holes === "absent") {
        value[index] = child.value;
      } else {
        value.push(child.value);
      }
    }

    return { ok: true, value };
  }

  if (t.isObjectExpression(node)) {
    // SAFETY: Object.create(null) yields a plain string-keyed data container.
    const value = Object.create(null) as LiteralDataObject;

    for (const property of node.properties) {
      if (!t.isObjectProperty(property) || property.shorthand) {
        return { ok: false };
      }

      const key = literalObjectKey(property);

      if (key == null || key === "__proto__") {
        return { ok: false };
      }

      const child = literalDataToValue(property.value, options);

      if (!child.ok) {
        return { ok: false };
      }

      value[key] = child.value;
    }

    return { ok: true, value };
  }

  return { ok: false };
};

function isObjectValue(
  value: LiteralData
): value is LiteralData[] | LiteralDataObject {
  return value !== null && typeof value === "object";
}

type NumericUnaryOperator = "-" | "+" | "!" | "~";

function applyUnary(operator: NumericUnaryOperator, value: PrimitiveValue) {
  switch (operator) {
    case "-": {
      return typeof value === "bigint" ? -value : -Number(value);
    }

    case "+": {
      if (typeof value === "bigint") {
        throw new TypeError("cannot convert BigInt to number");
      }

      return Number(value);
    }

    case "!": {
      return !value;
    }

    default: {
      return typeof value === "bigint" ? ~value : ~Number(value);
    }
  }
}

/** 对象字面量的非计算键。 */
function literalObjectKey(property: t.ObjectProperty) {
  if (property.computed) {
    return null;
  }

  if (t.isIdentifier(property.key)) {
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
