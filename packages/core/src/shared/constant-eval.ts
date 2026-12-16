import * as t from "@babel/types";

/** Primitive values that the constant evaluator may return. */
export type PrimitiveConstant =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined;

/** Intermediate values supported while evaluating literal arrays and objects. */
export type EvaluatedConstant =
  | PrimitiveConstant
  | EvaluatedConstant[]
  | { [key: string]: EvaluatedConstant };

/** Check the primitive runtime-value domain accepted by constant operators. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- type guard validates an external IR attribute
export function isPrimitiveConstant(
  value: unknown
): value is PrimitiveConstant {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  );
}

/** Options for constant evaluation. */
export interface ConstantEvaluationOptions {
  readonly assumeCleanPrototypes?: boolean;
}

/** Discriminated result of constant evaluation. */
export type ConstantEvaluation =
  | { readonly ok: true; readonly value: PrimitiveConstant }
  | { readonly ok: false; readonly value: undefined };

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
 * 只接受真正的“自包含”表达式：字面量、字面量数组 / 对象、常量运算、
 * 模板字符串、三元 / 逗号表达式，以及这些值的**自身数据属性**读取
 * （如 `"false"[0]`、`[1, 2].length`、`({ a: 1 }).a`）。**不解析任何
 * 标识符**（包括 undefined / NaN / Infinity），因此不会被作用域遮蔽或
 * getter 影响；原型继承属性（`[]["filter"]`）与任何调用都不求值。
 *
 * 求值失败时返回 `{ ok: false }`，调用方保持原表达式不变。
 */
/**
 * 应用一元运算符。调用方必须保证该运算符受支持。
 *
 * 抽出来供“局部常量传播”复用，避免两套运算符语义漂移。
 */
export function applyUnaryOperator(operator: string, value: PrimitiveConstant) {
  let result: PrimitiveConstant;

  switch (operator) {
    case "+": {
      if (typeof value === "bigint") {
        throw new TypeError("invalid unary plus operand");
      }

      result = Number(value);
      break;
    }

    case "-": {
      result = typeof value === "bigint" ? -value : -Number(value);
      break;
    }

    case "~": {
      result = typeof value === "bigint" ? ~value : ~Number(value);
      break;
    }

    case "!": {
      result = !value;
      break;
    }

    case "void": {
      result = undefined;
      break;
    }

    case "typeof": {
      result = typeof value;
      break;
    }

    default: {
      throw new Error(`unsupported unary operator: ${operator}`);
    }
  }

  return result;
}

interface NumberOperands {
  readonly kind: "number";
  readonly left: number;
  readonly right: number;
}

interface BigIntOperands {
  readonly kind: "bigint";
  readonly left: bigint;
  readonly right: bigint;
}

type NumericOperands = NumberOperands | BigIntOperands;

type NumericOperandsOf = (
  left: PrimitiveConstant,
  right: PrimitiveConstant
) => NumericOperands;

const numericOperands: NumericOperandsOf = (left, right) => {
  if (typeof left === "bigint" || typeof right === "bigint") {
    if (typeof left !== "bigint" || typeof right !== "bigint") {
      throw new TypeError("cannot mix BigInt and non-BigInt operands");
    }

    return { kind: "bigint", left, right };
  }

  return { kind: "number", left: Number(left), right: Number(right) };
};

function numericForBigIntComparison(value: PrimitiveConstant) {
  if (typeof value === "bigint" || typeof value === "number") {
    return value;
  }

  if (value === null) {
    return 0n;
  }

  if (value === undefined) {
    return Number.NaN;
  }

  if (typeof value === "boolean") {
    return value ? 1n : 0n;
  }

  const text = value.trim();

  if (text === "") {
    return 0n;
  }

  // Mirror StringToBigInt: decimal integers with an optional sign, or
  // unsigned 0x / 0o / 0b prefixed integers.
  const decimalInteger = /^[+-]?\d+$/;
  const radixInteger = /^0(?:[xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)$/;

  return decimalInteger.test(text) || radixInteger.test(text)
    ? BigInt(text)
    : Number.NaN;
}

function comparePrimitives(left: PrimitiveConstant, right: PrimitiveConstant) {
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }

  const comparable =
    typeof left === "bigint" || typeof right === "bigint"
      ? {
          left: numericForBigIntComparison(left),
          right: numericForBigIntComparison(right),
        }
      : numericOperands(left, right);

  if (Number.isNaN(comparable.left) || Number.isNaN(comparable.right)) {
    return null;
  }

  return comparable.left < comparable.right
    ? -1
    : comparable.left > comparable.right
      ? 1
      : 0;
}

function relational(
  operator: string,
  left: PrimitiveConstant,
  right: PrimitiveConstant
) {
  const comparison = comparePrimitives(left, right);

  if (comparison == null) {
    return false;
  }

  switch (operator) {
    case "<": {
      return comparison < 0;
    }

    case "<=": {
      return comparison <= 0;
    }

    case ">": {
      return comparison > 0;
    }

    case ">=": {
      return comparison >= 0;
    }

    default: {
      throw new Error(`unsupported relational operator: ${operator}`);
    }
  }
}

/** 应用二元运算符。调用方必须保证该运算符受支持。 */
export function applyBinaryOperator(
  operator: string,
  left: PrimitiveConstant,
  right: PrimitiveConstant
) {
  if (
    operator === "+" &&
    (typeof left === "string" || typeof right === "string")
  ) {
    return String(left) + String(right);
  }

  if (
    operator === "<" ||
    operator === "<=" ||
    operator === ">" ||
    operator === ">="
  ) {
    return relational(operator, left, right);
  }

  if (
    operator === "==" ||
    operator === "!=" ||
    operator === "===" ||
    operator === "!=="
  ) {
    // oxlint-disable-next-line eqeqeq -- loose equality is the modeled JavaScript semantics
    return operator === "=="
      ? left == right
      : operator === "!="
        ? left != right
        : operator === "==="
          ? left === right
          : left !== right;
  }

  const operands = numericOperands(left, right);

  function calculate(
    numberOp: (a: number, b: number) => number,
    bigintOp: (a: bigint, b: bigint) => bigint
  ) {
    return operands.kind === "bigint"
      ? bigintOp(operands.left, operands.right)
      : numberOp(operands.left, operands.right);
  }

  switch (operator) {
    case "+": {
      return calculate(
        (a, b) => a + b,
        (a, b) => a + b
      );
    }
    case "-": {
      return calculate(
        (a, b) => a - b,
        (a, b) => a - b
      );
    }
    case "*": {
      return calculate(
        (a, b) => a * b,
        (a, b) => a * b
      );
    }
    case "/": {
      return calculate(
        (a, b) => a / b,
        (a, b) => a / b
      );
    }
    case "%": {
      return calculate(
        (a, b) => a % b,
        (a, b) => a % b
      );
    }
    case "**": {
      return calculate(
        (a, b) => a ** b,
        (a, b) => a ** b
      );
    }
    case "<<": {
      return calculate(
        (a, b) => a << b,
        (a, b) => a << b
      );
    }
    case ">>": {
      return calculate(
        (a, b) => a >> b,
        (a, b) => a >> b
      );
    }
    case ">>>": {
      if (operands.kind === "bigint") {
        throw new TypeError("BigInt values do not support unsigned shift");
      }
      return operands.left >>> operands.right;
    }
    case "&": {
      return calculate(
        (a, b) => a & b,
        (a, b) => a & b
      );
    }
    case "|": {
      return calculate(
        (a, b) => a | b,
        (a, b) => a | b
      );
    }
    case "^": {
      return calculate(
        (a, b) => a ^ b,
        (a, b) => a ^ b
      );
    }
    default: {
      throw new Error(`unsupported binary operator: ${operator}`);
    }
  }
}

/**
 * 求值结果只暴露原始值：数组 / 对象可以作为中间值参与强制类型转换，
 * 但不能作为最终结果泄漏给分析层与生成器（`toLiteralNode` 无法表示它们）。
 */
export function evaluateConstant(
  node: t.Node | null | undefined,
  options: ConstantEvaluationOptions = {}
) {
  try {
    const value = evaluate(node, options);

    if (value !== null && typeof value === "object") {
      return { ok: false, value: undefined } satisfies ConstantEvaluation;
    }

    return { ok: true, value } satisfies ConstantEvaluation;
  } catch {
    return { ok: false, value: undefined } satisfies ConstantEvaluation;
  }
}

type Evaluate = (
  node: t.Node | null | undefined,
  options: ConstantEvaluationOptions
) => EvaluatedConstant;

const evaluate: Evaluate = (node, options) => {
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
    return evaluateTemplate(node, options);
  }

  if (t.isArrayExpression(node)) {
    return evaluateArray(node, options);
  }

  if (t.isObjectExpression(node)) {
    return evaluateObject(node, options);
  }

  if (t.isMemberExpression(node)) {
    return evaluateMember(node, options);
  }

  if (t.isParenthesizedExpression(node)) {
    return evaluate(node.expression, options);
  }

  if (t.isUnaryExpression(node)) {
    return evaluateUnary(node, options);
  }

  if (t.isBinaryExpression(node)) {
    return evaluateBinary(node, options);
  }

  if (t.isLogicalExpression(node)) {
    return evaluateLogical(node, options);
  }

  if (t.isConditionalExpression(node)) {
    return evaluate(node.test, options)
      ? evaluate(node.consequent, options)
      : evaluate(node.alternate, options);
  }

  if (t.isSequenceExpression(node)) {
    if (node.expressions.length === 0) {
      throw new Error("not a constant");
    }

    let value;

    for (const expression of node.expressions) {
      value = evaluate(expression, options);
    }

    return value;
  }

  throw new Error("not a constant");
};

/**
 * 数组字面量：只接受无洞、无 spread 的元素。
 *
 * 数组值只作为中间值参与 JS 强转（`+[]`、`![]`、`[...] + []`）；
 * `evaluateConstant` 最终只返回原始值，避免把对象值泄漏给分析层。
 */
function evaluateArray(
  node: t.ArrayExpression,
  options: ConstantEvaluationOptions
) {
  const values: EvaluatedConstant[] = [];

  for (const element of node.elements) {
    if (!element || t.isSpreadElement(element)) {
      throw new Error("not a constant array");
    }

    values.push(evaluate(element, options));
  }

  return values;
}

/**
 * 对象字面量：只接受普通数据属性，拒绝 spread / 方法 / getter / setter /
 * 计算键 / `__proto__`。普通对象通过原型继承的方法（`toString` 等）
 * 不属于自包含常量，读取它们会在 {@link readMember} 中被拒绝。
 */
function evaluateObject(
  node: t.ObjectExpression,
  options: ConstantEvaluationOptions
) {
  const value: Record<string, EvaluatedConstant> = {};

  for (const property of node.properties) {
    if (
      !t.isObjectProperty(property) ||
      property.computed ||
      property.shorthand
    ) {
      throw new Error("not a constant object");
    }

    const key = staticPropertyKey(property.key);

    if (key === "__proto__") {
      throw new Error("not a constant object");
    }

    value[key] = evaluate(property.value, options);
  }

  return value;
}

function staticPropertyKey(key: t.Node) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  throw new Error("not a constant key");
}

/**
 * 只解析**自身数据属性**：字符串 / 数组的下标与 `length`、对象字面量的
 * 自有键。原型继承属性（`[]["filter"]`、`({}).toString`）一律拒绝，
 * 因为它们的值不是可字面量化的常量。
 *
 * `assumeCleanPrototypes` 允许把 `""` 与越界数字下标补成 `undefined`。
 * 只有调用方证明程序中没有原型写入（且无 eval / with）时才可开启；
 * 标准原型不存在空字符串 / 越界下标属性，因此该补全是可靠的。
 */
function evaluateMember(
  node: t.MemberExpression,
  options: ConstantEvaluationOptions
) {
  const object = evaluate(node.object, options);
  let key: EvaluatedConstant;

  if (node.computed) {
    key = evaluate(node.property, options);
  } else if (t.isIdentifier(node.property)) {
    key = node.property.name;
  } else {
    throw new Error("not a constant");
  }

  return readMember(object, String(primitiveOf(key, options)), options);
}

/**
 * JavaScript primitive coercion for literal arrays / objects.
 *
 * Literal objects only contain non-callable data properties, so an own
 * `toString` shadows the intrinsic method and makes OrdinaryToPrimitive throw
 * with a TypeError. Standard Array.prototype.toString joins elements in order.
 */
function toPrimitive(value: EvaluatedConstant) {
  if (Array.isArray(value)) {
    return arrayToString(value);
  }

  if (value !== null && typeof value === "object") {
    if (Object.hasOwn(value, "toString")) {
      throw new TypeError("non-callable toString");
    }

    return "[object Object]";
  }

  return value;
}

const arrayToString: (value: readonly EvaluatedConstant[]) => string = (
  value
) => value.map(joinedElement).join(",");

const joinedElement: (value: EvaluatedConstant) => string = (value) => {
  if (value === null || value === undefined) {
    return "";
  }

  if (Array.isArray(value)) {
    return arrayToString(value);
  }

  if (typeof value === "object") {
    return String(toPrimitive(value));
  }

  return String(value);
};

/**
 * Coerce object / array intermediates only when the caller proved that no
 * prototype mutation can change ToPrimitive / ToString behavior.
 */
function primitiveOf(
  value: EvaluatedConstant,
  options: ConstantEvaluationOptions
) {
  if (value !== null && typeof value === "object") {
    if (!options.assumeCleanPrototypes) {
      throw new Error("prototype-dependent coercion");
    }

    return toPrimitive(value);
  }

  return value;
}

function readMember(
  value: EvaluatedConstant,
  key: string,
  options: ConstantEvaluationOptions
) {
  if (typeof value === "string") {
    if (key === "length") {
      return value.length;
    }

    if (isArrayIndex(key)) {
      const index = Number(key);

      if (index < value.length) {
        return value[index];
      }

      return missingMember(key, options);
    }

    return missingMember(key, options);
  }

  if (Array.isArray(value)) {
    if (key === "length") {
      return value.length;
    }

    if (isArrayIndex(key)) {
      const index = Number(key);

      if (index < value.length) {
        return value[index];
      }

      return missingMember(key, options);
    }

    return missingMember(key, options);
  }

  if (value !== null && typeof value === "object") {
    if (Object.hasOwn(value, key)) {
      return value[key];
    }

    return missingMember(key, options);
  }

  throw new Error("not a member-capable constant");
}

function missingMember(key: string, options: ConstantEvaluationOptions) {
  if (!options.assumeCleanPrototypes) {
    throw new Error("not an own property");
  }

  // 标准原型链上不存在空字符串属性；JSFuck 用 `[][[]]` 表示 undefined。
  // 数字越界下标仍然保持原样：既有契约要求 `[1, 2][5]` 不被折叠。
  if (key === "") {
    const missing: EvaluatedConstant = undefined;
    return missing;
  }

  throw new Error("not an own property");
}

function isArrayIndex(key: string) {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key));
}

function evaluateTemplate(
  node: t.TemplateLiteral,
  options: ConstantEvaluationOptions
) {
  let result = "";

  for (let i = 0; i < node.quasis.length; i++) {
    const quasi = node.quasis[i];

    if (!quasi) {
      throw new Error("invalid template");
    }

    const { cooked } = quasi.value;

    if (cooked == null) {
      throw new Error("invalid template");
    }

    result += cooked;

    if (i < node.expressions.length) {
      const expression = node.expressions[i];

      if (!expression) {
        throw new Error("invalid template");
      }

      result += String(primitiveOf(evaluate(expression, options), options));
    }
  }

  return result;
}

function evaluateUnary(
  node: t.UnaryExpression,
  options: ConstantEvaluationOptions
) {
  if (!UNARY_OPERATORS.has(node.operator)) {
    throw new Error(`unsupported unary operator: ${node.operator}`);
  }

  const value = evaluate(node.argument, options);

  if (node.operator === "typeof") {
    return typeof value;
  }

  if (node.operator === "!") {
    return !value;
  }

  // `void` evaluates its operand for effects but never coerces it.
  if (node.operator === "void") {
    return applyUnaryOperator(node.operator, null);
  }

  return applyUnaryOperator(node.operator, primitiveOf(value, options));
}

function evaluateBinary(
  node: t.BinaryExpression,
  options: ConstantEvaluationOptions
) {
  if (!BINARY_OPERATORS.has(node.operator)) {
    throw new Error(`unsupported binary operator: ${node.operator}`);
  }

  const left = evaluate(node.left, options);
  const right = evaluate(node.right, options);

  if (
    node.operator === "==" ||
    node.operator === "!=" ||
    node.operator === "===" ||
    node.operator === "!=="
  ) {
    switch (node.operator) {
      case "==": {
        return looseEqual(left, right, options);
      }

      case "!=": {
        return !looseEqual(left, right, options);
      }

      case "===": {
        return left === right;
      }

      default: {
        return left !== right;
      }
    }
  }

  return applyBinaryOperator(
    node.operator,
    primitiveOf(left, options),
    primitiveOf(right, options)
  );
}

function isReferenceObject(value: EvaluatedConstant) {
  return value !== null && typeof value === "object";
}

function looseEqual(
  left: EvaluatedConstant,
  right: EvaluatedConstant,
  options: ConstantEvaluationOptions
) {
  const leftNullish = left === null || left === undefined;
  const rightNullish = right === null || right === undefined;

  // null == undefined only; neither side is coerced or invokes user code.
  if (leftNullish || rightNullish) {
    return leftNullish && rightNullish;
  }

  const leftObject = isReferenceObject(left);
  const rightObject = isReferenceObject(right);

  // Distinct literal references compare by identity under `==`; no coercion.
  if (leftObject && rightObject) {
    return left === right;
  }

  const leftValue = leftObject ? primitiveOf(left, options) : left;
  const rightValue = rightObject ? primitiveOf(right, options) : right;

  // oxlint-disable-next-line eqeqeq -- loose equality is the modeled JavaScript semantics
  return leftValue == rightValue;
}

function evaluateLogical(
  node: t.LogicalExpression,
  options: ConstantEvaluationOptions
) {
  const left = evaluate(node.left, options);

  switch (node.operator) {
    case "&&": {
      return left ? evaluate(node.right, options) : left;
    }

    case "||": {
      return left ? left : evaluate(node.right, options);
    }

    case "??": {
      return left !== null && left !== undefined
        ? left
        : evaluate(node.right, options);
    }

    default: {
      throw new Error(`unsupported logical operator: ${node.operator}`);
    }
  }
}
