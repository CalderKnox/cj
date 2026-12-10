import * as t from "@babel/types";

/** 可转换为 AST 字面量的原始值。 */
export type LiteralValue =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined;

/** 把原始值转换成安全的 AST 字面量。 */
export function toLiteralNode(value: LiteralValue) {
  if (value === null) {
    return t.nullLiteral();
  }

  switch (typeof value) {
    case "string": {
      return t.stringLiteral(value);
    }

    case "boolean": {
      return t.booleanLiteral(value);
    }

    case "bigint": {
      return value < 0n
        ? t.unaryExpression("-", t.bigIntLiteral(-value))
        : t.bigIntLiteral(value);
    }

    case "number": {
      if (!Number.isFinite(value) || Object.is(value, -0)) {
        return null;
      }
      return value < 0
        ? t.unaryExpression("-", t.numericLiteral(-value))
        : t.numericLiteral(value);
    }

    case "undefined": {
      return t.unaryExpression("void", t.numericLiteral(0));
    }

    default: {
      return null;
    }
  }
}
