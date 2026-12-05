import * as t from "@babel/types";

/** 纯字面量数据上允许的一元运算。 */
const UNARY_OPERATORS = new Set(["-", "+", "!", "~", "void"]);

/**
 * 把纯字面量 AST 变成宿主值。失败返回 `{ ok: false }`。
 *
 * 只接受原始值、数组、对象（数据属性）与作用于原始值的一元运算；
 * 拒绝 spread / getter / method / 动态键 / 调用 / 标识符 / 函数。
 *
 * 数组空洞默认按 JSON 语义变成 `null`；传 `{ holes: "absent" }` 时保留
 * 空洞，供 `Object.keys/values/entries` 等按 own-property 枚举的消费方使用。
 * 对象用无原型对象承载，避免宿主 `Object.prototype` 上的 `toJSON` 影响
 * `JSON.stringify` 等消费方。
 *
 * @param {object | null | undefined} node
 * @param {{ holes?: "null" | "absent" }} [options]
 * @returns {{ ok: boolean, value?: unknown }}
 */
export function literalDataToValue(node, options = {}) {
  const holes = options.holes ?? "null";

  if (!node) {
    return { ok: false };
  }

  if (t.isStringLiteral(node)) {
    return { ok: true, value: node.value };
  }

  if (t.isNumericLiteral(node)) {
    return { ok: true, value: node.value };
  }

  if (t.isBooleanLiteral(node)) {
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

    // `void` 的值与实参无关，且实参已证明是纯字面量。
    if (node.operator === "void") {
      return { ok: true, value: undefined };
    }

    return { ok: true, value: applyUnary(node.operator, argument.value) };
  }

  if (t.isArrayExpression(node)) {
    const value = [];

    if (holes === "absent") {
      // 赋值 length 会生成空槽，保留数组空洞供 own-property 枚举使用。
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
    // 无原型对象避免宿主 Object.prototype 上的 toJSON 影响结果。
    const value = Object.create(null);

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
}

function isObjectValue(value) {
  return value !== null && typeof value === "object";
}

function applyUnary(operator, value) {
  switch (operator) {
    case "-": {
      return -value;
    }

    case "+": {
      return +value;
    }

    case "!": {
      return !value;
    }

    default: {
      return ~value;
    }
  }
}

/** 对象字面量的非计算键；计算键可能求值代码，整体拒绝。 */
function literalObjectKey(property) {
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
