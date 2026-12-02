import * as t from "@babel/types";

const BINARY_OPERATORS = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "<<",
  ">>",
  ">>>",
  "&",
  "|",
  "^",
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
]);

const UNARY_OPERATORS = new Set(["+", "-", "~", "!", "void", "typeof"]);

/**
 * 安全地求值由字面量组成的常量表达式。
 *
 * 只接受真正的“自包含”表达式：字面量、常量运算、模板字符串、
 * 三元 / 逗号表达式。**不解析任何标识符**（包括 undefined / NaN /
 * Infinity），因此不会被作用域遮蔽或 getter 影响。
 *
 * 求值失败时返回 `{ ok: false }`，调用方保持原表达式不变。
 */
/**
 * 应用一元运算符。调用方必须保证该运算符受支持。
 *
 * 抽出来供“局部常量传播”复用，避免两套运算符语义漂移。
 */
export function applyUnaryOperator(operator, value) {
  switch (operator) {
    case "+": {
      return +value;
    }

    case "-": {
      return -value;
    }

    case "~": {
      return ~value;
    }

    case "!": {
      return !value;
    }

    case "void": {
      return;
    }

    case "typeof": {
      return typeof value;
    }

    default: {
      throw new Error(`unsupported unary operator: ${operator}`);
    }
  }
}

/** 应用二元运算符。调用方必须保证该运算符受支持。 */
export function applyBinaryOperator(operator, left, right) {
  switch (operator) {
    case "+": {
      return left + right;
    }

    case "-": {
      return left - right;
    }

    case "*": {
      return left * right;
    }

    case "/": {
      return left / right;
    }

    case "%": {
      return left % right;
    }

    case "**": {
      return left ** right;
    }

    case "<<": {
      return left << right;
    }

    case ">>": {
      return left >> right;
    }

    case ">>>": {
      return left >>> right;
    }

    case "&": {
      return left & right;
    }

    case "|": {
      return left | right;
    }

    case "^": {
      return left ^ right;
    }

    case "<": {
      return left < right;
    }

    case "<=": {
      return left <= right;
    }

    case ">": {
      return left > right;
    }

    case ">=": {
      return left >= right;
    }

    case "==": {
      return left == right;
    }

    case "!=": {
      return left != right;
    }

    case "===": {
      return left === right;
    }

    case "!==": {
      return left !== right;
    }

    default: {
      throw new Error(`unsupported binary operator: ${operator}`);
    }
  }
}

export function evaluateConstant(node) {
  try {
    return { ok: true, value: evaluate(node) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function evaluate(node) {
  if (node == null) {
    throw new Error("not a constant");
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node)
  ) {
    return node.value;
  }

  if (t.isNullLiteral(node)) {
    return null;
  }

  if (t.isBigIntLiteral(node)) {
    return node.value;
  }

  if (t.isTemplateLiteral(node)) {
    return evaluateTemplate(node);
  }

  if (t.isParenthesizedExpression(node)) {
    return evaluate(node.expression);
  }

  if (t.isUnaryExpression(node)) {
    return evaluateUnary(node);
  }

  if (t.isBinaryExpression(node)) {
    return evaluateBinary(node);
  }

  if (t.isLogicalExpression(node)) {
    return evaluateLogical(node);
  }

  if (t.isConditionalExpression(node)) {
    return evaluate(node.test)
      ? evaluate(node.consequent)
      : evaluate(node.alternate);
  }

  if (t.isSequenceExpression(node)) {
    let value;

    for (const expression of node.expressions) {
      value = evaluate(expression);
    }

    return value;
  }

  throw new Error("not a constant");
}

function evaluateTemplate(node) {
  let result = "";

  for (let i = 0; i < node.quasis.length; i++) {
    const { cooked } = node.quasis[i].value;

    if (cooked == null) {
      throw new Error("invalid template");
    }

    result += cooked;

    if (i < node.expressions.length) {
      result += String(evaluate(node.expressions[i]));
    }
  }

  return result;
}

function evaluateUnary(node) {
  if (!UNARY_OPERATORS.has(node.operator)) {
    throw new Error(`unsupported unary operator: ${node.operator}`);
  }

  const value = evaluate(node.argument);

  return applyUnaryOperator(node.operator, value);
}

function evaluateBinary(node) {
  if (!BINARY_OPERATORS.has(node.operator)) {
    throw new Error(`unsupported binary operator: ${node.operator}`);
  }

  const left = evaluate(node.left);
  const right = evaluate(node.right);

  return applyBinaryOperator(node.operator, left, right);
}

function evaluateLogical(node) {
  const left = evaluate(node.left);

  switch (node.operator) {
    case "&&": {
      return left ? evaluate(node.right) : left;
    }

    case "||": {
      return left ? left : evaluate(node.right);
    }

    case "??": {
      return left !== null && left !== undefined ? left : evaluate(node.right);
    }

    default: {
      throw new Error(`unsupported logical operator: ${node.operator}`);
    }
  }
}
