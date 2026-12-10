import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

type RawLiteral = t.StringLiteral | t.NumericLiteral | t.BigIntLiteral;

/** 字面量规范化 pass。 */
export function normalizeLiterals() {
  return {
    name: "normalize-literals",
    visitor: {
      "StringLiteral|NumericLiteral|BigIntLiteral": {
        exit(path: NodePath<RawLiteral>) {
          const { node } = path;

          if (!node.extra) {
            return;
          }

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
