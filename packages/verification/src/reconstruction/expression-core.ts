import { parseExpression } from "@babel/parser";
import * as t from "@babel/types";
import type {
  BinaryExpression,
  ConditionalExpression,
  Expression,
  LogicalExpression,
  ParenthesizedExpression,
  UnaryExpression,
} from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import type { Arith, Bool, Context } from "z3-solver";

/**
 * CJ-Core-Int-Pure v0：一个**形式化界定**的纯表达式子集。
 *
 * 允许：整数字面量、布尔/空字面量、标识符、一元 `! - + ~`、算术/位运算/
 * 比较/相等、`&& || ??`、三元、逗号、括号。
 *
 * 禁止：调用、成员访问、对象/数组、函数、赋值、`this` / `arguments` /
 * `eval` / `with`、异步、模块、模板字符串、正则、getter / Proxy。
 *
 * 语义口径：
 * - 表达式求值只依赖一个预先给定的环境（标识符必须已定义，读取未定义
 *   标识符抛 `ReferenceError`），因此不存在 TDZ、getter、Proxy；
 * - 所有值都是原始值；
 * - `evaluateExpression()` 是该子集的**参考操作语义**（按 JS 求值顺序，
 *   含短路、真值转换、ToInt32/Uint32、完成值）；
 * - 证明子集进一步限制为“整数算术 + 比较 + 逻辑 + 三元”，不含
 *   `/ % **`、位运算、字符串与 `null`；这些只做差分验证。
 */
export const CORE_SUBSET = Object.freeze({
  id: "cj-core-int-pure-v0",
  proven: [
    "integer literals",
    "identifiers (predefined environment)",
    "+ - *",
    "=== !== == != < > <= >=",
    "&& || !",
    "conditional",
    "sequence",
  ],
  testedOnly: [
    "/ % **",
    "| & ^ << >> >>> ~",
    "string / boolean / null values",
    "??",
    "typeof",
  ],
  excluded: [
    "call",
    "member access",
    "object / array",
    "function",
    "assignment",
    "this / arguments",
    "eval / with",
    "async / generator",
    "module",
    "template literal",
    "regexp",
    "getter / Proxy",
  ],
  valueDomain: "primitive values only",
});

const ALLOWED_BINARY = new Set([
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
  "===",
  "!==",
  "==",
  "!=",
]);

const ALLOWED_LOGICAL = new Set(["&&", "||", "??"]);

const ALLOWED_UNARY = new Set(["!", "-", "+", "~", "typeof"]);

const ALLOWED_NODE_TYPES = new Set([
  "NumericLiteral",
  "StringLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "Identifier",
  "UnaryExpression",
  "BinaryExpression",
  "LogicalExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "ParenthesizedExpression",
]);

/** 子集内的原始值。 */
export type CoreValue = string | number | boolean | null | undefined;

/** 表达式环境：标识符 → 原始值。 */
export type CoreEnvironment = Record<string, CoreValue>;

/** 参考求值的 trace 条目。 */
export interface CoreTraceEntry {
  type: string;
  value: CoreValue;
}

/** `checkCoreExpression()` 的稳定结果。 */
type CoreCheck =
  | { ok: true; reason: null; node: null }
  | { ok: false; reason: string; node: Expression | null };

/** 解析并校验一个 CJ-Core 表达式；不合法时抛出带 `code` 的错误。 */
export function parseCoreExpression(code: string) {
  if (typeof code !== "string") {
    throw new TypeError("parseCoreExpression() expects a string");
  }

  const ast = parseExpression(code, { plugins: [] });
  const check = checkCoreExpression(ast);

  if (!check.ok) {
    throw coreError("CoreSubsetError", check.reason);
  }

  return ast;
}

/** 校验 AST 是否完全落在 CJ-Core 内。 */
export const checkCoreExpression: (node: Expression) => CoreCheck = (node) => {
  if (!node || typeof node !== "object") {
    return { ok: false, reason: "invalid expression node", node: null };
  }

  const stack: Expression[] = [node];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current || typeof current !== "object") {
      return { ok: false, reason: "invalid expression node", node: null };
    }

    const type = Reflect.get(current, "type");

    if (typeof type !== "string") {
      return {
        ok: false,
        reason: "invalid expression node",
        node: current,
      };
    }

    if (!ALLOWED_NODE_TYPES.has(type)) {
      return {
        ok: false,
        reason: `forbidden node ${type}`,
        node: current,
      };
    }

    const validationProblem = validateNodeFields(current);

    if (validationProblem) {
      return { ok: false, reason: validationProblem, node: current };
    }

    if (
      current.type === "BinaryExpression" &&
      !ALLOWED_BINARY.has(current.operator)
    ) {
      return {
        ok: false,
        reason: `forbidden binary operator ${current.operator}`,
        node: current,
      };
    }

    if (
      current.type === "LogicalExpression" &&
      !ALLOWED_LOGICAL.has(current.operator)
    ) {
      return {
        ok: false,
        reason: `forbidden logical operator ${current.operator}`,
        node: current,
      };
    }

    if (
      current.type === "UnaryExpression" &&
      !ALLOWED_UNARY.has(current.operator)
    ) {
      return {
        ok: false,
        reason: `forbidden unary operator ${current.operator}`,
        node: current,
      };
    }

    if (
      current.type === "NumericLiteral" &&
      !Number.isSafeInteger(current.value)
    ) {
      return {
        ok: false,
        reason: "numeric literal must be a finite safe integer",
        node: current,
      };
    }

    for (const child of expressionChildren(current)) {
      stack.push(child);
    }
  }

  return { ok: true, reason: null, node: null };
};

function isExpressionNode(value: unknown): value is Expression {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "type") === "string"
  );
}

function validateNodeFields(node: Expression) {
  switch (node.type) {
    case "Identifier": {
      return typeof node.name === "string" ? null : "invalid identifier node";
    }

    case "StringLiteral": {
      return typeof node.value === "string"
        ? null
        : "invalid string literal node";
    }

    case "BooleanLiteral": {
      return typeof node.value === "boolean"
        ? null
        : "invalid boolean literal node";
    }

    case "NullLiteral": {
      return null;
    }

    case "UnaryExpression": {
      return typeof node.operator === "string" &&
        isExpressionNode(node.argument)
        ? null
        : "invalid unary expression node";
    }

    case "BinaryExpression": {
      return typeof node.operator === "string" &&
        isExpressionNode(node.left) &&
        isExpressionNode(node.right)
        ? null
        : "invalid binary expression node";
    }

    case "LogicalExpression": {
      return typeof node.operator === "string" &&
        isExpressionNode(node.left) &&
        isExpressionNode(node.right)
        ? null
        : "invalid logical expression node";
    }

    case "ConditionalExpression": {
      return isExpressionNode(node.test) &&
        isExpressionNode(node.consequent) &&
        isExpressionNode(node.alternate)
        ? null
        : "invalid conditional expression node";
    }

    case "SequenceExpression": {
      return Array.isArray(node.expressions) &&
        node.expressions.length > 0 &&
        node.expressions.every((entry) => isExpressionNode(entry))
        ? null
        : "invalid sequence expression node";
    }

    case "ParenthesizedExpression": {
      return isExpressionNode(node.expression)
        ? null
        : "invalid parenthesized expression node";
    }

    default: {
      return null;
    }
  }
}

function assertCoreExpression(node: Expression | null | undefined) {
  if (!node || typeof node !== "object") {
    throw coreError("CoreSubsetError", "invalid expression node");
  }

  const check = checkCoreExpression(node);

  if (!check.ok) {
    throw coreError("CoreSubsetError", check.reason);
  }
}

/**
 * 取括号表达式的内部节点。
 *
 * Babel 的 `ParenthesizedExpression.expression` 类型允许 `PrivateName`，但
 * `parseExpression()` 产出的表达式树不会包含私有名。
 */
const parenthesizedExpression: (node: ParenthesizedExpression) => Expression = (
  node
) => {
  // SAFETY: parseExpression() never produces a PrivateName in this position,
  // so the runtime node is always an Expression.
  return node.expression as Expression;
};

const binaryLeft: (node: BinaryExpression) => Expression = (node) => {
  // SAFETY: a PrivateName left operand is only possible for the `in` operator,
  // which CJ-Core rejects and parseExpression() with no plugins cannot produce.
  return node.left as Expression;
};

function expressionChildren(node: Expression) {
  switch (node.type) {
    case "ParenthesizedExpression": {
      return [parenthesizedExpression(node)];
    }

    case "UnaryExpression": {
      return [node.argument];
    }

    case "BinaryExpression": {
      return [binaryLeft(node), node.right];
    }

    case "LogicalExpression": {
      return [node.left, node.right];
    }

    case "ConditionalExpression": {
      return [node.test, node.consequent, node.alternate];
    }

    case "SequenceExpression": {
      return node.expressions;
    }

    default: {
      return [];
    }
  }
}

/** 收集表达式里自由出现的标识符名（排序后保证确定性）。 */
export function collectVariables(node: Expression) {
  const names = new Set<string>();

  walkExpression(node, (current) => {
    if (current.type === "Identifier") {
      names.add(current.name);
    }
  });

  return [...names].sort();
}

/** 参考求值（无 trace）：返回原始值。 */
export function evaluateExpression(
  node: Expression,
  env: CoreEnvironment
): CoreValue;
/** 参考求值（带 trace）：返回 `{ value, trace }`。 */
export function evaluateExpression(
  node: Expression,
  env: CoreEnvironment,
  options: { trace: CoreTraceEntry[] }
): { value: CoreValue; trace: CoreTraceEntry[] };
/** 参考求值：返回原始值；`trace` 记录按求值顺序产生的节点。 */
export function evaluateExpression(
  node: Expression,
  env: CoreEnvironment,
  options: { trace?: CoreTraceEntry[] | null } = {}
) {
  const trace = options.trace ?? null;
  const value = evaluateNode(node, env, trace);

  return trace ? { value, trace } : value;
}

const evaluateNode: (
  node: Expression,
  env: CoreEnvironment,
  trace: CoreTraceEntry[] | null
) => CoreValue = (node, env, trace) => {
  const record = (value: CoreValue) => {
    if (trace) {
      trace.push({ type: node.type, value });
    }

    return value;
  };

  switch (node.type) {
    case "NumericLiteral":
    case "StringLiteral":
    case "BooleanLiteral": {
      if (node.type === "NumericLiteral" && !Number.isSafeInteger(node.value)) {
        throw coreError(
          "CoreSubsetError",
          "numeric literal must be a finite safe integer"
        );
      }

      return record(node.value);
    }

    case "NullLiteral": {
      return record(null);
    }

    case "Identifier": {
      if (!Object.hasOwn(env, node.name)) {
        throw coreError(
          "ReferenceError",
          `${node.name} is not defined in the core environment`
        );
      }

      return record(env[node.name]);
    }

    case "ParenthesizedExpression": {
      return record(evaluateNode(parenthesizedExpression(node), env, trace));
    }

    case "UnaryExpression": {
      return record(
        evaluateUnary(node.operator, evaluateNode(node.argument, env, trace))
      );
    }

    case "BinaryExpression": {
      const left = evaluateNode(binaryLeft(node), env, trace);
      const right = evaluateNode(node.right, env, trace);

      return record(evaluateBinary(node.operator, left, right));
    }

    case "LogicalExpression": {
      return record(evaluateLogical(node, env, trace));
    }

    case "ConditionalExpression": {
      const test = evaluateNode(node.test, env, trace);

      return record(
        toBoolean(test)
          ? evaluateNode(node.consequent, env, trace)
          : evaluateNode(node.alternate, env, trace)
      );
    }

    case "SequenceExpression": {
      let value: CoreValue;

      for (const expression of node.expressions) {
        value = evaluateNode(expression, env, trace);
      }

      return record(value);
    }

    default: {
      throw coreError("CoreSubsetError", `unsupported node ${node.type}`);
    }
  }
};

function evaluateLogical(
  node: LogicalExpression,
  env: CoreEnvironment,
  trace: CoreTraceEntry[] | null
) {
  const left = evaluateNode(node.left, env, trace);

  if (node.operator === "&&") {
    return toBoolean(left) ? evaluateNode(node.right, env, trace) : left;
  }

  if (node.operator === "||") {
    return toBoolean(left) ? left : evaluateNode(node.right, env, trace);
  }

  // `??`
  if (left === null || left === undefined) {
    return evaluateNode(node.right, env, trace);
  }

  return left;
}

function evaluateUnary(operator: string, value: CoreValue) {
  switch (operator) {
    case "!": {
      return !toBoolean(value);
    }

    case "-": {
      return -toNumber(value);
    }

    case "+": {
      return toNumber(value);
    }

    case "~": {
      return ~toInt32(value);
    }

    case "typeof": {
      return typeof value;
    }

    default: {
      throw coreError("CoreSubsetError", `unsupported unary ${operator}`);
    }
  }
}

function evaluateBinary(operator: string, left: CoreValue, right: CoreValue) {
  switch (operator) {
    case "+": {
      if (typeof left === "string" || typeof right === "string") {
        return toStringValue(left) + toStringValue(right);
      }

      return toNumber(left) + toNumber(right);
    }

    case "-": {
      return toNumber(left) - toNumber(right);
    }

    case "*": {
      return toNumber(left) * toNumber(right);
    }

    case "/": {
      return toNumber(left) / toNumber(right);
    }

    case "%": {
      return toNumber(left) % toNumber(right);
    }

    case "**": {
      return toNumber(left) ** toNumber(right);
    }

    case "|": {
      return toInt32(left) | toInt32(right);
    }

    case "&": {
      return toInt32(left) & toInt32(right);
    }

    case "^": {
      return toInt32(left) ^ toInt32(right);
    }

    case "<<": {
      return toInt32(left) << (toUint32(right) & 31);
    }

    case ">>": {
      return toInt32(left) >> (toUint32(right) & 31);
    }

    case ">>>": {
      return toUint32(left) >>> (toUint32(right) & 31);
    }

    case "<":
    case ">":
    case "<=":
    case ">=": {
      return compare(operator, left, right);
    }

    case "===": {
      return left === right;
    }

    case "!==": {
      return left !== right;
    }

    case "==": {
      return looseEqual(left, right);
    }

    case "!=": {
      return !looseEqual(left, right);
    }

    default: {
      throw coreError("CoreSubsetError", `unsupported binary ${operator}`);
    }
  }
}

function compare(operator: string, left: CoreValue, right: CoreValue) {
  if (typeof left === "string" && typeof right === "string") {
    switch (operator) {
      case "<": {
        return left < right;
      }

      case ">": {
        return left > right;
      }

      case "<=": {
        return left <= right;
      }

      case ">=": {
        return left >= right;
      }

      default: {
        return false;
      }
    }
  }

  const a = toNumber(left);
  const b = toNumber(right);

  if (Number.isNaN(a) || Number.isNaN(b)) {
    return false;
  }

  switch (operator) {
    case "<": {
      return a < b;
    }

    case ">": {
      return a > b;
    }

    case "<=": {
      return a <= b;
    }

    case ">=": {
      return a >= b;
    }

    default: {
      return false;
    }
  }
}

/** 真值转换。 */
export const toBoolean = Boolean;

/** ToNumber：`null → 0`、`undefined → NaN`。 */
export function toNumber(value: CoreValue) {
  if (value === null) {
    return 0;
  }

  if (value === undefined) {
    return Number.NaN;
  }

  return Number(value);
}

/** ToString。 */
export const toStringValue = String;

/** ToInt32。 */
export function toInt32(value: CoreValue) {
  const number = toNumber(value);

  if (!Number.isFinite(number) || number === 0) {
    return 0;
  }

  const truncated = Math.trunc(number);
  const modulo = ((truncated % 4_294_967_296) + 4_294_967_296) % 4_294_967_296;

  return modulo >= 2_147_483_648 ? modulo - 4_294_967_296 : modulo;
}

/** ToUint32。 */
export function toUint32(value: CoreValue) {
  const number = toNumber(value);

  if (!Number.isFinite(number) || number === 0) {
    return 0;
  }

  const truncated = Math.trunc(number);

  return ((truncated % 4_294_967_296) + 4_294_967_296) % 4_294_967_296;
}

/** 宽松相等（`==`）。 */
export const looseEqual: (left: CoreValue, right: CoreValue) => boolean = (
  left,
  right
) => {
  if (left === right) {
    return true;
  }

  if (
    (left === null && right === undefined) ||
    (left === undefined && right === null)
  ) {
    return true;
  }

  if (typeof left === "number" && typeof right === "string") {
    return left === toNumber(right);
  }

  if (typeof left === "string" && typeof right === "number") {
    return toNumber(left) === right;
  }

  if (typeof left === "boolean") {
    return looseEqual(toNumber(left), right);
  }

  if (typeof right === "boolean") {
    return looseEqual(left, toNumber(right));
  }

  return false;
};

/** 规范化表达式的可比树。 */
export type NormalizedExpression =
  | { type: "number"; value: string }
  | { type: "string"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "null" }
  | { type: "identifier"; name: string }
  | { type: "unary"; operator: string; argument: NormalizedExpression }
  | {
      type: "binary";
      operator: string;
      left: NormalizedExpression;
      right: NormalizedExpression;
    }
  | {
      type: "conditional";
      test: NormalizedExpression;
      consequent: NormalizedExpression;
      alternate: NormalizedExpression;
    }
  | { type: "sequence"; expressions: NormalizedExpression[] };

/** 规范化表达式：剥掉括号与原始文本，只保留可比的结构与规范值。 */
export const normalizeExpression: (node: Expression) => NormalizedExpression = (
  node
) => {
  assertCoreExpression(node);

  return normalizeValidExpression(node);
};

const normalizeValidExpression: (node: Expression) => NormalizedExpression = (
  node
) => {
  switch (node.type) {
    case "NumericLiteral": {
      return { type: "number", value: normalizeNumber(node.value) };
    }

    case "StringLiteral": {
      return { type: "string", value: node.value };
    }

    case "BooleanLiteral": {
      return { type: "boolean", value: node.value };
    }

    case "NullLiteral": {
      return { type: "null" };
    }

    case "Identifier": {
      return { type: "identifier", name: node.name };
    }

    case "ParenthesizedExpression": {
      return normalizeExpression(parenthesizedExpression(node));
    }

    case "UnaryExpression": {
      return {
        type: "unary",
        operator: node.operator,
        argument: normalizeExpression(node.argument),
      };
    }

    case "BinaryExpression":
    case "LogicalExpression": {
      return {
        type: "binary",
        operator: node.operator,
        left: normalizeExpression(
          node.type === "BinaryExpression" ? binaryLeft(node) : node.left
        ),
        right: normalizeExpression(node.right),
      };
    }

    case "ConditionalExpression": {
      return {
        type: "conditional",
        test: normalizeExpression(node.test),
        consequent: normalizeExpression(node.consequent),
        alternate: normalizeExpression(node.alternate),
      };
    }

    case "SequenceExpression": {
      const expressions: NormalizedExpression[] = [];

      // 逗号运算满足结合律：`(a, b), c` 与 `a, b, c` 的求值顺序和结果值
      // 相同。toSource() 会省略嵌套序列的括号，若这里保留嵌套结构，证书
      // 的 normalized 字段将与源码重新解析的结果不一致。
      for (const expression of node.expressions) {
        const normalized = normalizeExpression(expression);

        if (normalized.type === "sequence") {
          expressions.push(...normalized.expressions);
        } else {
          expressions.push(normalized);
        }
      }

      return {
        type: "sequence",
        expressions,
      };
    }

    default: {
      throw coreError("CoreSubsetError", `unsupported node ${node.type}`);
    }
  }
};

function normalizeNumber(value: number) {
  if (Object.is(value, -0)) {
    return "-0";
  }

  return String(value);
}

/** Babel 8 的 NumericLiteral 只接受非负有限数；负数用一元负号表示。 */
export function numberNode(value: number) {
  if (!Number.isSafeInteger(value)) {
    throw coreError(
      "CoreSubsetError",
      "numberNode() requires a finite safe integer"
    );
  }

  if (Object.is(value, -0)) {
    return t.unaryExpression("-", t.numericLiteral(0));
  }

  if (value < 0) {
    return t.unaryExpression("-", t.numericLiteral(-value));
  }

  return t.numericLiteral(value);
}

/** 参考值 → 稳定文本，便于跨 oracle 比较。 */
export function describeCoreValue(value: CoreValue) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }

    if (Object.is(value, -0)) {
      return "-0";
    }

    return String(value);
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  return `${typeof value}:${String(value)}`;
}

/** 表达式 → 源码（仅用于 oracle / 证据回放）。 */
export function toSource(node: Expression) {
  assertCoreExpression(node);

  try {
    return generate(node, { compact: true, comments: false });
  } catch (error) {
    throw coreError(
      "CoreSubsetError",
      `unable to serialize expression: ${messageOf(error)}`
    );
  }
}

/** Z3 编码结果：整数项或布尔项。 */
export type EncodedExpression =
  | { sort: "int"; term: Arith }
  | { sort: "bool"; term: Bool };

/**
 * 把表达式编码为 Z3 项。
 *
 * 只接受证明子集：整数算术 `+ - *`、比较、`&& || !`、三元、逗号；
 * 任何越界节点（字符串、`/ % **`、位运算、`??`、`typeof`）都会抛错，
 * 由调用方降级为“仅差分验证”。
 */
export const encodeExpression: (
  context: Context,
  node: Expression,
  variables?: Map<string, Arith>
) => EncodedExpression = (context, node, variables = new Map()) => {
  switch (node.type) {
    case "NumericLiteral": {
      if (!Number.isSafeInteger(node.value)) {
        throw coreError(
          "ProofSubsetError",
          "numeric literal must be a finite safe integer"
        );
      }

      return { sort: "int" as const, term: context.Int.val(node.value) };
    }

    case "BooleanLiteral": {
      return { sort: "bool" as const, term: context.Bool.val(node.value) };
    }

    case "Identifier": {
      if (!variables.has(node.name)) {
        variables.set(node.name, context.Int.const(node.name));
      }

      const term = variables.get(node.name);

      if (term === undefined) {
        throw coreError("ProofSubsetError", "unbound variable");
      }

      return { sort: "int" as const, term };
    }

    case "ParenthesizedExpression": {
      return encodeExpression(
        context,
        parenthesizedExpression(node),
        variables
      );
    }

    case "UnaryExpression": {
      return encodeUnary(context, node, variables);
    }

    case "BinaryExpression": {
      return encodeBinary(context, node, variables);
    }

    case "LogicalExpression": {
      return encodeLogical(context, node, variables);
    }

    case "ConditionalExpression": {
      return encodeConditional(context, node, variables);
    }

    case "SequenceExpression": {
      let encoded: EncodedExpression | null = null;

      for (const expression of node.expressions) {
        encoded = encodeExpression(context, expression, variables);
      }

      if (encoded === null) {
        throw coreError("ProofSubsetError", "empty sequence expression");
      }

      return encoded;
    }

    default: {
      throw coreError("ProofSubsetError", `unsupported node ${node.type}`);
    }
  }
};

function encodeUnary(
  context: Context,
  node: UnaryExpression,
  variables: Map<string, Arith>
) {
  if (node.operator === "!") {
    const argument = encodeExpression(context, node.argument, variables);

    return {
      sort: "bool" as const,
      term: context.Not(toBoolTerm(context, argument)),
    };
  }

  if (node.operator === "-") {
    const argument = encodeExpression(context, node.argument, variables);

    return {
      sort: "int" as const,
      term: context.Int.val(0).sub(toIntTerm(context, argument)),
    };
  }

  if (node.operator === "+") {
    return {
      sort: "int" as const,
      term: toIntTerm(
        context,
        encodeExpression(context, node.argument, variables)
      ),
    };
  }

  throw coreError("ProofSubsetError", `unsupported unary ${node.operator}`);
}

function encodeBinary(
  context: Context,
  node: BinaryExpression,
  variables: Map<string, Arith>
) {
  const left = encodeExpression(context, binaryLeft(node), variables);
  const right = encodeExpression(context, node.right, variables);

  if (node.operator === "+") {
    return {
      sort: "int" as const,
      term: requireInt(left).term.add(requireInt(right).term),
    };
  }

  if (node.operator === "-") {
    return {
      sort: "int" as const,
      term: requireInt(left).term.sub(requireInt(right).term),
    };
  }

  if (node.operator === "*") {
    return {
      sort: "int" as const,
      term: requireInt(left).term.mul(requireInt(right).term),
    };
  }

  return encodeComparison(context, node.operator, left, right);
}

function encodeComparison(
  context: Context,
  operator: string,
  left: EncodedExpression,
  right: EncodedExpression
) {
  const a = requireInt(left).term;
  const b = requireInt(right).term;

  switch (operator) {
    case "===":
    case "==": {
      return { sort: "bool" as const, term: a.eq(b) };
    }

    case "!==":
    case "!=": {
      return { sort: "bool" as const, term: context.Not(a.eq(b)) };
    }

    case "<": {
      return { sort: "bool" as const, term: a.lt(b) };
    }

    case ">": {
      return { sort: "bool" as const, term: a.gt(b) };
    }

    case "<=": {
      return { sort: "bool" as const, term: a.le(b) };
    }

    case ">=": {
      return { sort: "bool" as const, term: a.ge(b) };
    }

    default: {
      throw coreError("ProofSubsetError", `unsupported binary ${operator}`);
    }
  }
}

function encodeLogical(
  context: Context,
  node: LogicalExpression,
  variables: Map<string, Arith>
) {
  const left = encodeExpression(context, node.left, variables);
  const right = encodeExpression(context, node.right, variables);

  if (node.operator === "&&") {
    if (left.sort === "bool" && right.sort === "bool") {
      return {
        sort: "bool" as const,
        term: context.And(left.term, right.term),
      };
    }

    return {
      sort: "int" as const,
      term: context.If(
        context.Not(requireInt(left).term.eq(0)),
        requireInt(right).term,
        requireInt(left).term
      ),
    };
  }

  if (node.operator === "||") {
    if (left.sort === "bool" && right.sort === "bool") {
      return { sort: "bool" as const, term: context.Or(left.term, right.term) };
    }

    return {
      sort: "int" as const,
      term: context.If(
        context.Not(requireInt(left).term.eq(0)),
        requireInt(left).term,
        requireInt(right).term
      ),
    };
  }

  throw coreError("ProofSubsetError", `unsupported logical ${node.operator}`);
}

function encodeConditional(
  context: Context,
  node: ConditionalExpression,
  variables: Map<string, Arith>
) {
  const test = encodeExpression(context, node.test, variables);
  const consequent = encodeExpression(context, node.consequent, variables);
  const alternate = encodeExpression(context, node.alternate, variables);

  if (consequent.sort !== alternate.sort) {
    throw coreError(
      "ProofSubsetError",
      "conditional branches have mixed sorts"
    );
  }

  if (consequent.sort === "bool" && alternate.sort === "bool") {
    return {
      sort: "bool" as const,
      term: context.If(
        toBoolTerm(context, test),
        consequent.term,
        alternate.term
      ),
    };
  }

  return {
    sort: "int" as const,
    term: context.If(
      toBoolTerm(context, test),
      requireInt(consequent).term,
      requireInt(alternate).term
    ),
  };
}

function requireInt(encoded: EncodedExpression) {
  if (encoded.sort !== "int") {
    throw coreError("ProofSubsetError", "expected an integer expression");
  }

  return encoded;
}

/**
 * 把 int / bool 统一成整数项。JS 的 `+` / `-` 会对布尔值做 ToNumber
 * （true → 1，false → 0）；整数语义下用 `If(bool, 1, 0)` 建模。
 */
function toIntTerm(context: Context, encoded: EncodedExpression) {
  const kind = encoded.sort;

  if (encoded.sort === "int") {
    return encoded.term;
  }

  if (encoded.sort === "bool") {
    return context.If(encoded.term, context.Int.val(1), context.Int.val(0));
  }

  throw coreError("ProofSubsetError", `unsupported sort ${kind}`);
}

function toBoolTerm(context: Context, encoded: EncodedExpression) {
  if (encoded.sort === "bool") {
    return encoded.term;
  }

  return context.Not(requireInt(encoded).term.eq(0));
}

/**
 * 在给定变量界内证明两个表达式等价。
 *
 * 注意：这是**数学整数**语义下的证明；JS double 的舍入行为由独立 oracle
 * 做差分验证。调用方必须把 `integer-semantics` 与变量界写入证书假设。
 */
export async function proveExpressionEquivalence(
  context: Context,
  original: Expression,
  rewritten: Expression,
  options: { bound?: number } = {}
) {
  const bound = options.bound ?? 1_048_576;

  if (!Number.isSafeInteger(bound) || bound <= 0) {
    throw coreError(
      "ProofBoundError",
      `proof bound must be a positive integer and safe integer, got ${String(bound)}`
    );
  }

  const variables = new Map<string, Arith>();
  const left = encodeExpression(context, original, variables);
  const right = encodeExpression(context, rewritten, variables);

  if (left.sort !== right.sort) {
    return {
      status: "sort-mismatch" as const,
      sort: null,
      bound,
      variables: [...variables.keys()].sort(),
    };
  }

  const solver = new context.Solver();

  for (const term of variables.values()) {
    solver.add(term.ge(-bound), term.le(bound));
  }

  solver.add(context.Not(left.term.eq(right.term)));

  const result = await solver.check();

  return {
    status: result === "unsat" ? ("proved" as const) : ("disproved" as const),
    sort: left.sort,
    bound,
    variables: [...variables.keys()].sort(),
  };
}

/** 递归遍历表达式节点。 */
export const walkExpression: (
  node: Expression | null | undefined,
  visitor: (node: Expression) => void
) => void = (node, visitor) => {
  if (!node || typeof node !== "object") {
    return;
  }

  visitor(node);

  for (const child of expressionChildren(node)) {
    walkExpression(child, visitor);
  }
};

/** 构造带稳定 `code` 的错误。 */
export function coreError(code: string, message: string) {
  const error = Object.assign(new Error(message), { code });
  error.name = code;

  return error;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
