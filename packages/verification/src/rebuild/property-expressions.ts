import fc from "fast-check";

const BINARY_OPS = [
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "|",
  "&",
  "^",
  "<<",
  ">>",
  ">>>",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
];

const UNARY_OPS = ["+", "-", "!", "~", "typeof ", "void "];

/** Keep the same choice order in both seeded differential searches. */
export function unaryAndBinaryExpressions(expr: fc.Arbitrary<unknown>) {
  return [
    fc
      .tuple(expr, fc.constantFrom(...BINARY_OPS), expr)
      .map(([left, op, right]) => `((${left}) ${op} (${right}))`),
    fc
      .tuple(fc.constantFrom(...UNARY_OPS), expr)
      .map(([op, operand]) => `(${op}(${operand}))`),
  ];
}

/** Generate one binary short-circuit expression per logical operator. */
export function logicalExpressions(expr: fc.Arbitrary<unknown>) {
  return ["&&", "||", "??"].map((op) =>
    fc.tuple(expr, expr).map(([left, right]) => `((${left}) ${op} (${right}))`)
  );
}
