import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  getterReturnSources,
  isGlobalObjectExpression,
  staticMemberKey,
  unwrapValueNode,
} from "./globals-alias-sources.js";
import { isUnknownValueNode } from "./globals-alias-values.js";
import {
  callableInfosOfExpression,
  functionReturnArguments,
} from "./globals-callables.js";
import {
  hasProtoTail,
  isIntrinsicConstructor,
  isIntrinsicPrototype,
  isPrototypeKey,
  isPrototypeMember,
  resolveBuiltinReceiverName,
  resolveBuiltinReceiverNames,
} from "./globals-prototype-builtins.js";

export { resolveBuiltinReceiverName, resolveBuiltinReceiverNames };

/** Static aliases that may denote an intrinsic constructor or prototype. */
export interface PrototypeAliasContext {
  readonly prototypeAliases: Set<Binding>;
  readonly constructorAliases: Map<Binding, Set<string>>;
  readonly holderAliases: Set<Binding>;
  readonly unboundAliases: Set<string>;
  /** 无法静态解析键的全局对象原型写入，所有未绑定标识符按失败关闭处理。 */
  unboundWildcard?: boolean;
  /** 别名传播在达到轮次上限时置为 true，调用方必须按通配失败关闭。 */
  failClosed?: boolean;
}

const MAX_ALIAS_PROPAGATION_PASSES = 64;

/** Determine whether an expression denotes a prototype write target or value. */
export function isPrototypeTarget(
  node: t.Node | null | undefined,
  scope: Scope,
  aliases: PrototypeAliasContext
) {
  return (
    isPrototypeWriteTarget(node, scope, aliases) ||
    isPrototypeValue(node, scope, aliases)
  );
}

/**
 * 收集 `X.prototype` 与内建构造器的静态别名绑定（含简单的对象 / 数组持有者与解构）。
 *
 *     var p = String.prototype;          // 原型别名
 *     var S = String; var q = S.prototype; // 构造器别名 + 原型别名
 *     const { prototype: q } = String;   // 解构原型别名
 *     var h = { p: String.prototype };   // 原型持有者（成员读取视为原型）
 *     var h = [String.prototype];        // 数组持有者
 *     let r = p;                         // 传递别名
 *
 * 别名集合用于把 `p.slice = ...` / `p[key] = ...` 这类写入按
 * `String.prototype.slice = ...` 处理，避免通过中间变量绕过原型污染检测。
 */
export function collectPrototypeAliases(programPath: NodePath<t.Program>) {
  const context: PrototypeAliasContext = {
    prototypeAliases: new Set(),
    constructorAliases: new Map(),
    holderAliases: new Set(),
    unboundAliases: new Set(),
  };

  // 传递别名需要多轮收敛；别名链可能按逆序声明，遍历顺序决定每轮只推进
  // 一跳。达到上限仍未收敛时按通配失败关闭，避免静默低估。
  for (let pass = 0; pass < MAX_ALIAS_PROPAGATION_PASSES; pass++) {
    let changed = false;

    const onChange = () => {
      changed = true;
    };

    programPath.traverse({
      VariableDeclarator(path) {
        const { id, init } = path.node;

        if (!init) {
          return;
        }

        if (t.isIdentifier(id)) {
          addAliasBinding(path.scope, id.name, init, context, onChange);

          return;
        }

        if (!t.isObjectPattern(id) && !t.isArrayPattern(id)) {
          return;
        }

        if (
          t.isObjectPattern(id) &&
          isIntrinsicConstructor(init, path.scope, context)
        ) {
          collectDestructuredAliases(id, path.scope, context, onChange);
        } else if (
          isPrototypeValue(init, path.scope, context) ||
          isPrototypeHolder(init, path.scope, context)
        ) {
          // `var { p } = { p: String.prototype }` / `var [p] = [String.prototype]`：
          // 从含有原型的字面量 / 持有者解构时，无法确认哪个绑定拿到原型，保守地
          // 把该模式中的全部绑定都视为原型别名。
          collectPatternPrototypeBindings(id, path.scope, context, onChange);
        }

        collectPatternDefaultAliases(id, path.scope, context, onChange);
      },

      AssignmentExpression(path) {
        const { left, right, operator } = path.node;
        const aliasingOperator =
          operator === "=" ||
          operator === "||=" ||
          operator === "&&=" ||
          operator === "??=";

        if (!aliasingOperator) {
          return;
        }

        if (t.isIdentifier(left)) {
          addAliasBinding(path.scope, left.name, right, context, onChange);

          return;
        }

        if (t.isMemberExpression(left) || t.isOptionalMemberExpression(left)) {
          collectHolderMemberWrite(left, right, path.scope, context, onChange);

          return;
        }

        if (operator !== "=") {
          return;
        }

        if (!t.isObjectPattern(left) && !t.isArrayPattern(left)) {
          return;
        }

        if (
          t.isObjectPattern(left) &&
          isIntrinsicConstructor(right, path.scope, context)
        ) {
          collectDestructuredAliases(left, path.scope, context, onChange);
        } else if (
          isPrototypeValue(right, path.scope, context) ||
          isPrototypeHolder(right, path.scope, context)
        ) {
          collectPatternPrototypeBindings(left, path.scope, context, onChange);
        }

        collectPatternMemberWrites(left, right, path.scope, context, onChange);
        collectPatternDefaultAliases(left, path.scope, context, onChange);
      },

      Function(path: NodePath<t.Function>) {
        for (const param of path.node.params) {
          collectPatternDefaultAliases(param, path.scope, context, onChange);
        }
      },
    });

    if (!changed) {
      return context;
    }
  }

  context.failClosed = true;

  return context;
}

function addAliasBinding(
  scope: Scope,
  name: string,
  init: t.Node,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  const binding = scope.getBinding(name);
  if (!binding) {
    if (
      !context.unboundAliases.has(name) &&
      (isPrototypeValue(init, scope, context) ||
        isPrototypeHolder(init, scope, context))
    ) {
      context.unboundAliases.add(name);
      onChange();
    }
    return;
  }
  let changed = false;
  if (
    !context.prototypeAliases.has(binding) &&
    isPrototypeValue(init, scope, context)
  ) {
    context.prototypeAliases.add(binding);
    changed = true;
  }
  if (
    !context.holderAliases.has(binding) &&
    isPrototypeHolder(init, scope, context)
  ) {
    context.holderAliases.add(binding);
    changed = true;
  }
  const constructorNames = resolveBuiltinReceiverNames(init, scope, context);
  if (constructorNames.size > 0) {
    const existing = context.constructorAliases.get(binding);
    const merged = existing ?? new Set<string>();
    let added = false;
    for (const name of constructorNames) {
      if (!merged.has(name)) {
        merged.add(name);
        added = true;
      }
    }
    if (added) {
      context.constructorAliases.set(binding, merged);
      changed = true;
    }
  }
  if (changed) {
    onChange();
  }
}
/**
 * 成员赋值 `holder.p = String.prototype` 让 holder 成为原型持有者：
 * 后续对 `holder.p` / `holder[k]` 的读取或写入都可能是原型操作。
 */
function collectHolderMemberWrite(
  left: t.MemberExpression | t.OptionalMemberExpression,
  right: t.Node,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  const rightIsPrototype = isPrototypeValue(right, scope, context);
  const rightIsHolder = isPrototypeHolder(right, scope, context);
  if (!rightIsPrototype && !rightIsHolder) {
    return;
  }
  const globalMember = globalObjectMemberKey(left, scope);
  if (globalMember.found) {
    if (!globalMember.direct) {
      markGlobalHolderRoot(globalMember.key, scope, context, onChange);
      return;
    }
    if (globalMember.key === null) {
      if (!context.unboundWildcard) {
        context.unboundWildcard = true;
        onChange();
      }
    } else {
      recordGlobalPropertyAlias(
        globalMember.key,
        rightIsPrototype,
        rightIsHolder,
        scope,
        context,
        onChange
      );
    }
    return;
  }
  const root = holderRootIdentifier(left);
  if (!root) {
    return;
  }
  const binding = scope.getBinding(root.name);
  if (binding) {
    markHolderBinding(binding, context, onChange);
  } else if (!context.unboundAliases.has(root.name)) {
    context.unboundAliases.add(root.name);
    onChange();
  }
}
function markGlobalHolderRoot(
  name: string | null,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  if (name === null) {
    if (!context.unboundWildcard) {
      context.unboundWildcard = true;
      onChange();
    }
    return;
  }

  const binding = scope.getProgramParent().getBinding(name);

  if (binding) {
    markHolderBinding(binding, context, onChange);
    return;
  }

  if (!context.unboundAliases.has(name)) {
    context.unboundAliases.add(name);
    onChange();
  }
}

function globalObjectMemberKey(
  node: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope
) {
  let current: t.Node = node;
  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    if (isGlobalObjectExpression(current.object, scope)) {
      return {
        found: true,
        direct: current === node,
        key: staticMemberKey(current),
      };
    }
    current = current.object;
  }
  return { found: false, direct: false, key: null };
}
function recordGlobalPropertyAlias(
  name: string,
  isPrototype: boolean,
  isHolder: boolean,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  const programScope = scope.getProgramParent();
  const binding = programScope.getBinding(name);
  if (!binding) {
    if (!context.unboundAliases.has(name)) {
      context.unboundAliases.add(name);
      onChange();
    }
    return;
  }
  const scriptProgram =
    programScope.path.isProgram() &&
    programScope.path.node.sourceType !== "module";
  if (
    !scriptProgram ||
    (binding.kind !== "var" && binding.kind !== "hoisted")
  ) {
    return;
  }
  let changed = false;
  if (isPrototype && !context.prototypeAliases.has(binding)) {
    context.prototypeAliases.add(binding);
    changed = true;
  }
  if (isHolder && !context.holderAliases.has(binding)) {
    context.holderAliases.add(binding);
    changed = true;
  }
  if (changed) {
    onChange();
  }
}
function markHolderBinding(
  binding: Binding,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  const pending: Binding[] = [binding];
  const visited = new Set<Binding>();

  while (pending.length > 0) {
    const current = pending.pop();

    if (!current || visited.has(current)) {
      continue;
    }

    visited.add(current);

    if (!context.holderAliases.has(current)) {
      context.holderAliases.add(current);
      onChange();
    }

    for (const source of holderSourceBindings(current)) {
      pending.push(source);
    }
  }
}

function holderSourceBindings(binding: Binding) {
  const results = new Set<Binding>();

  const collect = (node: t.Node | null | undefined, scope: Scope) => {
    let current = node;

    while (current) {
      if (t.isParenthesizedExpression(current)) {
        current = current.expression;

        continue;
      }

      if (t.isSequenceExpression(current)) {
        const last = current.expressions.at(-1);

        if (!last) {
          return;
        }

        current = last;

        continue;
      }

      break;
    }

    if (!current) {
      return;
    }

    if (t.isConditionalExpression(current)) {
      collect(current.consequent, scope);
      collect(current.alternate, scope);

      return;
    }

    if (t.isLogicalExpression(current)) {
      collect(current.left, scope);
      collect(current.right, scope);

      return;
    }

    if (t.isAssignmentExpression(current) && current.operator === "=") {
      collect(current.right, scope);

      return;
    }

    if (!t.isIdentifier(current)) {
      return;
    }

    const source = scope.getBinding(current.name);

    if (source) {
      results.add(source);
    }
  };

  const bindingPath = binding.path;

  if (bindingPath.isVariableDeclarator()) {
    const { id, init } = bindingPath.node;

    if (init && t.isIdentifier(id)) {
      collect(init, binding.scope);
    }
  }

  for (const violation of binding.constantViolations) {
    if (
      violation.isAssignmentExpression() &&
      t.isIdentifier(violation.node.left, { name: binding.identifier.name }) &&
      (violation.node.operator === "=" ||
        violation.node.operator === "||=" ||
        violation.node.operator === "&&=" ||
        violation.node.operator === "??=")
    ) {
      collect(violation.node.right, violation.scope);
    }
  }

  return results;
}

/** `{ prototype: p } = String` 形式的解构别名。 */
function collectDestructuredAliases(
  pattern: t.ObjectPattern,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  for (const property of pattern.properties) {
    if (!t.isObjectProperty(property) || !isPrototypeKey(property)) {
      continue;
    }

    const value = t.isAssignmentPattern(property.value)
      ? property.value.left
      : property.value;

    if (!t.isIdentifier(value)) {
      continue;
    }

    const binding = scope.getBinding(value.name);

    if (binding) {
      if (!context.prototypeAliases.has(binding)) {
        context.prototypeAliases.add(binding);
        onChange();
      }
    } else if (!context.unboundAliases.has(value.name)) {
      context.unboundAliases.add(value.name);
      onChange();
    }
  }
}

/** 把解构模式中出现的全部绑定保守地标为原型别名。 */
function collectPatternPrototypeBindings(
  pattern: t.ObjectPattern | t.ArrayPattern,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  for (const name of patternBindingNames(pattern)) {
    const binding = scope.getBinding(name);

    if (binding) {
      if (!context.prototypeAliases.has(binding)) {
        context.prototypeAliases.add(binding);
        onChange();
      }
    } else if (!context.unboundAliases.has(name)) {
      context.unboundAliases.add(name);
      onChange();
    }
  }
}

function patternBindingNames(pattern: t.Node): string[] {
  if (t.isIdentifier(pattern)) {
    return [pattern.name];
  }

  if (t.isObjectPattern(pattern)) {
    return pattern.properties.flatMap((property) => {
      if (t.isObjectProperty(property)) {
        return patternBindingNames(property.value);
      }

      if (t.isRestElement(property)) {
        return patternBindingNames(property.argument);
      }

      return [];
    });
  }

  if (t.isArrayPattern(pattern)) {
    return pattern.elements.flatMap((element) =>
      element ? patternBindingNames(element) : []
    );
  }

  if (t.isAssignmentPattern(pattern)) {
    return patternBindingNames(pattern.left);
  }

  if (t.isRestElement(pattern)) {
    return patternBindingNames(pattern.argument);
  }

  return [];
}

/**
 * 解构模式中的默认值是潜在的运行时值：
 * `var [p = String.prototype] = []` 与 `var { x: p = S } = {}` 中的绑定可能
 * 拿到原型或构造器，因此按普通初始化器收集别名。
 */
function collectPatternDefaultAliases(
  pattern: t.Node | null | undefined,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  if (!pattern) {
    return;
  }

  if (t.isAssignmentPattern(pattern)) {
    if (t.isIdentifier(pattern.left)) {
      addAliasBinding(
        scope,
        pattern.left.name,
        pattern.right,
        context,
        onChange
      );
    } else if (
      t.isObjectPattern(pattern.left) ||
      t.isArrayPattern(pattern.left)
    ) {
      if (
        t.isObjectPattern(pattern.left) &&
        isIntrinsicConstructor(pattern.right, scope, context)
      ) {
        collectDestructuredAliases(pattern.left, scope, context, onChange);
      } else if (
        isPrototypeValue(pattern.right, scope, context) ||
        isPrototypeHolder(pattern.right, scope, context)
      ) {
        collectPatternPrototypeBindings(pattern.left, scope, context, onChange);
      }

      collectPatternDefaultAliases(pattern.left, scope, context, onChange);
    }

    return;
  }

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isObjectProperty(property)) {
        collectPatternDefaultAliases(property.value, scope, context, onChange);
      } else if (t.isRestElement(property)) {
        collectPatternDefaultAliases(
          property.argument,
          scope,
          context,
          onChange
        );
      }
    }

    return;
  }

  if (t.isArrayPattern(pattern)) {
    for (const element of pattern.elements) {
      collectPatternDefaultAliases(element, scope, context, onChange);
    }

    return;
  }

  if (t.isRestElement(pattern)) {
    collectPatternDefaultAliases(pattern.argument, scope, context, onChange);
  }
}

function isUnboundAlias(name: string, context: PrototypeAliasContext) {
  return context.unboundAliases.has(name) || context.unboundWildcard === true;
}

/** 解构赋值中的成员目标（`({ p: globalThis.p } = ...)`）同样可能写全局属性。 */
function collectPatternMemberWrites(
  pattern: t.Node,
  right: t.Node,
  scope: Scope,
  context: PrototypeAliasContext,
  onChange: () => void
) {
  if (t.isMemberExpression(pattern) || t.isOptionalMemberExpression(pattern)) {
    collectHolderMemberWrite(pattern, right, scope, context, onChange);
    return;
  }
  if (t.isAssignmentPattern(pattern)) {
    collectPatternMemberWrites(pattern.left, right, scope, context, onChange);
    return;
  }
  if (t.isRestElement(pattern)) {
    collectPatternMemberWrites(
      pattern.argument,
      right,
      scope,
      context,
      onChange
    );
    return;
  }
  const children: (t.Node | null)[] = t.isObjectPattern(pattern)
    ? pattern.properties.map((property) =>
        t.isRestElement(property) ? property.argument : property.value
      )
    : t.isArrayPattern(pattern)
      ? pattern.elements
      : [];
  for (const child of children) {
    if (child) {
      collectPatternMemberWrites(child, right, scope, context, onChange);
    }
  }
}
/** 初始化 / 赋值表达式是否静态指向某个原型对象（直接、别名或 `__proto__` 链）。 */
export function isPrototypeValue(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext,
  seen: Set<t.Node> = new Set<t.Node>()
): boolean {
  if (!node) {
    return false;
  }

  if (context.failClosed || isUnknownValueNode(node)) {
    return true;
  }

  if (isIntrinsicPrototype(node, scope, context)) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    if (binding) {
      return context.prototypeAliases.has(binding);
    }

    return isUnboundAlias(node.name, context);
  }

  if (t.isParenthesizedExpression(node)) {
    return isPrototypeValue(node.expression, scope, context, seen);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return isPrototypeValue(node.expressions.at(-1), scope, context, seen);
  }

  if (t.isConditionalExpression(node)) {
    return (
      isPrototypeValue(node.consequent, scope, context, seen) ||
      isPrototypeValue(node.alternate, scope, context, seen)
    );
  }

  if (t.isLogicalExpression(node)) {
    return (
      isPrototypeValue(node.left, scope, context, seen) ||
      isPrototypeValue(node.right, scope, context, seen)
    );
  }

  if (t.isAssignmentExpression(node)) {
    if (node.operator === "=") {
      return isPrototypeValue(node.right, scope, context, seen);
    }

    if (
      node.operator === "||=" ||
      node.operator === "&&=" ||
      node.operator === "??="
    ) {
      return (
        isPrototypeValue(node.left, scope, context, seen) ||
        isPrototypeValue(node.right, scope, context, seen)
      );
    }
  }

  // Object.getPrototypeOf / Reflect.getPrototypeOf(...) 总是返回某个原型对象：
  // 任意值的原型都可能是内建或用户原型，通过它写入会影响所有继承者。参数
  // 本身是否是原型不影响结论，因此这里保守地整体视为原型值。
  if (isGetPrototypeOfCall(node, scope, context)) {
    return true;
  }

  // 本地零参数函数只返回一个原型表达式（`function get() { return String.prototype; }`）。
  if (
    scope &&
    (t.isCallExpression(node) || t.isOptionalCallExpression(node)) &&
    isLocalFactoryReturnPrototype(node, scope, context, seen)
  ) {
    return true;
  }

  // 持有者成员读取（`h.p`、`h[0]`、`h.a.p`）无法静态区分具体属性，一律视为原型。
  if (isHolderMember(node, scope, context)) {
    return true;
  }

  return hasProtoTail(node);
}

/** 对象 / 数组持有者（可嵌套）：任一元素静态指向原型对象或嵌套持有者。 */
export type IsPrototypeHolder = (
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext,
  seen?: Set<t.Node>
) => boolean;

/** 对象 / 数组持有者（可嵌套）：任一元素静态指向原型对象或嵌套持有者。 */
export const isPrototypeHolder: IsPrototypeHolder = (
  node,
  scope,
  context,
  seen = new Set<t.Node>()
) => {
  if (!node) {
    return false;
  }

  if (context.failClosed || isUnknownValueNode(node)) {
    return true;
  }

  if (t.isParenthesizedExpression(node)) {
    return isPrototypeHolder(node.expression, scope, context, seen);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return isPrototypeHolder(node.expressions.at(-1), scope, context, seen);
  }

  if (t.isConditionalExpression(node)) {
    return (
      isPrototypeHolder(node.consequent, scope, context, seen) ||
      isPrototypeHolder(node.alternate, scope, context, seen)
    );
  }

  if (t.isLogicalExpression(node)) {
    return (
      isPrototypeHolder(node.left, scope, context, seen) ||
      isPrototypeHolder(node.right, scope, context, seen)
    );
  }

  if (t.isAssignmentExpression(node)) {
    if (node.operator === "=") {
      return isPrototypeHolder(node.right, scope, context, seen);
    }

    if (
      node.operator === "||=" ||
      node.operator === "&&=" ||
      node.operator === "??="
    ) {
      return (
        isPrototypeHolder(node.left, scope, context, seen) ||
        isPrototypeHolder(node.right, scope, context, seen)
      );
    }
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    if (binding) {
      return context.holderAliases.has(binding);
    }

    return isUnboundAlias(node.name, context);
  }

  if (
    scope &&
    (t.isCallExpression(node) || t.isOptionalCallExpression(node)) &&
    isLocalFactoryReturnHolder(node, scope, context, seen)
  ) {
    return true;
  }

  if (t.isObjectExpression(node)) {
    return node.properties.some((property) => {
      if (t.isSpreadElement(property)) {
        return (
          isPrototypeValue(property.argument, scope, context) ||
          isPrototypeHolder(property.argument, scope, context, seen)
        );
      }

      if (t.isObjectMethod(property)) {
        if (property.kind !== "get") {
          return false;
        }

        return (
          scope != null &&
          getterReturnSources(property, scope).some(
            (source) =>
              isPrototypeValue(source.node, source.scope, context) ||
              isPrototypeHolder(source.node, source.scope, context, seen)
          )
        );
      }

      return (
        t.isObjectProperty(property) &&
        (isPrototypeValue(property.value, scope, context) ||
          isPrototypeHolder(property.value, scope, context, seen))
      );
    });
  }

  if (t.isArrayExpression(node)) {
    return node.elements.some((element) => {
      if (element == null) {
        return false;
      }

      if (t.isSpreadElement(element)) {
        return (
          isPrototypeValue(element.argument, scope, context) ||
          isPrototypeHolder(element.argument, scope, context, seen)
        );
      }

      return (
        isPrototypeValue(element, scope, context) ||
        isPrototypeHolder(element, scope, context, seen)
      );
    });
  }

  return false;
};

/** 成员读取的根标识符是否绑定到原型持有者。 */
function isHolderMember(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }

  const root = holderRootIdentifier(node);

  if (!root) {
    return false;
  }

  const binding = scope?.getBinding(root.name);

  if (binding) {
    return context.holderAliases.has(binding);
  }

  return isUnboundAlias(root.name, context);
}

function holderRootIdentifier(node: t.Node) {
  let current = node;

  while (true) {
    if (t.isParenthesizedExpression(current)) {
      current = current.expression;

      continue;
    }

    if (t.isSequenceExpression(current)) {
      const last = current.expressions.at(-1);

      if (!last) {
        return null;
      }

      current = last;

      continue;
    }

    if (
      t.isMemberExpression(current) ||
      t.isOptionalMemberExpression(current)
    ) {
      current = current.object;

      continue;
    }

    break;
  }

  return t.isIdentifier(current) ? current : null;
}

/** `Object|Reflect.getPrototypeOf(...)`（含 Object 构造器别名）。 */
function isGetPrototypeOfCall(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) {
    return false;
  }
  const callee = unwrapValueNode(node.callee);
  if (
    !callee ||
    (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
  ) {
    return false;
  }
  if (staticMemberKey(callee) !== "getPrototypeOf") {
    return false;
  }
  const receivers = resolveBuiltinReceiverNames(callee.object, scope, context);
  return receivers.has("Object") || receivers.has("Reflect");
}
/**
 * 本地零参数函数 / IIFE 的返回值是否为原型对象：
 *
 *     function get() { return String.prototype; }
 *     var p = get();
 *
 * 只接受“最后一条语句是 return、且前面没有其它顶层 return/throw”的直线形态，
 * 避免把带复杂控制流的工厂当作纯别名。
 */
type FactoryReturnPredicate = (
  expression: t.Node,
  scope: Scope,
  seen: Set<t.Node>
) => boolean;

function isLocalFactoryReturn(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  seen: Set<t.Node>,
  predicate: FactoryReturnPredicate
) {
  if (node.arguments.length !== 0) {
    return false;
  }
  const targets = callableInfosOfExpression(
    node.callee,
    scope,
    new Set<Binding | t.Function>()
  );
  if (targets.length === 0) {
    return false;
  }
  // 优先在被调函数自身作用域内解析返回值，这样 `function get() { var p =
  // String.prototype; return p; }` 也能识别；IIFE 的节点没有作用域路径时退回调用点作用域。
  // 任一候选函数的任一可达 return 可能返回目标值时保守地视为命中。
  for (const target of targets) {
    if (seen.has(target.node)) {
      continue;
    }
    const returned = functionReturnArguments(target.node);
    if (returned.length === 0) {
      continue;
    }
    seen.add(target.node);
    if (
      returned.some(
        (expression) =>
          expression !== null &&
          predicate(expression, target.scope ?? scope, seen)
      )
    ) {
      return true;
    }
  }
  return false;
}

function isLocalFactoryReturnPrototype(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  context: PrototypeAliasContext,
  seen: Set<t.Node>
) {
  return isLocalFactoryReturn(
    node,
    scope,
    seen,
    (expression, targetScope, nextSeen) =>
      isPrototypeValue(expression, targetScope, context, nextSeen)
  );
}

function isLocalFactoryReturnHolder(
  node: t.CallExpression | t.OptionalCallExpression,
  scope: Scope,
  context: PrototypeAliasContext,
  seen: Set<t.Node>
) {
  return isLocalFactoryReturn(
    node,
    scope,
    seen,
    (expression, targetScope, nextSeen) =>
      isPrototypeHolder(expression, targetScope, context, nextSeen)
  );
}
/** 写入目标是否指向某个原型对象（直接 `X.prototype`、别名或 `__proto__` 链）。 */
function isPrototypeWriteTarget(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!node) {
    return false;
  }
  if (context.failClosed || isUnknownValueNode(node)) {
    return true;
  }
  if (isPrototypeMember(node)) {
    return true;
  }
  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);
    if (binding) {
      return context.prototypeAliases.has(binding);
    }
    return isUnboundAlias(node.name, context);
  }
  if (isHolderMember(node, scope, context)) {
    return true;
  }
  return hasProtoTail(node);
}
/** 写入目标是否指向内建原型（直接内建 `X.prototype`、内建别名或 `__proto__` 链）。 */
export function isIntrinsicPrototypeTarget(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!node) {
    return false;
  }
  if (context.failClosed || isUnknownValueNode(node)) {
    return true;
  }
  if (isIntrinsicPrototype(node, scope, context)) {
    return true;
  }
  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);
    if (binding) {
      return context.prototypeAliases.has(binding);
    }
    return isUnboundAlias(node.name, context);
  }
  if (isHolderMember(node, scope, context)) {
    return true;
  }
  return hasProtoTail(node);
}
