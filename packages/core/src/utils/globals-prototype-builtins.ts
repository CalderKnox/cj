import type { Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  isGlobalObjectExpression,
  staticMemberKey,
  unwrapValueNode,
} from "./globals-alias-sources.js";
import type { PrototypeAliasContext } from "./globals-prototypes.js";

const INTRINSIC_CONSTRUCTORS: ReadonlySet<string> = new Set([
  "Object",
  "Function",
  "Array",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Date",
  "RegExp",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "Promise",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "WeakRef",
  "FinalizationRegistry",
]);

const BUILTIN_RECEIVER_NAMES: ReadonlySet<string> = new Set([
  ...INTRINSIC_CONSTRUCTORS,
  "Reflect",
]);

/** 是否为 `X.prototype` 成员访问。 */
export function isPrototypeMember(
  node: t.Node | null | undefined
): node is t.MemberExpression | t.OptionalMemberExpression {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }
  if (!node.computed) {
    return t.isIdentifier(node.property, { name: "prototype" });
  }
  return t.isStringLiteral(node.property, { value: "prototype" });
}

/** `X.prototype` 中 X 是否可能解析为某个内建构造器。 */
export function isIntrinsicPrototype(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!isPrototypeMember(node)) {
    return false;
  }

  return resolveConstructorNames(node.object, scope, context).size > 0;
}

/** 表达式是否可能解析为内建构造器。 */
export function isIntrinsicConstructor(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  return resolveConstructorNames(node, scope, context).size > 0;
}

/** 展开括号 / 序列 / 条件 / 逻辑分支，把可能的值节点交给访问器。 */
function walkValueBranches(
  node: t.Node | null | undefined,
  visit: (node: t.Node) => void
) {
  if (!node) {
    return;
  }
  if (t.isConditionalExpression(node)) {
    walkValueBranches(node.consequent, visit);
    walkValueBranches(node.alternate, visit);
    return;
  }
  if (t.isLogicalExpression(node)) {
    walkValueBranches(node.left, visit);
    walkValueBranches(node.right, visit);
    return;
  }
  if (t.isAssignmentExpression(node) && node.operator === "=") {
    walkValueBranches(node.right, visit);
    return;
  }
  const unwrapped = unwrapValueNode(node);
  if (!unwrapped) {
    return;
  }
  if (unwrapped !== node) {
    walkValueBranches(unwrapped, visit);
    return;
  }
  visit(node);
}

/**
 * 解析表达式可能指向的内建构造器 / 静态命名空间接收者名集合。
 *
 * 直接未遮蔽全局、经 `var S = String` / `var R = Reflect` 之类传递别名
 * （含括号 / 序列 / 条件 / 逻辑表达式）、全局对象成员以及
 * `value.constructor` 派生。
 */
export function resolveBuiltinReceiverNames(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  const names = new Set<string>();
  collectBuiltinReceiverNames(node, scope, context, names);
  return names;
}

function collectBuiltinReceiverNames(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext,
  names: Set<string>
) {
  walkValueBranches(node, (current) => {
    if (t.isIdentifier(current)) {
      if (
        BUILTIN_RECEIVER_NAMES.has(current.name) &&
        !scope?.getBinding(current.name)
      ) {
        names.add(current.name);
        return;
      }
      const binding = scope?.getBinding(current.name);
      const aliases = binding
        ? context.constructorAliases.get(binding)
        : undefined;
      if (aliases) {
        for (const alias of aliases) {
          if (BUILTIN_RECEIVER_NAMES.has(alias)) {
            names.add(alias);
          }
        }
      }
      return;
    }
    if (
      !t.isMemberExpression(current) &&
      !t.isOptionalMemberExpression(current)
    ) {
      return;
    }
    const member = staticMemberKey(current);
    if (member === "constructor") {
      collectConstructorNamesOfValue(current.object, scope, context, names);
      return;
    }
    // `window.String` / `globalThis.Object` / 全局对象别名成员。
    if (
      member != null &&
      BUILTIN_RECEIVER_NAMES.has(member) &&
      isGlobalObjectExpression(current.object, scope)
    ) {
      names.add(member);
    }
  });
}

/** 解析单一内建接收者名（多分支结果为兼容旧调用方返回其一）。 */
export function resolveBuiltinReceiverName(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  return firstSetValue(resolveBuiltinReceiverNames(node, scope, context));
}

function firstSetValue<Value>(values: ReadonlySet<Value>) {
  const next = values.values().next();
  return next.done ? null : next.value;
}

/**
 * 把标识符解析为内建构造器名集合：直接未遮蔽的全局，或经 `var S = String`
 * 之类传递别名（含括号 / 序列 / 条件 / 逻辑表达式）。也识别
 * `value.constructor` 派生（`("x").constructor`、`String.prototype.constructor`）。
 */
function resolveConstructorNames(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  const names = new Set<string>();
  for (const name of resolveBuiltinReceiverNames(node, scope, context)) {
    if (INTRINSIC_CONSTRUCTORS.has(name)) {
      names.add(name);
    }
  }
  return names;
}

function constructorNameOfLiteral(node: t.Node) {
  if (t.isStringLiteral(node) || t.isTemplateLiteral(node)) {
    return "String";
  }
  if (t.isNumericLiteral(node)) {
    return "Number";
  }
  if (t.isBooleanLiteral(node)) {
    return "Boolean";
  }
  if (t.isBigIntLiteral(node)) {
    return "BigInt";
  }
  if (t.isRegExpLiteral(node)) {
    return "RegExp";
  }
  if (t.isArrayExpression(node)) {
    return "Array";
  }
  if (t.isObjectExpression(node)) {
    return "Object";
  }
  if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) {
    return "Function";
  }
  return null;
}

function collectConstructorNamesOfValue(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext,
  names: Set<string>
) {
  walkValueBranches(node, (current) => {
    const literal = constructorNameOfLiteral(current);
    if (literal) {
      names.add(literal);
      return;
    }
    // `String.prototype.constructor`：原型对象的 constructor 指回其构造器。
    if (isPrototypeMember(current)) {
      for (const name of resolveConstructorNames(
        current.object,
        scope,
        context
      )) {
        names.add(name);
      }
    }
  });
}

/** 对象属性键是否为 `prototype`。 */
export function isPrototypeKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name === "prototype";
  }
  return t.isStringLiteral(property.key) && property.key.value === "prototype";
}

/** 对象链中是否出现过 `__proto__` 成员（写入会落到某个原型对象上）。 */
export function hasProtoTail(node: t.Node) {
  let current = node;
  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    if (!current.computed) {
      if (t.isIdentifier(current.property, { name: "__proto__" })) {
        return true;
      }
    } else if (t.isStringLiteral(current.property, { value: "__proto__" })) {
      return true;
    }
    current = current.object;
  }
  return false;
}
