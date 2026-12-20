import * as t from "@babel/types";
import {
  applyUnaryOperator,
  applyBinaryOperator,
  evaluateConstant,
} from "@cj/core/shared/constant-eval.js";

import {
  cloneState,
  createBottomState,
  isBottomState,
  lookupIdentifier,
} from "./abstract-state.js";
import type { AbstractState } from "./abstract-state.js";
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
import type { AbstractValue } from "./lattice.js";
import { isClassNode, isFunctionNode } from "./op-ast.js";

interface AbstractEvalOptions {
  readonly resolveKey?: (identifier: t.Identifier) => string | null;
  readonly capturedKeys?: ReadonlySet<string> | null;
  readonly keyFor?: (name: string) => string;
}

interface NumericRange {
  readonly min: number;
  readonly max: number;
}

/**
 * 抽象解释的表达式求值层：把表达式映射为 `AbstractValue`。求值本身不写状态；
 * 表达式内部含写入 / 调用时保守返回 unknown，状态副作用由
 * `applyExpressionEffects` 按求值顺序单独应用。
 * 常量折叠复用 `evaluator.js`，运算符语义不再重复实现。
 */

/** 将 AST 表达式求值为抽象值，不产生状态副作用。 */
export function evalNode(
  node: t.Node | null | undefined,
  state: AbstractState,
  options?: AbstractEvalOptions
): AbstractValue {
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

function evalUnary(
  node: t.UnaryExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  if (node.operator === "void") {
    return constantValue(undefined);
  }

  if (containsEvaluatedEffects(node.argument)) {
    return UNKNOWN;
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
    return intervalOrUnknown(-argument.max, -argument.min);
  }

  return UNKNOWN;
}

function evalBinary(
  node: t.BinaryExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  if (
    containsEvaluatedEffects(node.left) ||
    containsEvaluatedEffects(node.right)
  ) {
    return UNKNOWN;
  }

  const left = evalNode(node.left, state, options);
  const right = evalNode(node.right, state, options);

  if (left.kind === "bottom" || right.kind === "bottom") {
    return BOTTOM;
  }

  return abstractBinary(node.operator, left, right);
}

/** 对二元运算符做抽象求值：常量折叠、字符串前缀与区间运算。 */
export function abstractBinary(
  operator: string,
  left: AbstractValue,
  right: AbstractValue
) {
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
        return intervalOrUnknown(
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
export function numberRange(value: AbstractValue | null | undefined) {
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

function addValues(left: AbstractValue, right: AbstractValue) {
  const leftRange = numberRange(left);
  const rightRange = numberRange(right);

  if (leftRange && rightRange) {
    return intervalOrUnknown(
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

function isStringLike(value: AbstractValue | null | undefined) {
  return (
    value?.kind === "string" ||
    (value?.kind === "constant" && typeof value.value === "string")
  );
}

function multiplyRanges(left: NumericRange, right: NumericRange) {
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

function divideRanges(left: NumericRange, right: NumericRange) {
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

function compareRanges(
  operator: string,
  left: NumericRange,
  right: NumericRange
) {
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

function strictCompare(
  operator: string,
  left: AbstractValue,
  right: AbstractValue
) {
  const verdict = strictEqualVerdict(left, right);

  if (verdict == null) {
    return UNKNOWN;
  }

  return constantValue(operator === "!==" ? !verdict : verdict);
}

function strictEqualVerdict(left: AbstractValue, right: AbstractValue) {
  const leftConstant = constantOf(left);
  const rightConstant = constantOf(right);

  if (leftConstant.ok && rightConstant.ok) {
    return leftConstant.value === rightConstant.value;
  }

  if (leftConstant.ok && right.kind === "interval") {
    if (right.min === right.max) {
      return leftConstant.value === right.min;
    }

    if (typeof leftConstant.value !== "number") {
      return null;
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

    if (typeof rightConstant.value !== "number") {
      return null;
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

function evalLogical(
  node: t.LogicalExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  if (
    containsEvaluatedEffects(node.left) ||
    containsEvaluatedEffects(node.right)
  ) {
    return UNKNOWN;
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

/** 判断抽象值是否一定为 null / undefined。 */
export function isDefinitelyNullish(value: AbstractValue) {
  if (value.kind === "nullish") {
    return true;
  }

  if (value.kind !== "constant") {
    return false;
  }

  return value.value === null || value.value === undefined;
}

/** 判断抽象值是否一定非 nullish。 */
export function isDefinitelyNonNullish(value: AbstractValue) {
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

function evalConditional(
  node: t.ConditionalExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  if (
    containsEvaluatedEffects(node.test) ||
    containsEvaluatedEffects(node.consequent) ||
    containsEvaluatedEffects(node.alternate)
  ) {
    return UNKNOWN;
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

function evalTemplate(
  node: t.TemplateLiteral,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const folded = evaluateConstant(node);

  if (folded.ok) {
    return constantValue(folded.value);
  }

  if (
    node.expressions.some((expression) => containsEvaluatedEffects(expression))
  ) {
    return UNKNOWN;
  }

  let prefix = "";
  let open = false;

  for (let index = 0; index < node.quasis.length; index++) {
    const quasi = node.quasis[index];

    if (!quasi) {
      return UNKNOWN;
    }

    const { cooked } = quasi.value;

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

function evalSequence(
  node: t.SequenceExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  if (
    node.expressions.some((expression) => containsEvaluatedEffects(expression))
  ) {
    return UNKNOWN;
  }

  let value = UNKNOWN;

  for (const expression of node.expressions) {
    value = evalNode(expression, state, options);

    if (value.kind === "bottom") {
      return BOTTOM;
    }
  }

  return value;
}

function evalAssignmentValue(
  node: t.AssignmentExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  if (t.isIdentifier(node.left)) {
    const previous = lookupIdentifier(node.left, state, options);

    if (node.operator === "=") {
      return evalNode(node.right, state, options);
    }

    if (isLogicalAssignment(node.operator)) {
      return logicalAssignmentValue(
        node.operator,
        previous,
        node.right,
        state,
        options
      );
    }

    const right = evalNode(node.right, state, options);

    if (previous.kind === "bottom" || right.kind === "bottom") {
      return BOTTOM;
    }

    return abstractBinary(node.operator.slice(0, -1), previous, right);
  }

  const right = evalNode(node.right, state, options);

  if (node.operator === "=") {
    return right;
  }

  if (right.kind === "bottom" || isLogicalAssignment(node.operator)) {
    return UNKNOWN;
  }

  const left = evalNode(node.left, state, options);

  if (left.kind === "bottom") {
    return BOTTOM;
  }

  return abstractBinary(node.operator.slice(0, -1), left, right);
}

function isLogicalAssignment(operator: string) {
  return operator === "&&=" || operator === "||=" || operator === "??=";
}

function logicalAssignmentValue(
  operator: string,
  previous: AbstractValue,
  rightNode: t.Expression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  if (operator === "&&=" || operator === "||=") {
    const truth = abstractTruthiness(previous);
    const skip = operator === "&&=" ? "false" : "true";
    const take = operator === "&&=" ? "true" : "false";

    if (truth === skip) {
      return previous;
    }

    if (truth === take) {
      return evalNode(rightNode, state, options);
    }

    return UNKNOWN;
  }

  if (isDefinitelyNullish(previous)) {
    return evalNode(rightNode, state, options);
  }

  if (isDefinitelyNonNullish(previous)) {
    return previous;
  }

  return UNKNOWN;
}

function evalUpdateValue(
  node: t.UpdateExpression,
  state: AbstractState,
  options?: AbstractEvalOptions
) {
  const argument = evalNode(node.argument, state, options);

  if (argument.kind === "bottom") {
    return BOTTOM;
  }

  const range = numberRange(argument);

  if (!range || Number.isNaN(range.min) || Number.isNaN(range.max)) {
    return UNKNOWN;
  }

  if (!node.prefix) {
    return intervalValue(range.min, range.max);
  }

  const delta = node.operator === "++" ? 1 : -1;

  return intervalOrUnknown(range.min + delta, range.max + delta);
}

function intervalOrUnknown(min: number, max: number) {
  if (Number.isNaN(min) || Number.isNaN(max)) {
    return UNKNOWN;
  }

  return intervalValue(min, max);
}

/** 精化逻辑测试时，操作数是否可证明不会在执行中产生状态副作用。 */
export function refinementOperandIsPure(
  node: t.Node | null | undefined
): boolean {
  if (!node) return false;
  if (t.isParenthesizedExpression(node)) {
    return refinementOperandIsPure(node.expression);
  }
  if (t.isIdentifier(node) || t.isLiteral(node) || t.isThisExpression(node)) {
    return true;
  }
  if (t.isUnaryExpression(node)) {
    return (
      (node.operator === "!" || node.operator === "typeof") &&
      refinementOperandIsPure(node.argument)
    );
  }
  if (t.isBinaryExpression(node)) {
    return (
      (node.operator === "===" || node.operator === "!==") &&
      refinementOperandIsPure(node.left) &&
      refinementOperandIsPure(node.right)
    );
  }
  return (
    t.isLogicalExpression(node) &&
    refinementOperandIsPure(node.left) &&
    refinementOperandIsPure(node.right)
  );
}

/** 精化上下文：仅需解析标识符绑定 key。 */
export interface RefineContext {
  readonly resolveKey: (identifier: t.Identifier) => string | null;
}

/** 按测试极性精化单个标识符（矛盾时返回 bottom）。 */
export function refineIdentifier(
  identifier: t.Identifier,
  polarity: boolean,
  state: AbstractState,
  value: AbstractValue,
  context: RefineContext
) {
  const key = context.resolveKey(identifier);

  if (key == null || key.startsWith("global:")) {
    return state;
  }

  const refined = polarity ? truthyValue(value) : falsyValue(value);

  if (refined === null) {
    return createBottomState();
  }

  if (refined === value) {
    return state;
  }

  const out = cloneState(state);
  out.set(key, refined);

  return out;
}

function truthyValue(value: AbstractValue) {
  switch (value?.kind) {
    case "constant": {
      return value.value ? value : null;
    }

    case "truthy":
    case "object": {
      return value;
    }

    case "nullish":
    case "falsy": {
      return null;
    }

    case "interval": {
      if (value.min > 0 || value.max < 0) {
        return value;
      }
      if (value.min === 0 && value.max === 0) {
        return null;
      }
      return TRUTHY;
    }

    case "string": {
      return value.prefix.length > 0 ? value : TRUTHY;
    }

    default: {
      return TRUTHY;
    }
  }
}

function falsyValue(value: AbstractValue) {
  switch (value?.kind) {
    case "constant": {
      return value.value ? null : value;
    }

    case "falsy":
    case "nullish": {
      return value;
    }

    case "truthy":
    case "object": {
      return null;
    }

    case "interval": {
      if (value.min > 0 || value.max < 0) {
        return null;
      }
      return FALSY;
    }

    case "string": {
      return value.prefix.length > 0 ? null : FALSY;
    }

    default: {
      return FALSY;
    }
  }
}

function containsEvaluatedEffects(node: t.Node | null | undefined) {
  if (!node || isFunctionNode(node) || isClassNode(node)) {
    return false;
  }

  switch (node.type) {
    case "AssignmentExpression":
    case "UpdateExpression":
    case "CallExpression":
    case "NewExpression":
    case "OptionalCallExpression":
    case "TaggedTemplateExpression":
    case "AwaitExpression":
    case "YieldExpression": {
      return true;
    }

    default: {
      for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = Reflect.get(node, key);

        if (Array.isArray(child)) {
          for (const item of child) {
            if (t.isNode(item) && containsEvaluatedEffects(item)) {
              return true;
            }
          }
        } else if (t.isNode(child) && containsEvaluatedEffects(child)) {
          return true;
        }
      }

      return false;
    }
  }
}
