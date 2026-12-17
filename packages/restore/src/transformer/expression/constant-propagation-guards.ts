import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
} from "@cj/core/utils/globals.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isImmutableExpressionNameBinding,
  isNonWritableGlobalBinding,
} from "@cj/core/utils/scope.js";

import type {
  EvaluationContext,
  EvaluationInfo,
} from "./constant-propagation-evaluator.js";
import type { LiteralValue } from "./literal-node.js";

type ConditionalProcessor = (
  path: NodePath,
  ctx: EvaluationContext,
  fold?: boolean
) => EvaluationInfo;

type PatternInvalidator = (
  patternPath: NodePath,
  ctx: EvaluationContext
) => void;

/** 解构默认值只在值缺失时求值；必须按条件路径处理环境写入。 */
export function isConditionalDefaultPath(path: NodePath) {
  const parent = path.parentPath;

  return Boolean(
    parent?.isAssignmentPattern() && parent.node.right === path.node
  );
}

/** 声明解构的初始化器先求值，随后才执行模式里的计算键 / 默认值。 */
export function processDeclaratorPattern(
  path: NodePath,
  ctx: EvaluationContext,
  processConditional: ConditionalProcessor,
  invalidatePattern: PatternInvalidator
) {
  const parent = path.parentPath;

  if (!parent?.isVariableDeclarator() || parent.node.init !== path.node) {
    return;
  }

  const id = parent.get("id");

  if (!id?.node || id.isIdentifier()) {
    return;
  }

  // 解构本身会调用 getter / 迭代器，可能改写被闭包捕获的绑定；在求值
  // 计算键与默认值前清空这些绑定，避免用解构前的旧值折叠。
  ctx.externalEffects = true;
  for (const binding of ctx.captured) {
    ctx.env.delete(binding);
  }
  // 计算键与默认值必须按模式内的源码顺序求值（前面的默认值可能改写
  // 后面计算键读取的绑定）；调用方不再重复遍历默认值。
  invalidatePattern(id, ctx);
  processPatternExpressions(id, ctx, processConditional, true);
}

/** 只处理解构模式中的表达式（计算键 / 默认值 / 成员目标），写入按条件语义合并。 */
export function processPatternExpressions(
  patternPath: NodePath | null | undefined,
  ctx: EvaluationContext,
  processConditional: ConditionalProcessor,
  includeDefaults = true
) {
  if (!patternPath?.node || patternPath.isIdentifier()) {
    return;
  }

  if (patternPath.isParenthesizedExpression()) {
    processPatternExpressions(
      patternPath.get("expression"),
      ctx,
      processConditional,
      includeDefaults
    );

    return;
  }

  if (
    patternPath.isMemberExpression() ||
    patternPath.isOptionalMemberExpression()
  ) {
    // SAFETY: MemberExpression.object always holds a single NodePath.
    processConditional(patternPath.get("object") as NodePath, ctx);

    if (patternPath.node.computed) {
      // SAFETY: MemberExpression.property always holds a single NodePath.
      processConditional(patternPath.get("property") as NodePath, ctx, false);
    }

    return;
  }

  if (patternPath.isObjectPattern()) {
    for (const propertyPath of patternPath.get("properties")) {
      if (!propertyPath?.node) {
        continue;
      }

      if (propertyPath.isObjectProperty()) {
        if (propertyPath.node.computed) {
          // SAFETY: ObjectProperty.key holds a single NodePath.
          processConditional(propertyPath.get("key") as NodePath, ctx);
        }

        // SAFETY: ObjectProperty.value holds a single NodePath.
        processPatternExpressions(
          propertyPath.get("value") as NodePath,
          ctx,
          processConditional,
          includeDefaults
        );
      } else if (propertyPath.isRestElement()) {
        // SAFETY: RestElement.argument holds a single NodePath.
        processPatternExpressions(
          propertyPath.get("argument") as NodePath,
          ctx,
          processConditional,
          includeDefaults
        );
      }
    }

    return;
  }

  if (patternPath.isArrayPattern()) {
    for (const elementPath of patternPath.get("elements")) {
      if (elementPath?.node) {
        processPatternExpressions(
          elementPath,
          ctx,
          processConditional,
          includeDefaults
        );
      }
    }

    return;
  }

  if (patternPath.isAssignmentPattern()) {
    if (includeDefaults) {
      // 值缺失时先求值右侧默认值，再对结果执行左侧嵌套解构（其中可能
      // 还有计算键 / 默认值）；顺序颠倒会用解构前的旧值折叠嵌套默认值。
      // SAFETY: AssignmentPattern.right holds a single expression NodePath.
      processConditional(patternPath.get("right") as NodePath, ctx);
    }

    // SAFETY: AssignmentPattern.left holds a single pattern NodePath.
    processPatternExpressions(
      patternPath.get("left") as NodePath,
      ctx,
      processConditional,
      includeDefaults
    );

    return;
  }

  if (patternPath.isRestElement()) {
    // SAFETY: RestElement.argument holds a single NodePath.
    processPatternExpressions(
      patternPath.get("argument") as NodePath,
      ctx,
      processConditional,
      includeDefaults
    );
  }
}

/** const / module / 具名函数或类表达式名字等不可赋值绑定。 */
export function isValueWritableBinding(binding: Binding | null | undefined) {
  if (!binding || isImmutableExpressionNameBinding(binding)) {
    return false;
  }

  if (
    binding.kind === "const" ||
    binding.kind === "module" ||
    binding.kind === "local"
  ) {
    return false;
  }

  return !isNonWritableGlobalBinding(binding);
}

function isWritableByDynamicCode(binding: Binding, taint: GlobalTaint) {
  if (isGlobalBindingWritableByDynamicCode(binding, taint)) {
    return true;
  }

  if (taint?.hasDynamicCode !== true) {
    return false;
  }

  const scopePath = binding.scope?.path;

  if (!scopePath?.isProgram?.() || scopePath.node.sourceType === "module") {
    return false;
  }

  return binding.kind === "hoisted";
}

/** 读取 / 写入环境前，确认绑定值不会被全局别名或动态代码改写。 */
export function canTrustBindingValue(
  binding: Binding,
  path: NodePath,
  ctx: EvaluationContext
) {
  if (isNonWritableGlobalBinding(binding)) {
    return false;
  }

  if (isImmutableExpressionNameBinding(binding)) {
    return false;
  }

  if (isWritableByDynamicCode(binding, ctx.taint)) {
    return false;
  }

  return !isGlobalObjectAliasRisk(path, ctx.memberWrites);
}

/** 可写入且可被环境追踪的绑定。 */
export function canTrackBindingValue(
  binding: Binding,
  path: NodePath,
  ctx: EvaluationContext
) {
  return (
    isValueWritableBinding(binding) && canTrustBindingValue(binding, path, ctx)
  );
}

/** `this` 是否位于派生类构造函数中（保守包含条件 super() 之后的读取）。 */
export function thisMayThrowBeforeSuper(path: NodePath) {
  let current: NodePath | null = path.parentPath;

  while (current) {
    if (current.isArrowFunctionExpression()) {
      current = current.parentPath;

      continue;
    }

    if (current.isFunction()) {
      return isDerivedConstructor(current);
    }

    current = current.parentPath;
  }

  return false;
}

/** 判断路径是否是带 superClass 的类构造函数。 */
export function isDerivedConstructor(path: NodePath) {
  if (!path.isClassMethod() || path.node.kind !== "constructor") {
    return false;
  }

  const classPath = path.findParent(
    (ancestor) => ancestor.isClassDeclaration() || ancestor.isClassExpression()
  );
  const classNode = classPath === null ? null : classPath.node;

  if (
    !classNode ||
    (!t.isClassDeclaration(classNode) && !t.isClassExpression(classNode))
  ) {
    return false;
  }

  return classNode.superClass != null;
}

/** 是否为 DecimalLiteral 节点。 */
export function isDecimalLiteralNode(node: t.Node) {
  return String(node.type) === "DecimalLiteral";
}

/**
 * 脚本顶层 `var` / 函数声明是全局对象属性；外部访问器、成员写或动态代码
 * 都可能观察 / 改写对它的写入，不能把中间自写当作可删除的本地副作用。
 */
export function isObservableScriptGlobalBinding(
  binding: Binding,
  taint: GlobalTaint,
  memberWrites: ReadonlySet<string> | null | undefined
) {
  const scopePath = binding.scope.path;

  if (
    !scopePath.isProgram() ||
    scopePath.node.sourceType === "module" ||
    (binding.kind !== "var" && binding.kind !== "hoisted")
  ) {
    return false;
  }

  if (taint.hasDynamicCode) {
    return true;
  }

  const name = binding.identifier.name;

  return (
    (memberWrites?.has(name) ?? false) ||
    (memberWrites?.has(GLOBAL_MEMBER_WILDCARD) ?? false)
  );
}

/** 将字面量空间值转为属性键（symbol 返回 null）。 */
export function propertyKey(value: LiteralValue) {
  if (typeof value === "symbol") {
    return null;
  }

  return String(value);
}

/** 解析字符串自有属性 length 或安全数字索引；越界 / 非法返回 null。 */
export function resolveStringProperty(value: string, key: string) {
  if (key === "length") {
    return value.length;
  }

  if (!/^(?:0|[1-9]\d*)$/.test(key)) {
    return null;
  }

  const index = Number(key);

  if (!Number.isSafeInteger(index) || index >= value.length) {
    return null;
  }

  return value[index];
}
