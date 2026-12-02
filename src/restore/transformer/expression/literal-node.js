import * as t from "@babel/types";

/**
 * 把一个原始值转换成安全的 AST 字面量。
 *
 * 无法安全表示时返回 null：
 * - NaN / Infinity：避免引入可被遮蔽的全局标识符；
 * - -0：避免生成过程中的符号丢失争议；
 * - 对象 / 函数等非原始值。
 */
export function toLiteralNode(value) {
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
      // 负数 BigInt 不能直接塞进 BigIntLiteral：生成器会输出 `-1n`，它作为
      // `**` 左操作数时非法。拆成 UnaryExpression 让生成器按优先级补括号。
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
      // 不能使用 t.valueToNode(undefined)：那会生成可被遮蔽的标识符
      return t.unaryExpression("void", t.numericLiteral(0));
    }

    default: {
      return null;
    }
  }
}
