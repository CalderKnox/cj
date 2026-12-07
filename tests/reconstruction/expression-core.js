import { parseExpression } from "@babel/parser";
import * as t from "@babel/types";

import { generate } from "../../src/utils/babel.js";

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

const FORBIDDEN_TYPES = new Set([
  "CallExpression",
  "OptionalCallExpression",
  "MemberExpression",
  "OptionalMemberExpression",
  "NewExpression",
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "AssignmentExpression",
  "UpdateExpression",
  "ThisExpression",
  "Super",
  "MetaProperty",
  "AwaitExpression",
  "YieldExpression",
  "ImportExpression",
  "TaggedTemplateExpression",
  "TemplateLiteral",
  "RegExpLiteral",
]);

/** 解析并校验一个 CJ-Core 表达式；不合法时抛出带 `code` 的错误。 */
export function parseCoreExpression(code) {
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
export function checkCoreExpression(node) {
  const stack = [node];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current || typeof current !== "object") {
      continue;
    }

    if (FORBIDDEN_TYPES.has(current.type)) {
      return {
        ok: false,
        reason: `forbidden node ${current.type}`,
        node: current,
      };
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

    if (current.type === "NumericLiteral" && !Number.isInteger(current.value)) {
      return {
        ok: false,
        reason: "non-integer numeric literal",
        node: current,
      };
    }

    for (const child of expressionChildren(current)) {
      stack.push(child);
    }
  }

  return { ok: true, reason: null, node: null };
}

function expressionChildren(node) {
  switch (node.type) {
    case "ParenthesizedExpression": {
      return [node.expression];
    }

    case "UnaryExpression": {
      return [node.argument];
    }

    case "BinaryExpression":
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
export function collectVariables(node) {
  const names = new Set();

  walkExpression(node, (current) => {
    if (current.type === "Identifier") {
      names.add(current.name);
    }
  });

  return [...names].sort();
}

/** 参考求值：返回原始值；`trace` 记录按求值顺序产生的节点。 */
export function evaluateExpression(node, env, options = {}) {
  const trace = options.trace ?? null;
  const value = evaluateNode(node, env, trace);

  return trace ? { value, trace } : value;
}

function evaluateNode(node, env, trace) {
  const record = (value) => {
    if (trace) {
      trace.push({ type: node.type, value });
    }

    return value;
  };

  switch (node.type) {
    case "NumericLiteral":
    case "StringLiteral":
    case "BooleanLiteral": {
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
      return record(evaluateNode(node.expression, env, trace));
    }

    case "UnaryExpression": {
      return record(
        evaluateUnary(node.operator, evaluateNode(node.argument, env, trace))
      );
    }

    case "BinaryExpression": {
      const left = evaluateNode(node.left, env, trace);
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
      let value;

      for (const expression of node.expressions) {
        value = evaluateNode(expression, env, trace);
      }

      return record(value);
    }

    default: {
      throw coreError("CoreSubsetError", `unsupported node ${node.type}`);
    }
  }
}

function evaluateLogical(node, env, trace) {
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

function evaluateUnary(operator, value) {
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

function evaluateBinary(operator, left, right) {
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

function compare(operator, left, right) {
  const bothStrings = typeof left === "string" && typeof right === "string";
  const a = bothStrings ? left : toNumber(left);
  const b = bothStrings ? right : toNumber(right);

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

export const toBoolean = Boolean;

export function toNumber(value) {
  if (value === null) {
    return 0;
  }

  if (value === undefined) {
    return Number.NaN;
  }

  return Number(value);
}

export const toStringValue = String;

export function toInt32(value) {
  const number = toNumber(value);

  if (!Number.isFinite(number) || number === 0) {
    return 0;
  }

  const truncated = Math.trunc(number);
  const modulo = ((truncated % 4_294_967_296) + 4_294_967_296) % 4_294_967_296;

  return modulo >= 2_147_483_648 ? modulo - 4_294_967_296 : modulo;
}

export function toUint32(value) {
  const number = toNumber(value);

  if (!Number.isFinite(number) || number === 0) {
    return 0;
  }

  const truncated = Math.trunc(number);

  return ((truncated % 4_294_967_296) + 4_294_967_296) % 4_294_967_296;
}

export function looseEqual(left, right) {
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
}

/** 规范化表达式：剥掉括号与原始文本，只保留可比的结构与规范值。 */
export function normalizeExpression(node) {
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
      return normalizeExpression(node.expression);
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
        left: normalizeExpression(node.left),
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
      const expressions = [];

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
}

function normalizeNumber(value) {
  if (Object.is(value, -0)) {
    return "-0";
  }

  return String(value);
}

/** Babel 8 的 NumericLiteral 只接受非负有限数；负数用一元负号表示。 */
export function numberNode(value) {
  if (Object.is(value, -0)) {
    return t.unaryExpression("-", t.numericLiteral(0));
  }

  if (value < 0) {
    return t.unaryExpression("-", t.numericLiteral(-value));
  }

  return t.numericLiteral(value);
}

/** 参考值 → 稳定文本，便于跨 oracle 比较。 */
export function describeCoreValue(value) {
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
export function toSource(node) {
  return generate(node, { compact: true, comments: false });
}

/**
 * 把表达式编码为 Z3 项。
 *
 * 只接受证明子集：整数算术 `+ - *`、比较、`&& || !`、三元、逗号；
 * 任何越界节点（字符串、`/ % **`、位运算、`??`、`typeof`）都会抛错，
 * 由调用方降级为“仅差分验证”。
 *
 * @param {object} context z3-solver Context
 * @param {object} node Babel 表达式
 * @param {Map<string, object>} [variables] 共享变量表
 */
export function encodeExpression(context, node, variables = new Map()) {
  switch (node.type) {
    case "NumericLiteral": {
      return { sort: "int", term: context.Int.val(node.value) };
    }

    case "BooleanLiteral": {
      return { sort: "bool", term: context.Bool.val(node.value) };
    }

    case "Identifier": {
      if (!variables.has(node.name)) {
        variables.set(node.name, context.Int.const(node.name));
      }

      return { sort: "int", term: variables.get(node.name) };
    }

    case "ParenthesizedExpression": {
      return encodeExpression(context, node.expression, variables);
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
      let encoded = null;

      for (const expression of node.expressions) {
        encoded = encodeExpression(context, expression, variables);
      }

      return encoded;
    }

    default: {
      throw coreError("ProofSubsetError", `unsupported node ${node.type}`);
    }
  }
}

function encodeUnary(context, node, variables) {
  if (node.operator === "!") {
    const argument = encodeExpression(context, node.argument, variables);

    return { sort: "bool", term: context.Not(toBoolTerm(context, argument)) };
  }

  if (node.operator === "-") {
    const argument = encodeExpression(context, node.argument, variables);

    return {
      sort: "int",
      term: context.Int.val(0).sub(toIntTerm(context, argument)),
    };
  }

  if (node.operator === "+") {
    return {
      sort: "int",
      term: toIntTerm(
        context,
        encodeExpression(context, node.argument, variables)
      ),
    };
  }

  throw coreError("ProofSubsetError", `unsupported unary ${node.operator}`);
}

function encodeBinary(context, node, variables) {
  const left = encodeExpression(context, node.left, variables);
  const right = encodeExpression(context, node.right, variables);

  if (node.operator === "+") {
    return {
      sort: "int",
      term: requireInt(left).term.add(requireInt(right).term),
    };
  }

  if (node.operator === "-") {
    return {
      sort: "int",
      term: requireInt(left).term.sub(requireInt(right).term),
    };
  }

  if (node.operator === "*") {
    return {
      sort: "int",
      term: requireInt(left).term.mul(requireInt(right).term),
    };
  }

  return encodeComparison(context, node.operator, left, right);
}

function encodeComparison(context, operator, left, right) {
  const a = requireInt(left).term;
  const b = requireInt(right).term;

  switch (operator) {
    case "===":
    case "==": {
      return { sort: "bool", term: a.eq(b) };
    }

    case "!==":
    case "!=": {
      return { sort: "bool", term: context.Not(a.eq(b)) };
    }

    case "<": {
      return { sort: "bool", term: a.lt(b) };
    }

    case ">": {
      return { sort: "bool", term: a.gt(b) };
    }

    case "<=": {
      return { sort: "bool", term: a.le(b) };
    }

    case ">=": {
      return { sort: "bool", term: a.ge(b) };
    }

    default: {
      throw coreError("ProofSubsetError", `unsupported binary ${operator}`);
    }
  }
}

function encodeLogical(context, node, variables) {
  const left = encodeExpression(context, node.left, variables);
  const right = encodeExpression(context, node.right, variables);

  if (node.operator === "&&") {
    if (left.sort === "bool" && right.sort === "bool") {
      return { sort: "bool", term: context.And(left.term, right.term) };
    }

    return {
      sort: "int",
      term: context.If(
        context.Not(requireInt(left).term.eq(0)),
        requireInt(right).term,
        requireInt(left).term
      ),
    };
  }

  if (node.operator === "||") {
    if (left.sort === "bool" && right.sort === "bool") {
      return { sort: "bool", term: context.Or(left.term, right.term) };
    }

    return {
      sort: "int",
      term: context.If(
        context.Not(requireInt(left).term.eq(0)),
        requireInt(left).term,
        requireInt(right).term
      ),
    };
  }

  throw coreError("ProofSubsetError", `unsupported logical ${node.operator}`);
}

function encodeConditional(context, node, variables) {
  const test = encodeExpression(context, node.test, variables);
  const consequent = encodeExpression(context, node.consequent, variables);
  const alternate = encodeExpression(context, node.alternate, variables);

  if (consequent.sort !== alternate.sort) {
    throw coreError(
      "ProofSubsetError",
      "conditional branches have mixed sorts"
    );
  }

  return {
    sort: consequent.sort,
    term: context.If(
      toBoolTerm(context, test),
      consequent.term,
      alternate.term
    ),
  };
}

function requireInt(encoded) {
  if (encoded.sort !== "int") {
    throw coreError("ProofSubsetError", "expected an integer expression");
  }

  return encoded;
}

/**
 * 把 int / bool 统一成整数项。JS 的 `+` / `-` 会对布尔值做 ToNumber
 * （true → 1，false → 0）；整数语义下用 `If(bool, 1, 0)` 建模。
 */
function toIntTerm(context, encoded) {
  if (encoded.sort === "int") {
    return encoded.term;
  }

  if (encoded.sort === "bool") {
    return context.If(encoded.term, context.Int.val(1), context.Int.val(0));
  }

  throw coreError("ProofSubsetError", `unsupported sort ${encoded.sort}`);
}

function toBoolTerm(context, encoded) {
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
  context,
  original,
  rewritten,
  options = {}
) {
  const bound = options.bound ?? 1_048_576;
  const variables = new Map();
  const left = encodeExpression(context, original, variables);
  const right = encodeExpression(context, rewritten, variables);

  if (left.sort !== right.sort) {
    return {
      status: "sort-mismatch",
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
    status: result === "unsat" ? "proved" : "disproved",
    sort: left.sort,
    bound,
    variables: [...variables.keys()].sort(),
  };
}

/** 递归遍历表达式节点。 */
export function walkExpression(node, visitor) {
  if (!node || typeof node !== "object") {
    return;
  }

  visitor(node);

  for (const child of expressionChildren(node)) {
    walkExpression(child, visitor);
  }
}

export function coreError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.name = code;

  return error;
}
