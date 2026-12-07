import {
  applyUnaryOperator,
  applyBinaryOperator,
  evaluateConstant,
} from "../shared/constant-eval.js";
import { isBottomState, lookupIdentifier } from "./abstract-state.js";
import {
  BOTTOM,
  UNKNOWN,
  TRUTHY,
  FALSY,
  constantValue,
  intervalValue,
  stringPrefixValue,
  objectValue,
  joinValues,
  abstractTruthiness,
  constantOf,
} from "./lattice.js";

/**
 * 抽象解释的表达式求值层：只把表达式映射为 `AbstractValue`，不读写状态。
 * 常量折叠复用 `evaluator.js`，运算符语义不再重复实现。
 */

export function evalNode(node, state, options) {
  if (!node) {
    return UNKNOWN;
  }

  if (isBottomState(state)) {
    return BOTTOM;
  }

  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral": {
      return constantValue(node.value);
    }

    case "NullLiteral": {
      return constantValue(null);
    }

    case "BigIntLiteral": {
      return constantValue(node.value);
    }

    case "Identifier": {
      return lookupIdentifier(node, state, options);
    }

    case "ParenthesizedExpression": {
      return evalNode(node.expression, state, options);
    }

    case "UnaryExpression": {
      return evalUnary(node, state, options);
    }

    case "BinaryExpression": {
      return evalBinary(node, state, options);
    }

    case "LogicalExpression": {
      return evalLogical(node, state, options);
    }

    case "ConditionalExpression": {
      return evalConditional(node, state, options);
    }

    case "TemplateLiteral": {
      return evalTemplate(node, state, options);
    }

    case "SequenceExpression": {
      return evalSequence(node, state, options);
    }

    case "AssignmentExpression": {
      return evalAssignmentValue(node, state, options);
    }

    case "UpdateExpression": {
      return evalUpdateValue(node, state, options);
    }

    case "FunctionExpression":
    case "ArrowFunctionExpression": {
      return objectValue("function");
    }

    case "ClassExpression":
    case "ClassDeclaration": {
      return objectValue("class");
    }

    case "ObjectExpression": {
      return objectValue("object");
    }

    case "ArrayExpression": {
      return objectValue("array");
    }

    case "RegExpLiteral": {
      return objectValue("regexp");
    }

    default: {
      return UNKNOWN;
    }
  }
}

function evalUnary(node, state, options) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  if (node.operator === "void") {
    return constantValue(undefined);
  }

  const argument = evalNode(node.argument, state, options);

  if (argument.kind === "bottom") {
    return BOTTOM;
  }

  const constant = constantOf(argument);

  if (constant.ok) {
    try {
      return constantValue(applyUnaryOperator(node.operator, constant.value));
    } catch {
      return UNKNOWN;
    }
  }

  if (node.operator === "!") {
    const truth = abstractTruthiness(argument);

    if (truth === "true") {
      return FALSY;
    }

    if (truth === "false") {
      return TRUTHY;
    }

    return UNKNOWN;
  }

  if (node.operator === "+" && argument.kind === "interval") {
    return argument;
  }

  if (node.operator === "-" && argument.kind === "interval") {
    return intervalValue(-argument.max, -argument.min);
  }

  return UNKNOWN;
}

function evalBinary(node, state, options) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  const left = evalNode(node.left, state, options);
  const right = evalNode(node.right, state, options);

  if (left.kind === "bottom" || right.kind === "bottom") {
    return BOTTOM;
  }

  return abstractBinary(node.operator, left, right);
}

/** 对二元运算符做抽象求值：常量折叠、字符串前缀与区间运算。 */
export function abstractBinary(operator, left, right) {
  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);

  if (leftConstant.ok && rightConstant.ok) {
    try {
      return constantValue(
        applyBinaryOperator(operator, leftConstant.value, rightConstant.value)
      );
    } catch {
      return UNKNOWN;
    }
  }

  if (operator === "+") {
    return addValues(left, right);
  }

  const leftRange = numberRange(left);
  const rightRange = numberRange(right);

  if (leftRange && rightRange) {
    switch (operator) {
      case "-": {
        return intervalValue(
          leftRange.min - rightRange.max,
          leftRange.max - rightRange.min
        );
      }

      case "*": {
        return multiplyRanges(leftRange, rightRange);
      }

      case "/": {
        return divideRanges(leftRange, rightRange);
      }

      case "<":
      case "<=":
      case ">":
      case ">=": {
        return compareRanges(operator, leftRange, rightRange);
      }

      case "===":
      case "!==": {
        return strictCompare(operator, left, right);
      }

      default: {
        return UNKNOWN;
      }
    }
  }

  if (operator === "===" || operator === "!==") {
    return strictCompare(operator, left, right);
  }

  return UNKNOWN;
}

/** 把常量 / 区间转换成数值端点；不可数值化时返回 `null`。 */
export function numberRange(value) {
  if (!value) {
    return null;
  }

  if (value.kind === "interval") {
    return { min: value.min, max: value.max };
  }

  if (value.kind !== "constant") {
    return null;
  }

  if (typeof value.value === "number") {
    return { min: value.value, max: value.value };
  }

  if (typeof value.value === "boolean") {
    const numeric = Number(value.value);

    return { min: numeric, max: numeric };
  }

  if (value.value === null) {
    return { min: 0, max: 0 };
  }

  return null;
}

function addValues(left, right) {
  const leftRange = numberRange(left);
  const rightRange = numberRange(right);

  if (leftRange && rightRange) {
    return intervalValue(
      leftRange.min + rightRange.min,
      leftRange.max + rightRange.max
    );
  }

  if (!isStringLike(left) && !isStringLike(right)) {
    return UNKNOWN;
  }

  let prefix = "";
  let open = false;

  for (const value of [left, right]) {
    if (open) {
      continue;
    }

    if (value.kind === "constant") {
      prefix += String(value.value);
      continue;
    }

    if (value.kind === "string") {
      prefix += value.prefix;
    }

    open = true;
  }

  return open ? stringPrefixValue(prefix) : constantValue(prefix);
}

function isStringLike(value) {
  return (
    value?.kind === "string" ||
    (value?.kind === "constant" && typeof value.value === "string")
  );
}

function multiplyRanges(left, right) {
  const products = [
    left.min * right.min,
    left.min * right.max,
    left.max * right.min,
    left.max * right.max,
  ];

  if (products.some((product) => Number.isNaN(product))) {
    return UNKNOWN;
  }

  return intervalValue(Math.min(...products), Math.max(...products));
}

function divideRanges(left, right) {
  if (right.min <= 0 && right.max >= 0) {
    return UNKNOWN;
  }

  const quotients = [
    left.min / right.min,
    left.min / right.max,
    left.max / right.min,
    left.max / right.max,
  ];

  if (quotients.some((quotient) => Number.isNaN(quotient))) {
    return UNKNOWN;
  }

  return intervalValue(Math.min(...quotients), Math.max(...quotients));
}

function compareRanges(operator, left, right) {
  switch (operator) {
    case "<": {
      if (left.max < right.min) {
        return constantValue(true);
      }
      if (left.min >= right.max) {
        return constantValue(false);
      }
      return UNKNOWN;
    }

    case "<=": {
      if (left.max <= right.min) {
        return constantValue(true);
      }
      if (left.min > right.max) {
        return constantValue(false);
      }
      return UNKNOWN;
    }

    case ">": {
      if (left.min > right.max) {
        return constantValue(true);
      }
      if (left.max <= right.min) {
        return constantValue(false);
      }
      return UNKNOWN;
    }

    case ">=": {
      if (left.min >= right.max) {
        return constantValue(true);
      }
      if (left.max < right.min) {
        return constantValue(false);
      }
      return UNKNOWN;
    }

    default: {
      return UNKNOWN;
    }
  }
}

function strictCompare(operator, left, right) {
  const verdict = strictEqualVerdict(left, right);

  if (verdict == null) {
    return UNKNOWN;
  }

  return constantValue(operator === "!==" ? !verdict : verdict);
}

function strictEqualVerdict(left, right) {
  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);

  if (leftConstant.ok && rightConstant.ok) {
    return leftConstant.value === rightConstant.value;
  }

  if (leftConstant.ok && right.kind === "interval") {
    if (right.min === right.max) {
      return leftConstant.value === right.min;
    }

    if (leftConstant.value < right.min || leftConstant.value > right.max) {
      return false;
    }

    return null;
  }

  if (rightConstant.ok && left.kind === "interval") {
    if (left.min === left.max) {
      return rightConstant.value === left.min;
    }

    if (rightConstant.value < left.min || rightConstant.value > left.max) {
      return false;
    }

    return null;
  }

  if (
    leftConstant.ok &&
    typeof leftConstant.value === "string" &&
    right.kind === "string"
  ) {
    return leftConstant.value.startsWith(right.prefix) ? null : false;
  }

  if (
    rightConstant.ok &&
    typeof rightConstant.value === "string" &&
    left.kind === "string"
  ) {
    return rightConstant.value.startsWith(left.prefix) ? null : false;
  }

  return null;
}

function evalLogical(node, state, options) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  const left = evalNode(node.left, state, options);

  if (left.kind === "bottom") {
    return BOTTOM;
  }

  const truth = abstractTruthiness(left);

  if (node.operator === "&&") {
    if (truth === "false") {
      return left;
    }

    if (truth === "true") {
      return evalNode(node.right, state, options);
    }

    return UNKNOWN;
  }

  if (node.operator === "||") {
    if (truth === "true") {
      return left;
    }

    if (truth === "false") {
      return evalNode(node.right, state, options);
    }

    return UNKNOWN;
  }

  if (node.operator === "??") {
    if (isDefinitelyNullish(left)) {
      return evalNode(node.right, state, options);
    }

    if (isDefinitelyNonNullish(left)) {
      return left;
    }

    return UNKNOWN;
  }

  return UNKNOWN;
}

function isDefinitelyNullish(value) {
  if (value.kind === "nullish") {
    return true;
  }

  if (value.kind !== "constant") {
    return false;
  }

  return value.value === null || value.value === undefined;
}

function isDefinitelyNonNullish(value) {
  if (value.kind === "constant") {
    return value.value !== null && value.value !== undefined;
  }

  // `falsy` 包含 null / undefined（`if (!x)` 的反向精化），不能当作非 nullish。
  return (
    value.kind === "interval" ||
    value.kind === "string" ||
    value.kind === "truthy" ||
    value.kind === "object"
  );
}

function evalConditional(node, state, options) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  const test = evalNode(node.test, state, options);

  if (test.kind === "bottom") {
    return BOTTOM;
  }

  const truth = abstractTruthiness(test);

  if (truth === "true") {
    return evalNode(node.consequent, state, options);
  }

  if (truth === "false") {
    return evalNode(node.alternate, state, options);
  }

  return joinValues(
    evalNode(node.consequent, state, options),
    evalNode(node.alternate, state, options)
  );
}

function evalTemplate(node, state, options) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  let prefix = "";
  let open = false;

  for (let index = 0; index < node.quasis.length; index++) {
    const { cooked } = node.quasis[index].value;

    if (cooked == null) {
      return UNKNOWN;
    }

    if (!open) {
      prefix += cooked;
    }

    if (index >= node.expressions.length || open) {
      continue;
    }

    const value = evalNode(node.expressions[index], state, options);

    if (value.kind === "bottom") {
      return BOTTOM;
    }

    if (value.kind === "constant") {
      prefix += String(value.value);
    } else {
      if (value.kind === "string") {
        prefix += value.prefix;
      }

      open = true;
    }
  }

  return open ? stringPrefixValue(prefix) : constantValue(prefix);
}

function evalSequence(node, state, options) {
  let value = UNKNOWN;

  for (const expression of node.expressions) {
    value = evalNode(expression, state, options);

    if (value.kind === "bottom") {
      return BOTTOM;
    }
  }

  return value;
}

function evalAssignmentValue(node, state, options) {
  const right = evalNode(node.right, state, options);

  if (node.operator === "=") {
    return right;
  }

  const left = evalNode(node.left, state, options);

  if (right.kind === "bottom" || left.kind === "bottom") {
    return BOTTOM;
  }

  return abstractBinary(node.operator.slice(0, -1), left, right);
}

function evalUpdateValue(node, state, options) {
  const argument = evalNode(node.argument, state, options);

  if (argument.kind === "bottom") {
    return BOTTOM;
  }

  const range = numberRange(argument);

  if (!range) {
    return UNKNOWN;
  }

  const delta = node.operator === "++" ? 1 : -1;

  return intervalValue(
    Math.min(range.min, range.min + delta),
    Math.max(range.max, range.max + delta)
  );
}
