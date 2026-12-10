import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { staticMemberName } from "./globals-dynamic-code.js";

/** Static aliases that may denote an intrinsic constructor or prototype. */
export interface PrototypeAliasContext {
  readonly prototypeAliases: Set<Binding>;
  readonly constructorAliases: Map<Binding, string>;
  readonly holderAliases: Set<Binding>;
}

interface CallableInfo {
  readonly node: t.Function;
  readonly scope: Scope | null;
}

/** 原型被整体改写时，可能影响本 pass 折叠判定的内建构造器。 */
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
  };

  // 传递别名需要多轮；别名链深度在实践中很小，设置上限避免病态输入。
  for (let pass = 0; pass < 8; pass++) {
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

          return;
        }

        // `var { p } = { p: String.prototype }` / `var [p] = [String.prototype]`：
        // 从含有原型的字面量 / 持有者解构时，无法确认哪个绑定拿到原型，保守地
        // 把该模式中的全部绑定都视为原型别名。
        if (
          isPrototypeValue(init, path.scope, context) ||
          isPrototypeHolder(init, path.scope, context)
        ) {
          collectPatternPrototypeBindings(id, path.scope, context, onChange);
        }
      },

      AssignmentExpression(path) {
        const { left, right, operator } = path.node;

        if (operator !== "=") {
          return;
        }

        if (t.isIdentifier(left)) {
          addAliasBinding(path.scope, left.name, right, context, onChange);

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

          return;
        }

        if (
          isPrototypeValue(right, path.scope, context) ||
          isPrototypeHolder(right, path.scope, context)
        ) {
          collectPatternPrototypeBindings(left, path.scope, context, onChange);
        }
      },
    });

    if (!changed) {
      break;
    }
  }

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

  const constructorName = resolveConstructorName(init, scope, context);

  if (
    constructorName != null &&
    context.constructorAliases.get(binding) !== constructorName
  ) {
    context.constructorAliases.set(binding, constructorName);
    changed = true;
  }

  if (changed) {
    onChange();
  }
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

    if (!t.isIdentifier(property.value)) {
      continue;
    }

    const binding = scope.getBinding(property.value.name);

    if (binding && !context.prototypeAliases.has(binding)) {
      context.prototypeAliases.add(binding);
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

    if (binding && !context.prototypeAliases.has(binding)) {
      context.prototypeAliases.add(binding);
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

/** 初始化 / 赋值表达式是否静态指向某个原型对象（直接、别名或 `__proto__` 链）。 */
export function isPrototypeValue(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext,
  seen: Set<t.Node> = new Set<t.Node>()
) {
  if (!node) {
    return false;
  }

  if (isIntrinsicPrototype(node, scope, context)) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    return Boolean(binding && context.prototypeAliases.has(binding));
  }

  if (t.isParenthesizedExpression(node)) {
    return isPrototypeValue(node.expression, scope, context, seen);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return isPrototypeValue(node.expressions.at(-1), scope, context, seen);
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
    t.isCallExpression(node) &&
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
type IsPrototypeHolder = (
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) => boolean;

const isPrototypeHolder: IsPrototypeHolder = (node, scope, context) => {
  if (!node) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isPrototypeHolder(node.expression, scope, context);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return isPrototypeHolder(node.expressions.at(-1), scope, context);
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    return Boolean(binding && context.holderAliases.has(binding));
  }

  if (t.isObjectExpression(node)) {
    return node.properties.some(
      (property) =>
        t.isObjectProperty(property) &&
        (isPrototypeValue(property.value, scope, context) ||
          isPrototypeHolder(property.value, scope, context))
    );
  }

  if (t.isArrayExpression(node)) {
    return node.elements.some(
      (element) =>
        element != null &&
        !t.isSpreadElement(element) &&
        (isPrototypeValue(element, scope, context) ||
          isPrototypeHolder(element, scope, context))
    );
  }

  return false;
};

/** 成员读取的根标识符是否绑定到原型持有者。 */
function isHolderMember(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  const root = holderRootIdentifier(node);

  if (!root) {
    return false;
  }

  const binding = scope?.getBinding(root.name);

  return Boolean(binding && context.holderAliases.has(binding));
}

function holderRootIdentifier(node: t.Node) {
  let current = node;

  while (
    t.isMemberExpression(current) ||
    t.isParenthesizedExpression(current)
  ) {
    current = t.isParenthesizedExpression(current)
      ? current.expression
      : current.object;
  }

  return t.isIdentifier(current) ? current : null;
}

/** `Object|Reflect.getPrototypeOf(...)`（含 Object 构造器别名）。 */
function isGetPrototypeOfCall(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!t.isCallExpression(node)) {
    return false;
  }

  if (
    !t.isMemberExpression(node.callee) &&
    !t.isOptionalMemberExpression(node.callee)
  ) {
    return false;
  }

  if (staticMemberName(node.callee) !== "getPrototypeOf") {
    return false;
  }

  const receiver = node.callee.object;

  if (resolveConstructorName(receiver, scope, context) === "Object") {
    return true;
  }

  return (
    t.isIdentifier(receiver, { name: "Reflect" }) &&
    !scope?.getBinding("Reflect")
  );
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
function isLocalFactoryReturnPrototype(
  node: t.CallExpression,
  scope: Scope,
  context: PrototypeAliasContext,
  seen: Set<t.Node>
) {
  if (!t.isCallExpression(node) || node.arguments.length !== 0) {
    return false;
  }

  const target = resolveCallableInfo(node, scope);

  if (!target || target.node.params.length !== 0) {
    return false;
  }

  if (seen.has(target.node)) {
    return false;
  }

  const returned = singleReturnExpression(target.node);

  if (!returned) {
    return false;
  }

  seen.add(target.node);

  // 优先在被调函数自身作用域内解析返回值，这样 `function get() { var p =
  // String.prototype; return p; }` 也能识别；IIFE 的节点没有作用域路径时退回调用点作用域。
  return isPrototypeValue(returned, target.scope ?? scope, context, seen);
}

function singleReturnExpression(functionNode: t.Function) {
  const { body } = functionNode;

  if (t.isExpression(body)) {
    return body;
  }

  if (!t.isBlockStatement(body) || body.body.length === 0) {
    return null;
  }

  const last = body.body.at(-1);

  if (!t.isReturnStatement(last)) {
    return null;
  }

  // 允许 `var inner = String.prototype; return inner;` 这类直线语句体；
  // 顶层还有其它 return / throw 时无法确定实际返回哪一条，放弃解析。
  const earlier = body.body.slice(0, -1);

  if (
    earlier.some(
      (statement) =>
        t.isReturnStatement(statement) || t.isThrowStatement(statement)
    )
  ) {
    return null;
  }

  return last.argument;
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

  if (isPrototypeMember(node)) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    return Boolean(binding && context.prototypeAliases.has(binding));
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

  if (isIntrinsicPrototype(node, scope, context)) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    return Boolean(binding && context.prototypeAliases.has(binding));
  }

  if (isHolderMember(node, scope, context)) {
    return true;
  }

  return hasProtoTail(node);
}

function isPrototypeMember(
  node: t.Node | null | undefined
): node is t.MemberExpression {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property, { name: "prototype" });
  }

  return t.isStringLiteral(node.property, { value: "prototype" });
}

/** `X.prototype` 中 X 是否解析为某个未被遮蔽 / 别名化的内建构造器。 */
function isIntrinsicPrototype(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  if (!isPrototypeMember(node)) {
    return false;
  }

  return resolveConstructorName(node.object, scope, context) != null;
}

function isIntrinsicConstructor(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) {
  return resolveConstructorName(node, scope, context) != null;
}

/**
 * 把标识符解析为内建构造器名：直接未遮蔽的全局，或经 `var S = String`
 * 之类传递别名（含括号 / 序列表达式）。也识别 `value.constructor`
 * 派生（`("x").constructor`、`String.prototype.constructor`）。
 */
function resolveConstructorName(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
): string | null {
  if (!node) {
    return null;
  }

  if (t.isParenthesizedExpression(node)) {
    return resolveConstructorName(node.expression, scope, context);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return resolveConstructorName(node.expressions.at(-1), scope, context);
  }

  if (t.isIdentifier(node)) {
    if (
      INTRINSIC_CONSTRUCTORS.has(node.name) &&
      !scope?.getBinding(node.name)
    ) {
      return node.name;
    }

    const binding = scope?.getBinding(node.name);

    return binding ? (context.constructorAliases.get(binding) ?? null) : null;
  }

  if (t.isMemberExpression(node) && staticMemberName(node) === "constructor") {
    return resolveConstructorOfValue(node.object, scope, context);
  }

  return null;
}

/** `value.constructor` 中 value 对应的内建构造器名。 */
type ResolveConstructorOfValue = (
  node: t.Node,
  scope: Scope | null | undefined,
  context: PrototypeAliasContext
) => string | null;

const resolveConstructorOfValue: ResolveConstructorOfValue = (
  node,
  scope,
  context
) => {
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

  // `String.prototype.constructor`：原型对象的 constructor 指回其构造器。
  if (isPrototypeMember(node)) {
    return resolveConstructorName(node.object, scope, context);
  }

  return null;
};

/**
 * 调用目标解析为本地函数声明 / 函数表达式 / 箭头函数（含 IIFE，以及
 * `var f; f = function () {}` 这类由赋值引入的实现），并尽量带回函数自身作用域。
 */
type ResolveCallableInfo = (
  callNode: t.CallExpression,
  scope: Scope | null | undefined
) => CallableInfo | null;

const resolveCallableInfo: ResolveCallableInfo = (callNode, scope) => {
  const { callee } = callNode;

  if (isFunctionNode(callee)) {
    return { node: callee, scope: null };
  }

  if (!t.isIdentifier(callee)) {
    return null;
  }

  const binding = scope?.getBinding(callee.name);

  if (!binding) {
    return null;
  }

  return resolveFunctionBindingInfo(binding);
};

type ResolveFunctionBindingInfo = (binding: Binding) => CallableInfo | null;

const resolveFunctionBindingInfo: ResolveFunctionBindingInfo = (binding) => {
  const bindingPath = binding.path;

  if (bindingPath.isFunctionDeclaration()) {
    return { node: bindingPath.node, scope: bindingPath.scope };
  }

  if (bindingPath.isVariableDeclarator()) {
    const { init } = bindingPath.node;

    if (isFunctionNode(init)) {
      return { node: init, scope: bindingPath.get("init").scope };
    }

    // `var f; f = function () {}`：沿常量违规赋值解析最终实现。
    for (const violation of binding.constantViolations) {
      if (!violation.isAssignmentExpression()) {
        continue;
      }

      const { left, right, operator } = violation.node;

      if (
        operator !== "=" ||
        !t.isIdentifier(left, { name: binding.identifier.name })
      ) {
        continue;
      }

      if (isFunctionNode(right)) {
        return { node: right, scope: violation.get("right").scope };
      }
    }
  }

  return null;
};

function isFunctionNode(
  node: t.Node | null | undefined
): node is t.FunctionExpression | t.ArrowFunctionExpression {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

function isPrototypeKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name === "prototype";
  }

  return t.isStringLiteral(property.key) && property.key.value === "prototype";
}

/** 对象链中是否出现过 `__proto__` 成员（写入会落到某个原型对象上）。 */
function hasProtoTail(node: t.Node) {
  let current = node;

  while (t.isMemberExpression(current)) {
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
