import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  GLOBAL_MEMBER_WILDCARD,
  staticMemberName,
} from "@cj/core/utils/globals-dynamic-code.js";
import { isUnshadowedGlobal } from "@cj/core/utils/globals.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";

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
import type { LiteralValue } from "./literal-node.js";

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

/** 常量环境中的自由标识符解析结果。 */
export interface ClosedBindingResolution {
  readonly value: LiteralValue;
}

/** 类 `closed-expression.js` 上下文：taint、成员写、预算与可选绑定解析器。 */
export interface ClosedExpressionContext {
  taint: GlobalTaint;
  memberWrites: ReadonlySet<string>;
  programScope: NodePath<t.Program>["scope"];
  counter: { nodes: number };
  sawOperation?: boolean;
  resolveBinding?: ((path: NodePath) => ClosedBindingResolution | null) | null;
  bindings?: Map<string, LiteralValue> | null;
}

/** 可以参与动态求值的最终结果类型；“unknown” 交给沙箱结果与 toLiteralNode 复核。 */
export function isReplaceableKind(kind: string | null) {
  return kind === "unknown" || (kind != null && PRIMITIVE_KINDS.has(kind));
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
 */
export function classifyClosedExpression(
  path: NodePath,
  context: ClosedExpressionContext
) {
  return classify(path, context, 0);
}

/**
 * 表达式是否处于可以安全替换成字面量的读取位置。
 *
 * 排除写入目标、调用 / new 的被调、tagged template 的 tag、shorthand 属性
 * 与模块说明符；directive prologue 由 `canReplaceWithStringLiteral` 在
 * 替换前再次检查。
 */
export function isClosedReplacementPosition(path: NodePath | null | undefined) {
  if (!path || !path.node || isInsideWriteTarget(path)) {
    return false;
  }

  const parent = path.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (
    (parent.isCallExpression() ||
      parent.isNewExpression() ||
      parent.isOptionalCallExpression()) &&
    parent.node.callee === path.node
  ) {
    return false;
  }

  if (parent.isTaggedTemplateExpression() && parent.node.tag === path.node) {
    return false;
  }

  if (
    parent.isObjectProperty() &&
    parent.node.shorthand &&
    parent.node.value === path.node
  ) {
    return false;
  }

  return !isModuleSpecifier(parent);
}

const classify: (
  path: NodePath,
  context: ClosedExpressionContext,
  depth: number
) => string | null = (path, context, depth) => {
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
    t.isOptionalCallExpression(node) ||
    t.isOptionalMemberExpression(node)
  ) {
    context.sawOperation = true;
  }

  if (path.isStringLiteral()) {
    return "string";
  }

  if (path.isNumericLiteral()) {
    return "number";
  }

  if (path.isBooleanLiteral()) {
    return "boolean";
  }

  if (path.isBigIntLiteral()) {
    return "bigint";
  }

  if (path.isNullLiteral()) {
    return "null";
  }

  if (path.isIdentifier()) {
    return classifyIdentifier(path, context);
  }

  if (path.isParenthesizedExpression()) {
    return classify(path.get("expression"), context, depth + 1);
  }

  if (path.isTemplateLiteral()) {
    return classifyTemplate(path, context, depth);
  }

  if (path.isUnaryExpression()) {
    return classifyUnary(path, context, depth);
  }

  if (path.isBinaryExpression()) {
    return classifyBinary(path, context, depth);
  }

  if (path.isLogicalExpression()) {
    return classifyLogical(path, context, depth);
  }

  if (path.isConditionalExpression()) {
    return classifyConditional(path, context, depth);
  }

  if (path.isSequenceExpression()) {
    return classifySequence(path, context, depth);
  }

  if (path.isMemberExpression()) {
    return classifyMember(path, context, depth);
  }

  if (path.isCallExpression()) {
    return classifyCall(path, context, depth);
  }

  if (path.isArrayExpression()) {
    return classifyArray(path, context, depth);
  }

  if (path.isObjectExpression()) {
    return classifyObject(path, context, depth);
  }

  return null;
};

function classifyTemplate(
  path: NodePath<t.TemplateLiteral>,
  context: ClosedExpressionContext,
  depth: number
) {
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

function classifyUnary(
  path: NodePath<t.UnaryExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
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

function classifyBinary(
  path: NodePath<t.BinaryExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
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

function classifyLogical(
  path: NodePath<t.LogicalExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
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

function classifyConditional(
  path: NodePath<t.ConditionalExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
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

function binaryResultKind(
  operator: string,
  leftKind: string,
  rightKind: string
) {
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

function classifySequence(
  path: NodePath<t.SequenceExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
  const expressions = path.get("expressions");

  if (expressions.length > MAX_EXPRESSION_ARGUMENTS) {
    return null;
  }

  let kind: string | null = null;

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
function classifyIdentifier(
  path: NodePath<t.Identifier>,
  context: ClosedExpressionContext
) {
  if (typeof context.resolveBinding !== "function") {
    return null;
  }

  const resolved = context.resolveBinding(path);

  if (!resolved || !toLiteralNode(resolved.value)) {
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

function classifyMember(
  path: NodePath<t.MemberExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
  const { node } = path;

  if (
    isOptionalNode(node) ||
    !isSafeMember(path, context.programScope, context.taint)
  ) {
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

function classifyCall(
  path: NodePath<t.CallExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
  const { node } = path;

  if (isOptionalNode(node)) {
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

  if (!callee.isMemberExpression() || isOptionalNode(callee.node)) {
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

  if (resultKind == null || !classifyArguments(path, context, depth)) {
    return null;
  }

  return resultKind;
}

function classifyGlobalCall(
  path: NodePath<t.CallExpression>,
  callee: NodePath<t.Identifier>,
  context: ClosedExpressionContext,
  depth: number
) {
  const { name } = callee.node;
  const kind = CLOSED_GLOBAL_CALLS.get(name);

  if (
    !kind ||
    !isClosedGlobal(callee, name, context) ||
    !classifyArguments(path, context, depth)
  ) {
    return null;
  }

  return kind;
}

function classifyStaticCall(
  path: NodePath<t.CallExpression>,
  objectPath: NodePath<t.Identifier>,
  method: string,
  context: ClosedExpressionContext,
  depth: number
) {
  const { name } = objectPath.node;
  const methods = CLOSED_STATIC_CALLS.get(name);

  if (!methods) {
    return null;
  }

  const spec = methods.get(method);

  if (
    !spec ||
    !isClosedGlobal(objectPath, name, context) ||
    isGlobalMemberWriteRisk(method, context.memberWrites)
  ) {
    return null;
  }

  if (!arityMatches(path, spec) || !classifyArguments(path, context, depth)) {
    return null;
  }

  return spec.kind;
}

function classifyList(
  entries: NodePath[],
  context: ClosedExpressionContext,
  depth: number
) {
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

function classifyArguments(
  path: NodePath<t.CallExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
  // SAFETY: call arguments are expression-or-spread nodes handled by classifyList.
  return classifyList(path.get("arguments") as NodePath[], context, depth);
}

function classifyArray(
  path: NodePath<t.ArrayExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
  // SAFETY: array elements are expression-or-spread-or-hole nodes handled by classifyList.
  return classifyList(path.get("elements") as NodePath[], context, depth)
    ? "array"
    : null;
}

function classifyObject(
  path: NodePath<t.ObjectExpression>,
  context: ClosedExpressionContext,
  depth: number
) {
  for (const propertyPath of path.get("properties")) {
    if (!propertyPath.isObjectProperty()) {
      return null;
    }

    const property = propertyPath.node;

    if (
      property.computed ||
      property.shorthand ||
      staticKey(property.key) === "__proto__"
    ) {
      return null;
    }

    if (!classify(propertyPath.get("value"), context, depth + 1)) {
      return null;
    }
  }

  return "object";
}

function methodResultKind(receiverKind: string | null, method: string) {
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

function arityMatches(
  path: NodePath<t.CallExpression>,
  spec: { readonly min: number; readonly max: number }
) {
  const count = path.node.arguments.length;

  if (count < spec.min || count > spec.max) {
    return false;
  }

  return !(
    spec.max !== Number.POSITIVE_INFINITY &&
    path.get("arguments").some((entry) => entry?.isSpreadElement())
  );
}

function isClosedGlobal(
  path: NodePath<t.Node>,
  name: string,
  context: ClosedExpressionContext
) {
  return (
    isUnshadowedGlobal(path, name, context.taint) &&
    !isGlobalMemberWriteRisk(name, context.memberWrites)
  );
}

/**
 * 静态白名单方法即使不在 `SAFE_GLOBAL_OBJECTS` 中（Object）也允许；
 * 方法名必须同时通过全局写检查，避免 `Object.keys = ...` 之类的改写。
 */
function isAllowedStaticCallCallee(
  callee: NodePath<t.MemberExpression>,
  context: ClosedExpressionContext
) {
  const objectPath = callee.get("object");
  const name = objectPath.isIdentifier() ? objectPath.node.name : null;
  const methods = name == null ? null : CLOSED_STATIC_CALLS.get(name);
  const method = staticMemberName(callee.node);

  return Boolean(
    methods &&
    method != null &&
    methods.has(method) &&
    objectPath.isIdentifier() &&
    name != null &&
    isClosedGlobal(objectPath, name, context) &&
    !isGlobalMemberWriteRisk(method, context.memberWrites)
  );
}

function isGlobalMemberWriteRisk(
  name: string,
  memberWrites: ReadonlySet<string> | null | undefined
) {
  return Boolean(
    memberWrites?.has(name) || memberWrites?.has(GLOBAL_MEMBER_WILDCARD)
  );
}

function evaluatedKind(node: t.Node | null | undefined) {
  const result = evaluateConstant(node, { assumeCleanPrototypes: true });

  if (!result.ok) {
    return null;
  }

  return kindOfValue(result.value);
}

function kindOfValue(value: LiteralValue) {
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

const BUILTIN_GLOBAL_ROOTS = new Set([
  "Array",
  "BigInt",
  "Boolean",
  "JSON",
  "Math",
  "Number",
  "Object",
  "String",
  "globalThis",
  "window",
  "self",
  "global",
  "frames",
  "top",
]);

/**
 * 检测可能通过计算键改写内建全局对象 / 全局对象的成员写入。
 *
 * `collectGlobalTaint` / `collectGlobalMemberWrites` 覆盖静态键与直接
 * 全局对象写入；这里补齐 `Object[k] = ...`、`window.String[k] = ...`
 * 及简单局部别名（`var O = Object; O[k] = ...`）。无法静态确定键时，
 * 任何沙箱求值都可能与宿主实际行为分叉，调用方应整体保守拒绝。
 */
export function hasUnsafeGlobalComputedWrite(programPath: NodePath<t.Program>) {
  let found = false;

  const checkTarget = (target: NodePath | null | undefined) => {
    if (found || !target?.node) {
      return;
    }

    if (target.isParenthesizedExpression()) {
      // SAFETY: ParenthesizedExpression.expression holds a single NodePath.
      checkTarget(target.get("expression") as NodePath);

      return;
    }

    if (target.isObjectPattern()) {
      for (const propertyPath of target.get("properties")) {
        if (propertyPath?.isObjectProperty()) {
          // SAFETY: ObjectProperty.value holds a single NodePath.
          checkTarget(propertyPath.get("value") as NodePath);
        } else if (propertyPath?.isRestElement()) {
          // SAFETY: RestElement.argument holds a single NodePath.
          checkTarget(propertyPath.get("argument") as NodePath);
        }
      }

      return;
    }

    if (target.isArrayPattern()) {
      for (const elementPath of target.get("elements")) {
        if (elementPath?.node) {
          checkTarget(elementPath);
        }
      }

      return;
    }

    if (target.isAssignmentPattern()) {
      // SAFETY: AssignmentPattern.left holds a single NodePath.
      checkTarget(target.get("left") as NodePath);

      return;
    }

    if (target.isRestElement()) {
      // SAFETY: RestElement.argument holds a single NodePath.
      checkTarget(target.get("argument") as NodePath);

      return;
    }

    if (!target.isMemberExpression() && !target.isOptionalMemberExpression()) {
      return;
    }

    if (!target.node.computed) {
      return;
    }

    const { property } = target.node;

    if (t.isStringLiteral(property) || t.isNumericLiteral(property)) {
      return;
    }

    if (isBuiltinGlobalPath(rootOfMember(target), new Set(), 0)) {
      found = true;
    }
  };

  programPath.traverse({
    AssignmentExpression(path) {
      checkTarget(path.get("left"));
    },
    UpdateExpression(path) {
      checkTarget(path.get("argument"));
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        checkTarget(path.get("argument"));
      }
    },
    ForInStatement(path) {
      checkTarget(path.get("left"));
    },
    ForOfStatement(path) {
      checkTarget(path.get("left"));
    },
  });

  return found;
}

function rootOfMember(path: NodePath) {
  let current: NodePath = path;

  while (
    current.isMemberExpression() ||
    current.isOptionalMemberExpression() ||
    current.isParenthesizedExpression()
  ) {
    if (current.isParenthesizedExpression()) {
      // SAFETY: ParenthesizedExpression.expression holds a single NodePath.
      const inner = current.get("expression") as NodePath;
      if (!inner?.node) {
        break;
      }
      current = inner;
    } else {
      // SAFETY: MemberExpression.object holds a single NodePath.
      const object = current.get("object") as NodePath;
      if (!object?.node) {
        break;
      }
      current = object;
    }
  }

  return current;
}

type IsBuiltinGlobalPath = (
  path: NodePath | null | undefined,
  seen: Set<Binding>,
  depth: number
) => boolean;

const isBuiltinGlobalPath: IsBuiltinGlobalPath = (path, seen, depth) => {
  if (!path?.node || depth > 4) {
    return false;
  }

  if (path.isParenthesizedExpression()) {
    // SAFETY: ParenthesizedExpression.expression holds a single NodePath.
    return isBuiltinGlobalPath(
      path.get("expression") as NodePath,
      seen,
      depth + 1
    );
  }

  if (path.isSequenceExpression()) {
    const expressions = path.get("expressions");
    return isBuiltinGlobalPath(expressions.at(-1) ?? null, seen, depth + 1);
  }

  if (path.isConditionalExpression()) {
    return (
      isBuiltinGlobalPath(path.get("consequent"), seen, depth + 1) ||
      isBuiltinGlobalPath(path.get("alternate"), seen, depth + 1)
    );
  }

  if (path.isLogicalExpression()) {
    return (
      isBuiltinGlobalPath(path.get("left"), seen, depth + 1) ||
      isBuiltinGlobalPath(path.get("right"), seen, depth + 1)
    );
  }

  if (path.isAssignmentExpression({ operator: "=" })) {
    return isBuiltinGlobalPath(path.get("right"), seen, depth + 1);
  }

  if (path.isThisExpression()) {
    return isTopLevelLexicalThis(path);
  }

  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    // SAFETY: MemberExpression.object holds a single NodePath.
    return isBuiltinGlobalPath(path.get("object") as NodePath, seen, depth + 1);
  }

  if (!path.isIdentifier()) {
    return false;
  }

  const binding = path.scope.getBinding(path.node.name);

  if (!binding) {
    return BUILTIN_GLOBAL_ROOTS.has(path.node.name);
  }

  if (seen.has(binding)) {
    return false;
  }

  return bindingMatchesBuiltinGlobal(binding, seen, depth);
};

/** `this` 在顶层箭头函数中仍是脚本全局对象（词法 this）。 */
function isTopLevelLexicalThis(path: NodePath) {
  let current: NodePath | null = path.parentPath;

  while (current) {
    if (current.isArrowFunctionExpression()) {
      current = current.parentPath;
      continue;
    }

    if (
      current.isFunction() ||
      current.isObjectMethod() ||
      current.isClassMethod() ||
      current.isClassPrivateMethod() ||
      current.isClassProperty() ||
      current.isClassPrivateProperty() ||
      current.isClassAccessorProperty() ||
      current.isStaticBlock()
    ) {
      return false;
    }

    current = current.parentPath;
  }

  return true;
}

function bindingMatchesBuiltinGlobal(
  binding: Binding,
  seen: Set<Binding>,
  depth: number
) {
  const nextSeen = new Set(seen);
  nextSeen.add(binding);
  const bindingPath = binding.path;

  if (
    bindingPath?.isVariableDeclarator() &&
    t.isIdentifier(bindingPath.node.id)
  ) {
    // SAFETY: VariableDeclarator.init holds a single NodePath (or null).
    const init = bindingPath.get("init") as NodePath | null;

    if (isBuiltinGlobalPath(init, new Set(nextSeen), depth + 1)) {
      return true;
    }

    if (
      init?.isObjectExpression() &&
      init
        .get("properties")
        .some(
          (property) =>
            property.isObjectProperty() &&
            isBuiltinGlobalPath(
              property.get("value"),
              new Set(nextSeen),
              depth + 1
            )
        )
    ) {
      return true;
    }

    if (
      init?.isArrayExpression() &&
      init
        .get("elements")
        .some(
          (element) =>
            element?.node &&
            !element.isSpreadElement() &&
            isBuiltinGlobalPath(element, new Set(nextSeen), depth + 1)
        )
    ) {
      return true;
    }
  }

  for (const violation of binding.constantViolations ?? []) {
    if (
      !violation?.node ||
      !violation.isAssignmentExpression() ||
      violation.node.operator !== "="
    ) {
      continue;
    }

    const left = violation.get("left");

    if (
      !left.isIdentifier() ||
      left.scope.getBinding(left.node.name) !== binding
    ) {
      continue;
    }

    // SAFETY: AssignmentExpression.right holds a single expression NodePath.
    const right = violation.get("right") as NodePath;

    if (isBuiltinGlobalPath(right, new Set(nextSeen), depth + 1)) {
      return true;
    }
  }

  return false;
}

function staticKey(key: t.Node) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  return null;
}

function isModuleSpecifier(parent: NodePath) {
  return Boolean(
    parent.isExportSpecifier() ||
    parent.isExportDefaultSpecifier() ||
    parent.isImportSpecifier() ||
    parent.isImportDefaultSpecifier() ||
    parent.isImportNamespaceSpecifier()
  );
}

/** Babel 8 用 Optional* 节点表示 `?.`；普通节点没有 optional 语义。 */
function isOptionalNode(node: t.Node) {
  return t.isOptionalCallExpression(node) || t.isOptionalMemberExpression(node)
    ? node.optional
    : false;
}

/**
 * 表达式是否位于写入目标的子树内（不只是目标节点本身）。
 *
 * 写目标的对象 / 计算属性 / 解构默认值都是读，但整体替换会让写入形态
 * 与源码证据脱节；为了保持 fail-closed 与既有 native-source 证据一致，
 * 整个写目标子树都不做动态替换。
 */
function isInsideWriteTarget(path: NodePath) {
  let current: NodePath = path;
  let parent: NodePath | null = path.parentPath;

  while (parent) {
    if (parent.isAssignmentExpression() && parent.node.left === current.node) {
      return true;
    }

    if (parent.isUpdateExpression() && parent.node.argument === current.node) {
      return true;
    }

    if (
      parent.isUnaryExpression({ operator: "delete" }) &&
      parent.node.argument === current.node
    ) {
      return true;
    }

    if (
      (parent.isForInStatement() || parent.isForOfStatement()) &&
      parent.node.left === current.node
    ) {
      return true;
    }

    if (parent.isVariableDeclarator() && parent.node.id === current.node) {
      return true;
    }

    current = parent;
    parent = parent.parentPath;
  }

  return false;
}
