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
export function applyUnaryOperator(operator, value) {
  let result;

  switch (operator) {
    case "+": {
      result = +value;
      break;
    }

    case "-": {
      result = -value;
      break;
    }

    case "~": {
      result = ~value;
      break;
    }

    case "!": {
      result = !value;
      break;
    }

    case "void": {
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

/**
 * 求值结果只暴露原始值：数组 / 对象可以作为中间值参与强制类型转换，
 * 但不能作为最终结果泄漏给分析层与生成器（`toLiteralNode` 无法表示它们）。
 */
export function evaluateConstant(node, options = {}) {
  try {
    const value = evaluate(node, options);

    if (value !== null && typeof value === "object") {
      return { ok: false, value: undefined };
    }

    return { ok: true, value };
  } catch {
    return { ok: false, value: undefined };
  }
}

function evaluate(node, options) {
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
    let value;

    for (const expression of node.expressions) {
      value = evaluate(expression, options);
    }

    return value;
  }

  throw new Error("not a constant");
}

/**
 * 数组字面量：只接受无洞、无 spread 的元素。
 *
 * 数组值只作为中间值参与 JS 强转（`+[]`、`![]`、`[...] + []`）；
 * `evaluateConstant` 最终只返回原始值，避免把对象值泄漏给分析层。
 */
function evaluateArray(node, options) {
  const values = [];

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
function evaluateObject(node, options) {
  const value = {};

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

function staticPropertyKey(key) {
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
function evaluateMember(node, options) {
  if (node.optional) {
    throw new Error("not a constant");
  }

  const object = evaluate(node.object, options);
  const key = node.computed
    ? evaluate(node.property, options)
    : node.property.name;

  if (typeof key === "symbol") {
    throw new Error("not a constant key");
  }

  // 计算键按 JS ToPropertyKey 强转（`[][[]]` 的键是 `String([])` === ""）。
  // 对象键会走原型上的 toString / join，只有在原型未被改写时才可靠。
  if (key !== null && typeof key === "object") {
    if (!options.assumeCleanPrototypes) {
      throw new Error("not a constant key");
    }
  }

  return readMember(object, String(key), options);
}

function readMember(value, key, options) {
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

function missingMember(key, options) {
  if (!options.assumeCleanPrototypes) {
    throw new Error("not an own property");
  }

  // 标准原型链上不存在空字符串属性；JSFuck 用 `[][[]]` 表示 undefined。
  // 数字越界下标仍然保持原样：既有契约要求 `[1, 2][5]` 不被折叠。
  if (key === "") {
    return;
  }

  throw new Error("not an own property");
}

function isArrayIndex(key) {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key));
}

function evaluateTemplate(node, options) {
  let result = "";

  for (let i = 0; i < node.quasis.length; i++) {
    const { cooked } = node.quasis[i].value;

    if (cooked == null) {
      throw new Error("invalid template");
    }

    result += cooked;

    if (i < node.expressions.length) {
      result += String(evaluate(node.expressions[i], options));
    }
  }

  return result;
}

function evaluateUnary(node, options) {
  if (!UNARY_OPERATORS.has(node.operator)) {
    throw new Error(`unsupported unary operator: ${node.operator}`);
  }

  const value = evaluate(node.argument, options);

  return applyUnaryOperator(node.operator, value);
}

function evaluateBinary(node, options) {
  if (!BINARY_OPERATORS.has(node.operator)) {
    throw new Error(`unsupported binary operator: ${node.operator}`);
  }

  const left = evaluate(node.left, options);
  const right = evaluate(node.right, options);

  return applyBinaryOperator(node.operator, left, right);
}

function evaluateLogical(node, options) {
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
