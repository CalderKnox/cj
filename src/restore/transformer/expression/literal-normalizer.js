/**
 * 字面量规范化 pass。
 *
 * Babel 生成器会优先使用 `extra.raw`，因此 `0x10`、`"\x41"` 等写法会
 * 原样保留。删除 raw 后由生成器按规范值重新输出：
 *
 *     0x10   → 16
 *     0b1010 → 10
 *     "\x41" → "A"
 *
 * 保留 `extra.parenthesized` 标记，交给 directive 保护 pass 使用。
 */
export function normalizeLiterals() {
  return {
    name: "normalize-literals",
    visitor: {
      "StringLiteral|NumericLiteral|BigIntLiteral": {
        exit(path) {
          const { node } = path;

          if (!node.extra) {
            return;
          }

          // 非有限数值（如 1e999）保持原样，避免生成器产生 Infinity 等标识符
          if (node.type === "NumericLiteral" && !Number.isFinite(node.value)) {
            return;
          }

          if (node.extra.parenthesized) {
            delete node.extra.raw;
            delete node.extra.rawValue;
          } else {
            delete node.extra;
          }
        },
      },
    },
  };
}
