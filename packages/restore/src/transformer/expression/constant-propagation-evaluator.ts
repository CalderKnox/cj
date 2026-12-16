import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  isGlobalObjectAliasRisk,
  isPrototypeTainted,
} from "@cj/core/utils/globals.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";
import { isImmutableExpressionNameBinding } from "@cj/core/utils/scope.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import {
  canTrackBindingValue,
  canTrustBindingValue,
  isConditionalDefaultPath,
  isDecimalLiteralNode,
  isValueWritableBinding,
  processDeclaratorPattern,
  propertyKey,
  resolveStringProperty,
  processPatternExpressions,
  thisMayThrowBeforeSuper,
} from "./constant-propagation-guards.js";
import { applyBinaryOperator, applyUnaryOperator } from "./evaluator.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";
import { callPureStringMethod, isPureStringMethod } from "./string-methods.js";

/** 表达式求值结果：结果是否静态已知、已知时的原始值、是否无副作用。 */
export interface EvaluationInfo {
  known: boolean;
  value: LiteralValue;
  pure: boolean;
}

/** 局部常量传播的直线环境（由 constant-propagation 复用）。 */
export interface EvaluationContext {
  env: Map<Binding, LiteralValue>;
  taint: GlobalTaint;
  captured: ReadonlySet<Binding>;
  memberWrites: ReadonlySet<string>;
  target: Binding | null;
  tdz: ReadonlySet<Binding> | null;
  externalEffects: boolean;
  hasWrite: boolean;
  unsafeWrite: boolean;
  fold?: boolean;
}

const UNKNOWN: EvaluationInfo = Object.freeze({
  known: false,
  value: undefined,
  pure: false,
});

const UNKNOWN_PURE: EvaluationInfo = Object.freeze({
  known: false,
  value: undefined,
  pure: true,
});

const COERCING_UNARY = new Set(["+", "-", "~"]);

const COERCING_BINARY = new Set([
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
]);

const UNSUPPORTED_BINARY = new Set(["in", "instanceof"]);
const LOGICAL_ASSIGNMENT = new Set(["&&=", "||=", "??="]);

/**
 * 在局部环境上求值表达式，并就地折叠安全可知的子表达式。
 *
 * 返回值约定：
 * - `known`：表达式的结果是否完全静态可知；
 * - `value`：已知时的原始值（string / number / boolean / bigint / null / undefined）；
 * - `pure`：求值是否没有任何可观测副作用（赋值也算副作用）。
 *
 * 只有 `known && pure` 的节点才会被替换成字面量。含有赋值、未知调用或
 * 可能触发 getter 的节点即使结果已知也不会被替换，因为替换会丢掉副作用；
 * 它们仍会更新 `ctx.env`，供后续语句使用。
 */
export const processExpression: (
  path: NodePath | null | undefined,
  ctx: EvaluationContext
) => EvaluationInfo = (path, ctx) => {
  if (!path || !path.node) {
    return UNKNOWN;
  }
  // 解构默认值只在值缺失时求值；必须按条件路径处理环境写入。
  if (isConditionalDefaultPath(path)) {
    return processConditionalValue(path, ctx);
  }
  const info = processExpressionCore(path, ctx);
  // 声明解构的初始化器先求值，随后才执行模式里的计算键 / 默认值。
  processDeclaratorPattern(
    path,
    ctx,
    processConditionalValue,
    invalidatePatternBindings
  );
  return info;
};

function processExpressionCore(path: NodePath, ctx: EvaluationContext) {
  const info = evaluateNode(path, ctx);
  if (info.known && info.pure && ctx.fold !== false) {
    replaceWithLiteral(path, info.value);
  }
  return info;
}

/** 只处理副作用、不替换节点（例如写目标的成员键）。 */
export function processWithoutFold(path: NodePath, ctx: EvaluationContext) {
  const previous = ctx.fold;
  ctx.fold = false;

  try {
    return processExpression(path, ctx);
  } finally {
    ctx.fold = previous;
  }
}

function evaluateNode(path: NodePath, ctx: EvaluationContext) {
  if (
    path.isStringLiteral() ||
    path.isNumericLiteral() ||
    path.isBooleanLiteral() ||
    path.isBigIntLiteral()
  ) {
    return { known: true, value: path.node.value, pure: true };
  }

  if (path.isNullLiteral()) {
    return { known: true, value: null, pure: true };
  }

  if (path.isRegExpLiteral() || isDecimalLiteralNode(path.node)) {
    // 值是对象 / 未被本 pass 建模，但字面量创建本身无副作用
    return UNKNOWN_PURE;
  }

  if (path.isIdentifier()) {
    return evaluateIdentifier(path, ctx);
  }

  // Babel 8 不产生 ESTree 的 ChainExpression：可选链一律表示为
  // OptionalMemberExpression / OptionalCallExpression，在下方分支处理。
  if (path.isParenthesizedExpression()) {
    return processExpression(path.get("expression"), ctx);
  }

  if (path.isUnaryExpression()) {
    return evaluateUnary(path, ctx);
  }

  if (path.isBinaryExpression()) {
    return evaluateBinary(path, ctx);
  }

  if (path.isLogicalExpression()) {
    return evaluateLogical(path, ctx);
  }

  if (path.isConditionalExpression()) {
    return evaluateConditional(path, ctx);
  }

  if (path.isSequenceExpression()) {
    return evaluateSequence(path, ctx);
  }

  if (path.isTemplateLiteral()) {
    return evaluateTemplate(path, ctx);
  }

  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    return evaluateMember(path, ctx);
  }

  if (path.isCallExpression() || path.isOptionalCallExpression()) {
    return evaluateCall(path, ctx);
  }

  if (path.isNewExpression()) {
    return evaluateNew(path, ctx);
  }

  if (path.isAssignmentExpression()) {
    return evaluateAssignment(path, ctx);
  }

  if (path.isUpdateExpression()) {
    return evaluateUpdate(path, ctx);
  }

  if (path.isArrayExpression()) {
    return evaluateArray(path, ctx);
  }

  if (path.isObjectExpression()) {
    return evaluateObject(path, ctx);
  }

  if (path.isThisExpression()) {
    // 派生类构造函数在 super() 之前访问 this 会抛 ReferenceError，
    // 不能被当作可删除的纯读取（例如 `(this, 1)`）。
    if (thisMayThrowBeforeSuper(path)) {
      markEffect(ctx);

      return UNKNOWN;
    }

    return UNKNOWN_PURE;
  }

  if (
    path.isFunctionExpression() ||
    path.isArrowFunctionExpression() ||
    path.isSuper() ||
    path.isMetaProperty()
  ) {
    return UNKNOWN_PURE;
  }

  if (path.isAwaitExpression() || path.isYieldExpression()) {
    const argument = path.get("argument");

    if (argument.node) {
      processExpression(argument, ctx);
    }

    // 挂起期间其他任务可能改写全局 / 可达绑定，恢复后不再沿用旧值
    markEffect(ctx);
    ctx.env.clear();

    return UNKNOWN;
  }

  if (path.isTaggedTemplateExpression()) {
    processExpression(path.get("tag"), ctx);

    for (const expressionPath of path.get("quasi").get("expressions")) {
      processExpression(expressionPath, ctx);
    }

    markEffect(ctx);

    return UNKNOWN;
  }

  if (path.isImportExpression()) {
    // SAFETY: ImportExpression's source slot is an expression; get() loses the narrow node type.
    processExpression(path.get("source") as NodePath, ctx);

    if (path.node.options) {
      // SAFETY: ImportExpression's options slot is an expression when present.
      processExpression(path.get("options") as NodePath, ctx);
    }

    markEffect(ctx);

    return UNKNOWN;
  }

  if (path.isClassExpression()) {
    // 类定义会求值 superClass / 计算键 / static block，可能改写任意局部绑定
    markEffect(ctx);
    ctx.env.clear();

    return UNKNOWN;
  }

  // 未建模的语法可能包含赋值 / 调用；清空环境，避免继续使用陈旧值。
  markEffect(ctx);
  ctx.env.clear();

  return UNKNOWN;
}

function evaluateIdentifier(
  path: NodePath<t.Identifier>,
  ctx: EvaluationContext
) {
  if (!path.isReferencedIdentifier()) {
    return UNKNOWN_PURE;
  }

  // 脚本顶层 `var` / 函数声明同时是全局对象属性；`window.s = ...`、
  // `Object.assign(globalThis, { s: ... })` 等成员写会改写它，环境里的
  // 初值不再可信。读取本身没有副作用，但值未知。
  if (isGlobalObjectAliasRisk(path, ctx.memberWrites)) {
    return UNKNOWN_PURE;
  }

  const binding = path.scope.getBinding(path.node.name);

  if (
    binding &&
    canTrustBindingValue(binding, path, ctx) &&
    !ctx.tdz?.has(binding) &&
    ctx.env.has(binding)
  ) {
    return { known: true, value: ctx.env.get(binding), pure: true };
  }

  // var / 参数 / 函数声明在进入作用域时就已初始化，读取本身不会抛异常。
  if (binding && !ctx.tdz?.has(binding) && isInitializedBinding(binding)) {
    return UNKNOWN_PURE;
  }

  // 未声明的全局或可能处于 TDZ 的 let / const / class / import：读取可能抛
  // ReferenceError。必须当作不可删除的副作用，否则 `(a, 2)` 会被折成 `2`。
  markEffect(ctx);

  return UNKNOWN;
}

function isInitializedBinding(binding: Binding) {
  return (
    binding.kind === "var" ||
    binding.kind === "param" ||
    binding.kind === "hoisted"
  );
}

function evaluateUnary(
  path: NodePath<t.UnaryExpression>,
  ctx: EvaluationContext
) {
  const { operator } = path.node;

  if (operator === "delete") {
    // `delete a`（标识符）与 `delete <字面量>` 语义不同：前者在有绑定作用域中
    // 返回 false（sloppy）或抛语法错误（strict），后者返回 true。因此不能把
    // 删除目标替换成字面量；只处理其内部可能发生的求值副作用。
    processWithoutFold(path.get("argument"), ctx);
    markEffect(ctx);

    return UNKNOWN;
  }

  const argument = processExpression(path.get("argument"), ctx);

  if (!argument.known) {
    // ToNumber / ToPrimitive 可能调用用户 valueOf / toString
    if (COERCING_UNARY.has(operator)) {
      markEffect(ctx);

      return { known: false, value: undefined, pure: false };
    }

    return { known: false, value: undefined, pure: argument.pure };
  }

  try {
    return {
      known: true,
      value: applyUnaryOperator(operator, argument.value),
      pure: argument.pure,
    };
  } catch {
    // 已知字面量上的转换也可能抛错（如 `+1n`）。抛异常是可观测效果，
    // 必须阻止父级逗号表达式把它折叠掉。
    markEffect(ctx);

    return { known: false, value: undefined, pure: false };
  }
}

function evaluateBinary(
  path: NodePath<t.BinaryExpression>,
  ctx: EvaluationContext
) {
  const { operator } = path.node;
  const left = processExpression(path.get("left"), ctx);
  const right = processExpression(path.get("right"), ctx);
  const pure = left.pure && right.pure;

  if (UNSUPPORTED_BINARY.has(operator)) {
    markEffect(ctx);

    return { known: false, value: undefined, pure: false };
  }

  if (!left.known || !right.known) {
    if (COERCING_BINARY.has(operator)) {
      markEffect(ctx);

      return { known: false, value: undefined, pure: false };
    }

    return { known: false, value: undefined, pure };
  }

  try {
    return {
      known: true,
      value: applyBinaryOperator(operator, left.value, right.value),
      pure,
    };
  } catch {
    // BigInt/Number 混用、除以零等会抛错；抛异常不能被逗号表达式折叠掉。
    markEffect(ctx);

    return { known: false, value: undefined, pure: false };
  }
}

function evaluateLogical(
  path: NodePath<t.LogicalExpression>,
  ctx: EvaluationContext
) {
  const { operator } = path.node;
  const left = processExpression(path.get("left"), ctx);

  if (left.known) {
    const takeRight =
      operator === "&&"
        ? left.value
        : operator === "||"
          ? !left.value
          : left.value === null || left.value === undefined;

    if (!takeRight) {
      return { known: true, value: left.value, pure: left.pure };
    }

    const right = processExpression(path.get("right"), ctx);

    return {
      known: right.known,
      value: right.value,
      pure: left.pure && right.pure,
    };
  }

  const before = new Map(ctx.env);
  const rightCtx = cloneContext(ctx);
  const right = processExpression(path.get("right"), rightCtx);
  ctx.env = intersectEnvs(before, rightCtx.env);
  ctx.externalEffects = ctx.externalEffects || rightCtx.externalEffects;
  ctx.hasWrite = ctx.hasWrite || rightCtx.hasWrite;
  ctx.unsafeWrite = ctx.unsafeWrite || rightCtx.unsafeWrite;

  return { known: false, value: undefined, pure: left.pure && right.pure };
}

function evaluateConditional(
  path: NodePath<t.ConditionalExpression>,
  ctx: EvaluationContext
) {
  const test = processExpression(path.get("test"), ctx);

  if (test.known) {
    const branch = test.value ? path.get("consequent") : path.get("alternate");
    const info = processExpression(branch, ctx);

    return {
      known: info.known,
      value: info.value,
      pure: test.pure && info.pure,
    };
  }

  const consequentCtx = cloneContext(ctx);
  const alternateCtx = cloneContext(ctx);
  const consequent = processExpression(path.get("consequent"), consequentCtx);
  const alternate = processExpression(path.get("alternate"), alternateCtx);
  ctx.env = intersectEnvs(consequentCtx.env, alternateCtx.env);
  ctx.externalEffects =
    ctx.externalEffects ||
    consequentCtx.externalEffects ||
    alternateCtx.externalEffects;
  ctx.hasWrite =
    ctx.hasWrite || consequentCtx.hasWrite || alternateCtx.hasWrite;
  ctx.unsafeWrite =
    ctx.unsafeWrite || consequentCtx.unsafeWrite || alternateCtx.unsafeWrite;

  return {
    known: false,
    value: undefined,
    pure: test.pure && consequent.pure && alternate.pure,
  };
}

function evaluateSequence(
  path: NodePath<t.SequenceExpression>,
  ctx: EvaluationContext
) {
  let last = UNKNOWN_PURE;
  let pure = true;

  for (const expressionPath of path.get("expressions")) {
    last = processExpression(expressionPath, ctx);
    pure = pure && last.pure;
  }

  return { known: last.known, value: last.value, pure };
}

function evaluateTemplate(
  path: NodePath<t.TemplateLiteral>,
  ctx: EvaluationContext
) {
  const expressions = path.get("expressions");
  let text = "";
  let pure = true;
  let known = true;

  for (const [index, quasi] of path.node.quasis.entries()) {
    const { cooked } = quasi.value;

    if (cooked == null) {
      known = false;
    } else if (known) {
      text += cooked;
    }

    const expressionPath = expressions[index];

    if (!expressionPath) {
      continue;
    }

    const info = processExpression(expressionPath, ctx);
    pure = pure && info.pure;

    if (!info.known) {
      known = false;
    } else if (known) {
      text += String(info.value);
    }
  }

  if (!known) {
    // 模板字符串会对未知值做 ToString，可能触发用户代码
    markEffect(ctx);

    return { known: false, value: undefined, pure: false };
  }

  return { known: true, value: text, pure };
}

function evaluateMember(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  ctx: EvaluationContext
) {
  const { node } = path;
  const object = processExpression(path.get("object"), ctx);
  const optionalLink = optionalMember(node) || hasOptionalLink(path);

  if (object.known && isNullish(object.value)) {
    // 同一可选链会整体短路；括号截断的链会在这里抛错
    if (optionalLink) {
      return { known: true, value: undefined, pure: object.pure };
    }

    // 非可选成员读取会抛错；计算键在抛错前仍会求值。
    if (node.computed) {
      processExpression(path.get("property"), ctx);
    }

    // 必须记录效果，否则 `(null.x, 2)` 会把抛错删掉。
    markEffect(ctx);

    return UNKNOWN;
  }

  let property: EvaluationInfo;

  if (node.computed) {
    property =
      optionalLink && !object.known
        ? processConditionalValue(path.get("property"), ctx)
        : processExpression(path.get("property"), ctx);
  } else {
    property = t.isIdentifier(node.property)
      ? { known: true, value: node.property.name, pure: true }
      : UNKNOWN_PURE;
  }

  const pure = object.pure && property.pure;
  const key = property.known ? propertyKey(property.value) : null;

  if (object.known && typeof object.value === "string" && key != null) {
    const resolved = resolveStringProperty(object.value, key);

    if (resolved !== null) {
      return { known: true, value: resolved, pure };
    }

    const tainted = isTaintedProperty(ctx.taint, key);

    if (tainted) {
      markEffect(ctx);
    }

    return { known: false, value: undefined, pure: pure && !tainted };
  }

  if (object.known && key != null) {
    const tainted = isTaintedProperty(ctx.taint, key);

    if (tainted) {
      markEffect(ctx);
    }

    return { known: false, value: undefined, pure: pure && !tainted };
  }

  // 未知接收者的成员读取可能触发 getter / Proxy
  markEffect(ctx);

  return { known: false, value: undefined, pure: false };
}

function evaluateCall(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  ctx: EvaluationContext
) {
  const { node } = path;
  const callee = path.get("callee");
  const argumentPaths = path.get("arguments");

  if (callee.isMemberExpression() || callee.isOptionalMemberExpression()) {
    return evaluateMethodCall(path, callee, argumentPaths, ctx);
  }

  if (!callee.isIdentifier() && !callee.isSuper() && !callee.isMetaProperty()) {
    processExpression(callee, ctx);
  }

  const calleeInfo = callee.isIdentifier()
    ? evaluateIdentifier(callee, ctx)
    : UNKNOWN;

  if (optionalCall(node) && calleeInfo.known && isNullish(calleeInfo.value)) {
    return { known: true, value: undefined, pure: calleeInfo.pure };
  }

  if (optionalCall(node) && !calleeInfo.known) {
    processConditionalArguments(argumentPaths, ctx);
  } else {
    processArguments(argumentPaths, ctx);
  }

  markEffect(ctx);

  return UNKNOWN;
}

function evaluateMethodCall(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  callee: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  argumentPaths: NodePath[],
  ctx: EvaluationContext
) {
  const { node } = path;
  const object = processExpression(callee.get("object"), ctx);
  const optionalLink = optionalMember(callee.node) || hasOptionalLink(callee);

  if (object.known && isNullish(object.value)) {
    // `o?.m(...)` 短路，或 `o.m(...)` 在成员读取处先抛错：实参都不会求值
    if (optionalLink) {
      return { known: true, value: undefined, pure: object.pure };
    }

    // 非可选调用会在读取成员时抛错（计算键先求值，实参不会求值）。
    if (callee.node.computed) {
      processExpression(callee.get("property"), ctx);
    }

    markEffect(ctx);

    return UNKNOWN;
  }

  let property: EvaluationInfo;

  if (callee.node.computed) {
    property =
      optionalLink && !object.known
        ? processConditionalValue(callee.get("property"), ctx)
        : processExpression(callee.get("property"), ctx);
  } else {
    property = t.isIdentifier(callee.node.property)
      ? { known: true, value: callee.node.property.name, pure: true }
      : UNKNOWN_PURE;
  }

  const key = property.known ? propertyKey(property.value) : null;
  // 不把 defineProperty 的属性名实参折成字符串字面量：那会改变后续
  // 静态污染分析看到的写入目标，而不改变程序语义。
  const noFoldIndex = key === "defineProperty" ? 1 : -1;

  const eligible =
    key != null &&
    isPureStringMethod(key) &&
    !isTaintedProperty(ctx.taint, key);

  const receiver = object.known && typeof object.value === "string";

  if (eligible && receiver) {
    // 接收者已知为非空字符串，可选链不会短路，实参必然求值
    const args = processArguments(argumentPaths, ctx, noFoldIndex);

    if (args && args.every((info) => info.known)) {
      // SAFETY: pure string methods accept primitive arguments; non-primitive
      // values are rejected by the native method and reported as ok: false.
      const callArgs = args.map((info) => info.value) as Parameters<
        typeof callPureStringMethod
      >[2];
      const result = callPureStringMethod(key, object.value, callArgs);

      if (result.ok) {
        return {
          known: true,
          value: result.value,
          pure: object.pure && property.pure && args.every((info) => info.pure),
        };
      }
    }

    // 实参未知或原生方法抛错（如 `"x".repeat(-1)`）时不能折叠；调用本身
    // 可能抛异常，必须记录效果，避免父级逗号表达式把它删除。
    markEffect(ctx);

    return { known: false, value: undefined, pure: false };
  }

  // 接收者未知且存在可选链接时，短路路径不会求值实参；`?.()` 本身也可能
  // 因为成员值为 nullish 而跳过实参。
  if (optionalCall(node) || (optionalLink && !object.known)) {
    processConditionalArguments(argumentPaths, ctx, noFoldIndex);
  } else {
    processArguments(argumentPaths, ctx, noFoldIndex);
  }

  markEffect(ctx);

  return UNKNOWN;
}

function evaluateNew(path: NodePath<t.NewExpression>, ctx: EvaluationContext) {
  const callee = path.get("callee");

  if (callee.isMemberExpression() || callee.isOptionalMemberExpression()) {
    processExpression(callee.get("object"), ctx);

    if (callee.node.computed) {
      processExpression(callee.get("property"), ctx);
    }
  } else if (!callee.isSuper()) {
    processExpression(callee, ctx);
  }

  processArguments(path.get("arguments"), ctx);
  markEffect(ctx);

  return UNKNOWN;
}

function evaluateAssignment(
  path: NodePath<t.AssignmentExpression>,
  ctx: EvaluationContext
) {
  const { node } = path;
  const left = path.get("left");
  const right = path.get("right");
  if (!left.isIdentifier()) {
    ctx.unsafeWrite = true;
    if (left.isObjectPattern() || left.isArrayPattern()) {
      // 解构赋值先求值右值，再让目标绑定退出环境，随后处理模式里的
      // 计算键 / 默认值 / 成员目标，避免从解构前的旧值折叠。
      processExpression(right, ctx);
      invalidatePatternBindings(left, ctx);
      // 解构本身会调用 getter / 迭代器，可能改写被闭包捕获的绑定。
      markEffect(ctx);
      processPatternExpressions(left, ctx, processConditionalValue);
    } else {
      processAssignmentTarget(left, ctx);
      (LOGICAL_ASSIGNMENT.has(node.operator)
        ? processConditionalValue
        : processExpression)(right, ctx);
    }
    // 解构赋值会写入模式中的绑定；目标不是 Identifier 时也必须让这些
    // 绑定退出环境，否则后续读取会折成旧值。
    invalidatePatternBindings(left, ctx);
    markEffect(ctx);
    return UNKNOWN;
  }
  const binding = path.scope.getBinding(left.node.name);
  // 具名函数 / 类表达式的名字绑定不可变：非严格模式下写入被静默忽略，
  // 严格模式下抛 TypeError。两种情况都不能把写入值当作后续读取的常量。
  if (isImmutableExpressionNameBinding(binding)) {
    (LOGICAL_ASSIGNMENT.has(node.operator)
      ? processConditionalValue
      : processExpression)(right, ctx);
    if (binding) {
      ctx.env.delete(binding);
    }
    ctx.unsafeWrite = true;
    markEffect(ctx);
    return UNKNOWN;
  }
  // let / const 初始化器内读写自身会抛 TDZ，不能删除该副作用
  if (binding && ctx.tdz?.has(binding)) {
    (node.operator === "=" ? processExpression : processConditionalValue)(
      right,
      ctx
    );
    markEffect(ctx);
    return UNKNOWN;
  }
  const writable = binding == null || isValueWritableBinding(binding);
  if (node.operator === "=") {
    const info = processExpression(right, ctx);
    if (!writable) {
      if (binding) {
        ctx.env.delete(binding);
      }
      ctx.unsafeWrite = true;
      noteWrite(ctx, binding);
      markEffect(ctx);
      return UNKNOWN;
    }
    if (binding) {
      if (canTrackBindingValue(binding, left, ctx) && info.known) {
        ctx.env.set(binding, info.value);
      } else {
        ctx.env.delete(binding);
      }
    } else {
      // 未声明全局赋值在 sloppy 下可能触发全局对象 setter（或严格模式抛错），
      // 可能改写被闭包捕获的绑定。
      markEffect(ctx);
    }
    noteWrite(ctx, binding);
    return { known: info.known, value: info.value, pure: false };
  }
  // 复合 / 逻辑赋值可能因类型转换或 TDZ 抛异常，不能视为可删除的自赋值
  ctx.unsafeWrite = true;
  if (LOGICAL_ASSIGNMENT.has(node.operator)) {
    const before = new Map(ctx.env);
    const rightCtx = cloneContext(ctx);
    processExpression(right, rightCtx);
    ctx.env = intersectEnvs(before, rightCtx.env);
    if (binding) {
      ctx.env.delete(binding);
    }
    noteWrite(ctx, binding);
    markEffect(ctx);
    return UNKNOWN;
  }
  const trackable = binding != null && canTrackBindingValue(binding, left, ctx);
  const previous = trackable && binding ? readBinding(ctx, binding) : UNKNOWN;
  const info = processExpression(right, ctx);
  if (binding && trackable && previous.known && info.known) {
    try {
      const value = applyBinaryOperator(
        node.operator.slice(0, -1),
        previous.value,
        info.value
      );
      ctx.env.set(binding, value);
      noteWrite(ctx, binding);
      return { known: true, value, pure: false };
    } catch {
      // 落到下面的失效路径
    }
  }
  if (binding) {
    ctx.env.delete(binding);
  }
  noteWrite(ctx, binding);
  // 未知操作数可能触发 ToPrimitive / setter，计算结果也可能抛错；
  // 不能假定被闭包捕获的绑定保持不变。
  markEffect(ctx);
  return UNKNOWN;
}

function evaluateUpdate(
  path: NodePath<t.UpdateExpression>,
  ctx: EvaluationContext
) {
  const argument = path.get("argument");
  // 自增 / 自减可能因 Symbol、BigInt 混合等类型错误抛异常
  ctx.unsafeWrite = true;
  if (!argument.isIdentifier()) {
    processAssignmentTarget(argument, ctx);
    markEffect(ctx);
    return UNKNOWN;
  }
  const binding = path.scope.getBinding(argument.node.name);
  if (!binding || ctx.tdz?.has(binding)) {
    markEffect(ctx);
    return UNKNOWN;
  }
  // 不可变名字绑定 / const / 模块绑定 / 不可写全局的写入不可信。
  if (!isValueWritableBinding(binding)) {
    ctx.env.delete(binding);
    ctx.unsafeWrite = true;
    markEffect(ctx);
    return UNKNOWN;
  }
  if (!canTrackBindingValue(binding, argument, ctx)) {
    ctx.env.delete(binding);
    markEffect(ctx);
    return UNKNOWN;
  }
  const previous = readBinding(ctx, binding);
  if (!previous.known) {
    ctx.env.delete(binding);
    markEffect(ctx);
    return UNKNOWN;
  }

  let numeric: number | bigint;

  try {
    numeric =
      typeof previous.value === "bigint"
        ? previous.value
        : Number(previous.value);
    const value =
      typeof numeric === "bigint"
        ? path.node.operator === "++"
          ? numeric + 1n
          : numeric - 1n
        : path.node.operator === "++"
          ? numeric + 1
          : numeric - 1;
    ctx.env.set(binding, value);
    noteWrite(ctx, binding);

    return {
      known: true,
      value: path.node.prefix ? value : numeric,
      pure: false,
    };
  } catch {
    ctx.env.delete(binding);
    markEffect(ctx);

    return UNKNOWN;
  }
}

function evaluateArray(
  path: NodePath<t.ArrayExpression>,
  ctx: EvaluationContext
) {
  let pure = true;

  for (const elementPath of path.get("elements")) {
    if (!elementPath?.node) {
      continue;
    }

    if (elementPath.isSpreadElement()) {
      processExpression(elementPath.get("argument"), ctx);
      markEffect(ctx);
      pure = false;
      continue;
    }

    // 必须无条件求值每个元素：`pure && processExpression(...)` 会在第一个
    // 非纯元素后短路，导致后续写入 / 副作用被跳过。副作用与纯度要分开累计。
    const info = processExpression(elementPath, ctx);
    pure = pure && info.pure;
  }

  return { known: false, value: undefined, pure };
}

function evaluateObject(
  path: NodePath<t.ObjectExpression>,
  ctx: EvaluationContext
) {
  let pure = true;

  for (const propertyPath of path.get("properties")) {
    if (propertyPath.isSpreadElement()) {
      processExpression(propertyPath.get("argument"), ctx);
      markEffect(ctx);
      pure = false;
      continue;
    }

    if (propertyPath.node.computed) {
      const key = processExpression(propertyPath.get("key"), ctx);
      pure = pure && key.pure;

      // ToPropertyKey 会对未知值调用 toString / Symbol.toPrimitive
      if (!key.known) {
        pure = false;
        markEffect(ctx);
      }
    }

    if (!propertyPath.isObjectProperty()) {
      continue;
    }

    const valuePath = propertyPath.get("value");
    // 同数组元素：不能因为前一个属性非纯就跳过后续属性的求值。
    const valueInfo = processExpression(valuePath, ctx);
    pure = pure && valueInfo.pure;

    if (propertyPath.node.shorthand && !valuePath.isIdentifier()) {
      propertyPath.node.shorthand = false;
    }
  }

  return { known: false, value: undefined, pure };
}

function processArguments(
  argumentPaths: NodePath[],
  ctx: EvaluationContext,
  noFoldIndex = -1
) {
  const infos: EvaluationInfo[] = [];
  let foldable = true;
  let index = 0;

  for (const argumentPath of argumentPaths) {
    const current = index++;

    if (argumentPath.isSpreadElement()) {
      processExpression(argumentPath.get("argument"), ctx);
      markEffect(ctx);
      foldable = false;
      continue;
    }

    infos.push(
      current === noFoldIndex
        ? processWithoutFold(argumentPath, ctx)
        : processExpression(argumentPath, ctx)
    );
  }

  return foldable ? infos : null;
}

/**
 * 求值“可能被可选链短路跳过”的子表达式。
 *
 * 内部仍会折叠，但它对环境的写入只能算“可能发生”：与求值前的环境取
 * 交集，只有两条路径都保持相同的绑定才会保留。
 */
export function processConditionalValue(
  path: NodePath,
  ctx: EvaluationContext,
  fold = true
) {
  const before = new Map(ctx.env);
  const branchCtx = cloneContext(ctx);

  if (!fold) {
    branchCtx.fold = false;
  }

  const info = processExpressionCore(path, branchCtx);

  ctx.env = intersectEnvs(before, branchCtx.env);
  ctx.externalEffects = ctx.externalEffects || branchCtx.externalEffects;
  ctx.hasWrite = ctx.hasWrite || branchCtx.hasWrite;
  ctx.unsafeWrite = ctx.unsafeWrite || branchCtx.unsafeWrite;

  return info;
}

function processConditionalArguments(
  argumentPaths: NodePath[],
  ctx: EvaluationContext,
  noFoldIndex = -1
) {
  const before = new Map(ctx.env);
  const branchCtx = cloneContext(ctx);
  processArguments(argumentPaths, branchCtx, noFoldIndex);

  ctx.env = intersectEnvs(before, branchCtx.env);
  ctx.externalEffects = ctx.externalEffects || branchCtx.externalEffects;
  ctx.hasWrite = ctx.hasWrite || branchCtx.hasWrite;
  ctx.unsafeWrite = ctx.unsafeWrite || branchCtx.unsafeWrite;
}

/**
 * 成员读取 / 纯字符串方法折叠是否可能经过被改写的原型。
 *
 * 静态原型写入记录在 `prototypeTainted`；间接 eval / Function 可以在运行时
 * 改写任意原型方法，无法静态列出，因此把 `hasDynamicCode` 也按通配处理。
 */
function isTaintedProperty(taint: GlobalTaint, key: string) {
  return taint.hasDynamicCode === true || isPrototypeTainted(taint, key);
}

function isNullish(value: LiteralValue) {
  return value === null || value === undefined;
}

function optionalMember(node: t.MemberExpression | t.OptionalMemberExpression) {
  return node.type === "OptionalMemberExpression" && node.optional;
}

function optionalCall(node: t.CallExpression | t.OptionalCallExpression) {
  return node.type === "OptionalCallExpression" && node.optional;
}

/**
 * 成员链中是否存在 `?.`（共同构成可选链，可能整体短路）。
 *
 * Babel 用 `OptionalMemberExpression` 表示可选链的延续；普通
 * `MemberExpression` 表示括号截断了链（`(a?.b).c`），此时不应继续回溯。
 */
function hasOptionalLink(path: NodePath) {
  let current: NodePath | null = path;

  while (current && current.isOptionalMemberExpression()) {
    if (current.node.optional) {
      return true;
    }

    current = current.get("object");
  }

  return false;
}

/** 处理赋值目标的副作用（成员对象与计算键），不折叠节点。 */
export function processAssignmentTarget(
  path: NodePath,
  ctx: EvaluationContext
) {
  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    processExpression(path.get("object"), ctx);

    if (path.node.computed) {
      processWithoutFold(path.get("property"), ctx);
    }

    return;
  }

  if (path.isIdentifier()) {
    return;
  }

  if (
    path.isObjectPattern() ||
    path.isArrayPattern() ||
    path.isAssignmentPattern() ||
    path.isRestElement()
  ) {
    processPatternExpressions(path, ctx, processConditionalValue);
  }
}

function readBinding(ctx: EvaluationContext, binding: Binding) {
  return ctx.env.has(binding)
    ? { known: true, value: ctx.env.get(binding) }
    : UNKNOWN;
}

function noteWrite(
  ctx: EvaluationContext,
  binding: Binding | null | undefined
) {
  ctx.hasWrite = true;

  if (!binding || binding !== ctx.target) {
    ctx.externalEffects = true;
  }
}

/** 解构写入会使模式中的所有绑定退出常量环境。 */
function invalidatePatternBindings(
  patternPath: NodePath,
  ctx: EvaluationContext
) {
  for (const name of Object.keys(t.getBindingIdentifiers(patternPath.node))) {
    const binding = patternPath.scope.getBinding(name);

    if (binding) {
      ctx.env.delete(binding);
    }
  }
}

/** 未知调用 / getter / setter / 迭代可能通过闭包改写被捕获的绑定。 */
function markEffect(ctx: EvaluationContext) {
  ctx.externalEffects = true;

  for (const binding of ctx.captured) {
    ctx.env.delete(binding);
  }
}

function cloneContext(ctx: EvaluationContext) {
  return { ...ctx, env: new Map(ctx.env) };
}

function intersectEnvs(
  first: Map<Binding, LiteralValue>,
  second: Map<Binding, LiteralValue>
) {
  const result = new Map<Binding, LiteralValue>();

  for (const [binding, value] of first) {
    if (second.has(binding) && Object.is(second.get(binding), value)) {
      result.set(binding, value);
    }
  }

  return result;
}

function replaceWithLiteral(path: NodePath, value: LiteralValue) {
  const literal = toLiteralNode(value);

  if (!literal || isSameLiteralValue(path.node, value)) {
    return;
  }

  if (!canReplaceWithStringLiteral(path, literal)) {
    return;
  }

  path.replaceWith(literal);
}

function isSameLiteralValue(node: t.Node, value: LiteralValue) {
  if (node.type === "StringLiteral") {
    return typeof value === "string" && node.value === value;
  }

  if (node.type === "NumericLiteral") {
    return typeof value === "number" && Object.is(node.value, value);
  }

  if (node.type === "BooleanLiteral") {
    return typeof value === "boolean" && node.value === value;
  }

  if (node.type === "NullLiteral") {
    return value === null;
  }

  if (node.type === "BigIntLiteral") {
    return typeof value === "bigint" && node.value === value;
  }

  if (node.type === "UnaryExpression") {
    const { argument } = node;

    if (node.operator !== "-" && node.operator !== "+") {
      return false;
    }

    if (t.isNumericLiteral(argument)) {
      const numeric = node.operator === "-" ? -argument.value : +argument.value;

      return typeof value === "number" && Object.is(numeric, value);
    }

    if (t.isBigIntLiteral(argument)) {
      const magnitude = BigInt(argument.value);
      const numeric = node.operator === "-" ? -magnitude : magnitude;

      return typeof value === "bigint" && numeric === value;
    }

    return false;
  }

  return false;
}
