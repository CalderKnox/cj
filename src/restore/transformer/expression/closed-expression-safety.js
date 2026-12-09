import * as t from "@babel/types";

import {
  GLOBAL_MEMBER_WILDCARD,
  staticMemberName,
} from "../../../utils/globals-dynamic-code.js";
import { isUnshadowedGlobal } from "../../../utils/globals.js";
import {
  CLOSED_ARRAY_METHODS,
  CLOSED_GLOBAL_CALLS,
  CLOSED_PRIMITIVE_METHODS,
  CLOSED_STATIC_CALLS,
  CLOSED_STRING_METHODS,
  CLOSED_STRING_METHOD_RESULTS,
} from "./closed-expression-allowlist.js";
import { isSafeMember } from "./decoder-check-member.js";
import { evaluateConstant } from "./evaluator.js";
import { toLiteralNode } from "./literal-node.js";

const MAX_EXPRESSION_NODES = 2000;
const MAX_EXPRESSION_DEPTH = 64;
const MAX_EXPRESSION_ARGUMENTS = 16;

const PRIMITIVE_KINDS = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "null",
  "undefined",
]);

const FORBIDDEN_BINARY_OPERATORS = new Set(["in", "instanceof"]);

const COMPARISON_OPERATORS = new Set([
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
]);

/** 可作为 `ToNumber` 输入的原语种类（BigInt 与 Number 混合会抛错，交由沙箱拒绝）。 */
const NUMERIC_KINDS = new Set([
  "number",
  "boolean",
  "null",
  "undefined",
  "string",
]);

/** 可以参与动态求值的最终结果类型；“unknown” 交给沙箱结果与 toLiteralNode 复核。 */
export function isReplaceableKind(kind) {
  return kind === "unknown" || PRIMITIVE_KINDS.has(kind);
}

/**
 * 判断表达式是否是“封闭、纯、确定性”的沙箱求值候选。
 *
 * 返回结果类型（`string` / `number` / `boolean` / `bigint` / `null` /
 * `undefined` / `array` / `object` / `unknown`），无法证明安全时返回 null。
 *
 * 封闭性意味着**没有任何自由标识符**（只允许白名单内的未绑定全局），
 * 因此候选不依赖调用点的作用域、闭包或模块绑定；纯性意味着没有赋值 /
 * update / delete / 函数创建 / `this` / `arguments` / 可选链。
 *
 * @param {import("@babel/traverse").NodePath} path
 * @param {{
 *   taint: object,
 *   memberWrites: Set<string>,
 *   programScope: object,
 *   counter: { nodes: number },
 *   sawOperation?: boolean,
 * }} context
 * @returns {string | null}
 */
export function classifyClosedExpression(path, context) {
  return classify(path, context, 0);
}

/**
 * 表达式是否处于可以安全替换成字面量的读取位置。
 *
 * 排除写入目标、调用 / new 的被调、tagged template 的 tag、shorthand 属性
 * 与模块说明符；directive prologue 由 `canReplaceWithStringLiteral` 在
 * 替换前再次检查。
 *
 * @param {import("@babel/traverse").NodePath} path
 * @returns {boolean}
 */
export function isClosedReplacementPosition(path) {
  if (!path?.node || isInsideWriteTarget(path)) {
    return false;
  }

  const parent = path.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (
    (parent.isCallExpression?.() ||
      parent.isNewExpression?.() ||
      parent.isOptionalCallExpression?.()) &&
    parent.node.callee === path.node
  ) {
    return false;
  }

  if (parent.isTaggedTemplateExpression?.() && parent.node.tag === path.node) {
    return false;
  }

  if (
    parent.isObjectProperty?.() &&
    parent.node.shorthand &&
    parent.node.value === path.node
  ) {
    return false;
  }

  return !isModuleSpecifier(parent);
}

function classify(path, context, depth) {
  if (!path?.node || depth > MAX_EXPRESSION_DEPTH) {
    return null;
  }

  context.counter.nodes += 1;

  if (context.counter.nodes > MAX_EXPRESSION_NODES) {
    return null;
  }

  const { node } = path;

  if (
    t.isCallExpression(node) ||
    t.isMemberExpression(node) ||
    t.isOptionalCallExpression?.(node) ||
    t.isOptionalMemberExpression?.(node)
  ) {
    context.sawOperation = true;
  }

  if (t.isStringLiteral(node)) {
    return "string";
  }

  if (t.isNumericLiteral(node)) {
    return "number";
  }

  if (t.isBooleanLiteral(node)) {
    return "boolean";
  }

  if (t.isBigIntLiteral(node)) {
    return "bigint";
  }

  if (t.isNullLiteral(node)) {
    return "null";
  }

  if (t.isIdentifier(node)) {
    return classifyIdentifier(path, context);
  }

  if (t.isParenthesizedExpression(node)) {
    return classify(path.get("expression"), context, depth + 1);
  }

  if (t.isTemplateLiteral(node)) {
    return classifyTemplate(path, context, depth);
  }

  if (t.isUnaryExpression(node)) {
    return classifyUnary(path, context, depth);
  }

  if (t.isBinaryExpression(node)) {
    return classifyBinary(path, context, depth);
  }

  if (t.isLogicalExpression(node)) {
    return classifyLogical(path, context, depth);
  }

  if (t.isConditionalExpression(node)) {
    return classifyConditional(path, context, depth);
  }

  if (t.isSequenceExpression(node)) {
    return classifySequence(path, context, depth);
  }

  if (t.isMemberExpression(node)) {
    return classifyMember(path, context, depth);
  }

  if (t.isCallExpression(node)) {
    return classifyCall(path, context, depth);
  }

  if (t.isArrayExpression(node)) {
    return classifyArray(path, context, depth);
  }

  if (t.isObjectExpression(node)) {
    return classifyObject(path, context, depth);
  }

  return null;
}

function classifyTemplate(path, context, depth) {
  const { node } = path;

  if (node.expressions.length > MAX_EXPRESSION_ARGUMENTS) {
    return null;
  }

  for (const quasi of node.quasis) {
    if (quasi.value.cooked == null) {
      return null;
    }
  }

  if (
    !path
      .get("expressions")
      .every((entry) => classify(entry, context, depth + 1))
  ) {
    return null;
  }

  return "string";
}

function classifyUnary(path, context, depth) {
  const { node } = path;

  if (node.operator === "delete") {
    return null;
  }

  const argumentKind = classify(path.get("argument"), context, depth + 1);

  if (!argumentKind) {
    return null;
  }

  switch (node.operator) {
    case "typeof": {
      return "string";
    }

    case "void": {
      return "undefined";
    }

    case "!": {
      return "boolean";
    }

    case "+":
    case "-":
    case "~": {
      return argumentKind === "bigint" ? "bigint" : "number";
    }

    default: {
      return null;
    }
  }
}

function classifyBinary(path, context, depth) {
  const { node } = path;

  if (FORBIDDEN_BINARY_OPERATORS.has(node.operator)) {
    return null;
  }

  const leftKind = classify(path.get("left"), context, depth + 1);
  const rightKind = classify(path.get("right"), context, depth + 1);

  if (!leftKind || !rightKind) {
    return null;
  }

  // 种类推断只用于判断方法白名单是否适用；最终值仍由沙箱实际求值。
  // 推断过宽最多导致沙箱抛错并保持原样，不会产生错误折叠。
  return binaryResultKind(node.operator, leftKind, rightKind);
}

function classifyLogical(path, context, depth) {
  const leftKind = classify(path.get("left"), context, depth + 1);
  const rightKind = classify(path.get("right"), context, depth + 1);

  if (!leftKind || !rightKind) {
    return null;
  }

  if (path.node.operator === "??") {
    if (leftKind === "null" || leftKind === "undefined") {
      return rightKind;
    }

    // 非空原语左值一定被返回；unknown 左值只能取保守并集。
    if (leftKind !== "unknown") {
      return leftKind;
    }
  }

  return leftKind === rightKind ? leftKind : "unknown";
}

function classifyConditional(path, context, depth) {
  if (!classify(path.get("test"), context, depth + 1)) {
    return null;
  }

  const consequentKind = classify(path.get("consequent"), context, depth + 1);
  const alternateKind = classify(path.get("alternate"), context, depth + 1);

  if (!consequentKind || !alternateKind) {
    return null;
  }

  return consequentKind === alternateKind ? consequentKind : "unknown";
}

function binaryResultKind(operator, leftKind, rightKind) {
  if (COMPARISON_OPERATORS.has(operator)) {
    return "boolean";
  }

  if (operator === "+") {
    if (leftKind === "string" || rightKind === "string") {
      return "string";
    }

    if (leftKind === "bigint" && rightKind === "bigint") {
      return "bigint";
    }

    return NUMERIC_KINDS.has(leftKind) && NUMERIC_KINDS.has(rightKind)
      ? "number"
      : "unknown";
  }

  if (leftKind === "bigint" && rightKind === "bigint") {
    return "bigint";
  }

  return NUMERIC_KINDS.has(leftKind) && NUMERIC_KINDS.has(rightKind)
    ? "number"
    : "unknown";
}

function classifySequence(path, context, depth) {
  const expressions = path.get("expressions");

  if (expressions.length > MAX_EXPRESSION_ARGUMENTS) {
    return null;
  }

  let kind = null;

  for (const expression of expressions) {
    kind = classify(expression, context, depth + 1);

    if (kind == null) {
      return null;
    }
  }

  return kind;
}

/**
 * 常量环境中的自由标识符。
 *
 * 默认没有 `resolveBinding` 时返回 null，保持“封闭表达式 = 无自由标识符”
 * 的契约；调用方（动态常量求值）提供 resolver 后，只有被证明为可字面量
 * 化原始常量的读取点才参与求值。非原始值、NaN / Infinity / -0 无法写成
 * 字面量，直接拒绝整个候选。表达式不允许创建嵌套作用域（函数 / 类），
 * 因此同一名字在整个候选内只有一个绑定。
 */
function classifyIdentifier(path, context) {
  if (typeof context.resolveBinding !== "function") {
    return null;
  }

  const resolved = context.resolveBinding(path);

  if (!resolved) {
    return null;
  }

  if (!toLiteralNode(resolved.value)) {
    return null;
  }

  // 分类器禁止嵌套作用域（函数 / 类 / with），因此同一名字在候选内只有
  // 一个绑定；若 resolver 仍给出不同值，说明前提失效，整候选拒绝。
  if (
    context.bindings?.has(path.node.name) &&
    !Object.is(context.bindings.get(path.node.name), resolved.value)
  ) {
    return null;
  }

  context.bindings?.set(path.node.name, resolved.value);

  return kindOfValue(resolved.value);
}

function classifyMember(path, context, depth) {
  const { node } = path;

  if (node.optional) {
    return null;
  }

  if (!isSafeMember(path, context.programScope, context.taint)) {
    return null;
  }

  const objectKind = classify(path.get("object"), context, depth + 1);

  if (!objectKind) {
    return null;
  }

  if (node.computed) {
    const keyKind = classify(path.get("property"), context, depth + 1);

    if (!isReplaceableKind(keyKind)) {
      return null;
    }
  }

  // `length` 是字符串 / 数组的稳定原语读取；只用于放行后续方法链，
  // 实际值仍由沙箱计算。
  if (
    staticMemberName(node) === "length" &&
    (objectKind === "string" || objectKind === "array")
  ) {
    return "number";
  }

  return evaluatedKind(node) ?? "unknown";
}

function classifyCall(path, context, depth) {
  const { node } = path;

  if (node.optional) {
    return null;
  }

  const args = path.get("arguments");

  if (args.length > MAX_EXPRESSION_ARGUMENTS) {
    return null;
  }

  const callee = path.get("callee");

  if (callee.isIdentifier()) {
    return classifyGlobalCall(path, callee, context, depth);
  }

  if (!callee.isMemberExpression() || callee.node.optional) {
    return null;
  }

  if (!isSafeMember(callee, context.programScope, context.taint)) {
    // `isSafeMember` 的 SAFE_GLOBAL_OBJECTS 不包含 Object；静态白名单
    // （Object.keys / values / entries / is / hasOwn）在这里单独放行。
    if (!isAllowedStaticCallCallee(callee, context)) {
      return null;
    }
  }

  const method = staticMemberName(callee.node);

  if (method == null) {
    return null;
  }

  const objectPath = callee.get("object");

  if (
    objectPath.isIdentifier() &&
    CLOSED_STATIC_CALLS.has(objectPath.node.name)
  ) {
    return classifyStaticCall(path, objectPath, method, context, depth);
  }

  const receiverKind = classify(objectPath, context, depth + 1);
  const resultKind = methodResultKind(receiverKind, method);

  if (resultKind == null) {
    return null;
  }

  if (!classifyArguments(path, context, depth)) {
    return null;
  }

  return resultKind;
}

function classifyGlobalCall(path, callee, context, depth) {
  const { name } = callee.node;
  const kind = CLOSED_GLOBAL_CALLS.get(name);

  if (!kind) {
    return null;
  }

  if (!isClosedGlobal(callee, name, context)) {
    return null;
  }

  if (!classifyArguments(path, context, depth)) {
    return null;
  }

  return kind;
}

function classifyStaticCall(path, objectPath, method, context, depth) {
  const { name } = objectPath.node;
  const methods = CLOSED_STATIC_CALLS.get(name);
  const spec = methods.get(method);

  if (!spec) {
    return null;
  }

  if (!isClosedGlobal(objectPath, name, context)) {
    return null;
  }

  if (isGlobalMemberWriteRisk(method, context.memberWrites)) {
    return null;
  }

  if (!arityMatches(path, spec)) {
    return null;
  }

  if (!classifyArguments(path, context, depth)) {
    return null;
  }

  return spec.kind;
}

function classifyList(entries, context, depth) {
  for (const entryPath of entries) {
    if (!entryPath?.node) {
      return false;
    }

    if (entryPath.isSpreadElement()) {
      const kind = classify(entryPath.get("argument"), context, depth + 1);

      if (kind !== "array" && kind !== "string") {
        return false;
      }

      continue;
    }

    if (!classify(entryPath, context, depth + 1)) {
      return false;
    }
  }

  return true;
}

function classifyArguments(path, context, depth) {
  return classifyList(path.get("arguments"), context, depth);
}

function classifyArray(path, context, depth) {
  return classifyList(path.get("elements"), context, depth) ? "array" : null;
}

function classifyObject(path, context, depth) {
  for (const propertyPath of path.get("properties")) {
    if (!propertyPath.isObjectProperty()) {
      return null;
    }

    const property = propertyPath.node;

    if (property.computed || property.shorthand) {
      return null;
    }

    if (staticKey(property.key) === "__proto__") {
      return null;
    }

    if (!classify(propertyPath.get("value"), context, depth + 1)) {
      return null;
    }
  }

  return "object";
}

function methodResultKind(receiverKind, method) {
  if (receiverKind === "string") {
    if (!CLOSED_STRING_METHODS.has(method)) {
      return null;
    }

    return CLOSED_STRING_METHOD_RESULTS.get(method) ?? "string";
  }

  if (receiverKind === "array") {
    return CLOSED_ARRAY_METHODS.get(method) ?? null;
  }

  if (
    receiverKind === "number" ||
    receiverKind === "boolean" ||
    receiverKind === "bigint"
  ) {
    return CLOSED_PRIMITIVE_METHODS.get(method) ?? null;
  }

  return null;
}

function arityMatches(path, spec) {
  const count = path.node.arguments.length;

  if (count < spec.min || count > spec.max) {
    return false;
  }

  return !(
    spec.max !== Number.POSITIVE_INFINITY &&
    path.get("arguments").some((entry) => entry?.isSpreadElement())
  );
}

function isClosedGlobal(path, name, context) {
  return (
    isUnshadowedGlobal(path, name, context.taint) &&
    !isGlobalMemberWriteRisk(name, context.memberWrites)
  );
}

/**
 * 静态白名单方法即使不在 `SAFE_GLOBAL_OBJECTS` 中（Object）也允许；
 * 方法名必须同时通过全局写检查，避免 `Object.keys = ...` 之类的改写。
 */
function isAllowedStaticCallCallee(callee, context) {
  const objectPath = callee.get("object");
  const name = objectPath.isIdentifier() ? objectPath.node.name : null;
  const methods = name == null ? null : CLOSED_STATIC_CALLS.get(name);
  const method = staticMemberName(callee.node);

  return Boolean(
    methods &&
    method != null &&
    methods.has(method) &&
    isClosedGlobal(objectPath, name, context) &&
    !isGlobalMemberWriteRisk(method, context.memberWrites)
  );
}

function isGlobalMemberWriteRisk(name, memberWrites) {
  return Boolean(
    memberWrites?.has(name) || memberWrites?.has(GLOBAL_MEMBER_WILDCARD)
  );
}

function evaluatedKind(node) {
  const result = evaluateConstant(node, { assumeCleanPrototypes: true });

  if (!result.ok) {
    return null;
  }

  return kindOfValue(result.value);
}

function kindOfValue(value) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  switch (typeof value) {
    case "string": {
      return "string";
    }

    case "number": {
      return "number";
    }

    case "boolean": {
      return "boolean";
    }

    case "bigint": {
      return "bigint";
    }

    default: {
      return "unknown";
    }
  }
}

function staticKey(key) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  return null;
}

function isModuleSpecifier(parent) {
  return Boolean(
    parent.isExportSpecifier?.() ||
    parent.isExportDefaultSpecifier?.() ||
    parent.isImportSpecifier?.() ||
    parent.isImportDefaultSpecifier?.() ||
    parent.isImportNamespaceSpecifier?.()
  );
}

/**
 * 表达式是否位于写入目标的子树内（不只是目标节点本身）。
 *
 * 写目标的对象 / 计算属性 / 解构默认值都是读，但整体替换会让写入形态
 * 与源码证据脱节；为了保持 fail-closed 与既有 native-source 证据一致，
 * 整个写目标子树都不做动态替换。
 */
function isInsideWriteTarget(path) {
  let current = path;
  let parent = path.parentPath;

  while (parent) {
    if (
      parent.isAssignmentExpression?.() &&
      parent.node.left === current.node
    ) {
      return true;
    }

    if (
      parent.isUpdateExpression?.() &&
      parent.node.argument === current.node
    ) {
      return true;
    }

    if (
      parent.isUnaryExpression?.({ operator: "delete" }) &&
      parent.node.argument === current.node
    ) {
      return true;
    }

    if (
      (parent.isForInStatement?.() || parent.isForOfStatement?.()) &&
      parent.node.left === current.node
    ) {
      return true;
    }

    if (parent.isVariableDeclarator?.() && parent.node.id === current.node) {
      return true;
    }

    current = parent;
    parent = parent.parentPath;
  }

  return false;
}
