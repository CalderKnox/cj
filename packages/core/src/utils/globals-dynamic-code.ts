import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 未绑定全局对象属性写入的通配标记。只要出现无法静态确定键的全局对象写入
 * （`Object.defineProperty(globalThis, key, ...)`、`Object.assign(globalThis, x)`、
 * `globalThis[key] = ...` 等），就认为任意顶层 `var` / 函数声明的同名属性都可能
 * 被改写，相关折叠必须保守放弃。
 */
export const GLOBAL_MEMBER_WILDCARD = "*";

/** 原型成员通配标记；与 GLOBAL_MEMBER_WILDCARD 共享文本但语义不同。 */
export const PROTOTYPE_WILDCARD = "*";

/** 全局对象（脚本顶层 `this` 与常见宿主 / 引擎别名）。 */
const GLOBAL_OBJECT_NAMES: ReadonlySet<string> = new Set([
  "globalThis",
  "window",
  "self",
  "global",
  "frames",
  "top",
]);

/**
 * 收集可能通过全局对象改写顶层 `var` / 函数声明的成员名。
 *
 * 脚本模式下，顶层 `var` 与函数声明同时是全局对象属性，`window.a = ...`、
 * `Object.assign(globalThis, { a: ... })`、`Reflect.set(globalThis, "a", ...)`
 * 这类写入会绕过局部数据流。返回的集合用于 `isGlobalObjectAliasRisk`。
 *
 * 无法静态确定键的写入以 {@link GLOBAL_MEMBER_WILDCARD} 表示；调用方必须把它
 * 当作“任意名字都可能被改写”。这里刻意收集得比实际需要的更宽：漏折叠只是
 * 少优化，错折叠会改变可观察行为。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {Set<string>}
 */
export function collectGlobalMemberWrites(programPath: NodePath<t.Program>) {
  const names = new Set<string>();

  const addStatic = (value: string | null | undefined) => {
    if (typeof value === "string") {
      names.add(value);
    } else {
      names.add(GLOBAL_MEMBER_WILDCARD);
    }
  };

  function addMemberWriteNode(node: t.Node | null | undefined, scope: Scope) {
    if (!node) {
      return;
    }

    if (t.isAssignmentPattern(node)) {
      addMemberWriteNode(node.left, scope);

      return;
    }

    if (t.isRestElement(node)) {
      addMemberWriteNode(node.argument, scope);

      return;
    }

    if (t.isObjectPattern(node)) {
      for (const property of node.properties) {
        addMemberWriteNode(
          t.isRestElement(property) ? property.argument : property.value,
          scope
        );
      }

      return;
    }

    if (t.isArrayPattern(node)) {
      for (const element of node.elements) {
        addMemberWriteNode(element, scope);
      }

      return;
    }

    if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
      return;
    }

    const chain = staticMemberChain(node);

    // 全局对象上的写链（`globalThis.P.m = ...`）必须记录链上所有名字，
    // 否则只记录叶子 `m` 会漏掉顶层绑定 `P` 被改写。
    if (isGlobalObjectExpression(chain.root, scope)) {
      if (chain.wildcard) {
        names.add(GLOBAL_MEMBER_WILDCARD);
      }

      for (const key of chain.keys) {
        names.add(key);
      }

      return;
    }

    if (!node.computed && node.property?.type === "Identifier") {
      names.add(node.property.name);

      return;
    }

    if (node.computed && node.property?.type === "StringLiteral") {
      names.add(node.property.value);

      return;
    }

    // 计算键无法静态确定：只有接收者是全局对象时才会命中顶层绑定。
    if (node.computed && isGlobalObjectExpression(node.object, scope)) {
      names.add(GLOBAL_MEMBER_WILDCARD);
    }
  }

  const addMemberWrite = (path: NodePath<t.Node | null> | null | undefined) => {
    if (!path?.node) {
      return;
    }

    addMemberWriteNode(path.node, path.scope);
  };

  const addSourceKeys = (
    argumentPath: NodePath<t.Node | null> | null | undefined
  ) => {
    if (!argumentPath?.node) {
      names.add(GLOBAL_MEMBER_WILDCARD);

      return;
    }

    if (!argumentPath.isObjectExpression()) {
      names.add(GLOBAL_MEMBER_WILDCARD);

      return;
    }

    for (const propertyPath of argumentPath.get("properties")) {
      const key = staticObjectPropertyName(propertyPath.node);

      if (key == null) {
        names.add(GLOBAL_MEMBER_WILDCARD);

        return;
      }

      names.add(key);
    }
  };

  programPath.traverse({
    AssignmentExpression(path) {
      addMemberWrite(path.get("left"));
    },
    UpdateExpression(path) {
      addMemberWrite(path.get("argument"));
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        addMemberWrite(path.get("argument"));
      }
    },
    ForInStatement(path) {
      addMemberWrite(path.get("left"));
    },
    ForOfStatement(path) {
      addMemberWrite(path.get("left"));
    },
    "CallExpression|OptionalCallExpression"(path) {
      const { callee } = path.node;

      if (
        callee?.type !== "MemberExpression" &&
        callee?.type !== "OptionalMemberExpression"
      ) {
        return;
      }

      const method = staticMemberName(callee);

      if (method == null) {
        return;
      }

      const args = path.get("arguments");

      // Object.prototype.__defineGetter__ / __defineSetter__(key, fn):
      // 第一个实参是被定义 / 改写的成员键，动态键保守地记为通配。
      if (method === "__defineGetter__" || method === "__defineSetter__") {
        addMemberWriteNode(callee.object, path.scope);
        addStatic(staticStringValue(args[0]?.node));

        return;
      }

      // Object.defineProperty / Reflect.defineProperty / Reflect.set:
      // 第二个实参是成员键；target 本身若是全局对象上的成员链，链上名字也
      // 可能指向顶层绑定（`Object.defineProperty(globalThis.P, "m", ...)`）。
      if (method === "defineProperty" || method === "set") {
        addMemberWrite(args[0]);
        addStatic(staticStringValue(args[1]?.node));

        return;
      }

      // Object.defineProperties(target, descriptors): descriptors 的属性名。
      if (method === "defineProperties") {
        addMemberWrite(args[0]);
        addSourceKeys(args[1]);

        return;
      }

      // Object.assign(target, ...sources): 每个 source 的属性名。
      if (method === "assign") {
        addMemberWrite(args[0]);

        for (const source of args.slice(1)) {
          addSourceKeys(source);
        }

        return;
      }

      // Reflect.setPrototypeOf(target, proto): proto 的属性会成为 target 的继承成员。
      if (method === "setPrototypeOf") {
        addMemberWrite(args[0]);

        const proto = args[1]?.node;

        if (proto?.type === "NullLiteral") {
          return;
        }

        addSourceKeys(args[1]);
      }
    },
  });

  return names;
}

/** callee 是否可能动态执行代码（eval / Function 及其间接形式）。 */
export function isDynamicCallee(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined
) {
  if (!node) {
    return false;
  }

  if (node.type === "Identifier") {
    return (
      (node.name === "eval" || node.name === "Function") &&
      !scope?.getBinding(node.name)
    );
  }

  if (node.type === "ParenthesizedExpression") {
    return isDynamicCallee(node.expression, scope);
  }

  if (node.type === "SequenceExpression") {
    return isDynamicCallee(node.expressions.at(-1), scope);
  }

  if (
    node.type === "MemberExpression" ||
    node.type === "OptionalMemberExpression"
  ) {
    const name = staticMemberName(node);

    if (name === "constructor") {
      // `[].constructor.constructor("code")()` 一类 Function 构造链。
      return true;
    }

    if (name === "eval" || name === "Function") {
      return isGlobalObjectExpression(node.object, scope);
    }

    // 计算键的全局分派（`globalThis[key]("code")`）无法静态排除
    // eval / Function；按间接动态代码保守处理。
    return node.computed && isGlobalObjectExpression(node.object, scope);
  }

  return false;
}

/** 表达式是否指向全局对象（脚本顶层 this、未遮蔽的全局别名或局部稳定别名）。 */
export function isGlobalObjectExpression(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined
) {
  return isGlobalObjectExpressionNode(node, scope, new Set<Binding>());
}

function isGlobalObjectExpressionNode(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen: Set<Binding>
) {
  let current = node;

  while (current) {
    if (t.isParenthesizedExpression(current)) {
      current = current.expression;

      continue;
    }

    if (t.isSequenceExpression(current)) {
      current = current.expressions.at(-1);

      continue;
    }

    break;
  }

  if (!current) {
    return false;
  }

  if (t.isThisExpression(current)) {
    return true;
  }

  if (!t.isIdentifier(current)) {
    return false;
  }

  const binding = scope?.getBinding(current.name);

  if (GLOBAL_OBJECT_NAMES.has(current.name) && !binding) {
    return true;
  }

  if (!binding || seen.has(binding)) {
    return false;
  }

  return bindingHoldsGlobalObject(binding, seen);
}

/**
 * `const g = globalThis` / `var g; g = globalThis` 这类稳定别名同样指向全局对象；
 * 任何一次赋值可能写入全局对象时即保守认定为全局别名。
 */
function bindingHoldsGlobalObject(binding: Binding, seen: Set<Binding>) {
  seen.add(binding);

  if (binding.path.isVariableDeclarator()) {
    const { init } = binding.path.node;

    if (init && isGlobalObjectExpressionNode(init, binding.path.scope, seen)) {
      return true;
    }
  }

  for (const violation of binding.constantViolations) {
    if (
      violation.isAssignmentExpression() &&
      violation.node.operator === "=" &&
      t.isIdentifier(violation.node.left, { name: binding.identifier.name }) &&
      isGlobalObjectExpressionNode(violation.node.right, violation.scope, seen)
    ) {
      return true;
    }
  }

  return false;
}

function staticObjectPropertyName(property: t.Node | null | undefined) {
  if (!property || property.type !== "ObjectProperty") {
    return null;
  }

  const { key, computed } = property;

  if (!computed) {
    if (key.type === "Identifier") {
      return key.name;
    }

    if (key.type === "StringLiteral") {
      return key.value;
    }

    if (key.type === "NumericLiteral" || key.type === "BigIntLiteral") {
      return String(key.value);
    }

    return null;
  }

  if (key.type === "StringLiteral") {
    return key.value;
  }

  if (key.type === "NumericLiteral") {
    return String(key.value);
  }

  return null;
}

function staticStringValue(node: t.Node | null | undefined) {
  if (node?.type === "StringLiteral") {
    return node.value;
  }

  if (node?.type === "NumericLiteral") {
    return String(node.value);
  }

  return null;
}

/** 静态成员链的键序列；遇到计算键返回 wildcard。 */
interface StaticMemberChain {
  readonly root: t.Node;
  readonly keys: string[];
  readonly wildcard: boolean;
}

type StaticMemberChainOf = (node: t.Node) => StaticMemberChain;

const staticMemberChain: StaticMemberChainOf = (node) => {
  const keys: string[] = [];
  let wildcard = false;
  let current = node;

  while (true) {
    if (t.isParenthesizedExpression(current)) {
      current = current.expression;

      continue;
    }

    if (t.isSequenceExpression(current)) {
      const last = current.expressions.at(-1);

      if (!last) {
        break;
      }

      current = last;

      continue;
    }

    if (
      !t.isMemberExpression(current) &&
      !t.isOptionalMemberExpression(current)
    ) {
      break;
    }

    const key = staticMemberKey(current);

    if (key == null) {
      wildcard = true;
      current = current.object;

      continue;
    }

    keys.unshift(key);
    current = current.object;
  }

  return { root: current, keys, wildcard };
};

function staticMemberKey(
  node: t.MemberExpression | t.OptionalMemberExpression
) {
  if (!node.computed && node.property?.type === "Identifier") {
    return node.property.name;
  }

  if (node.computed && node.property?.type === "StringLiteral") {
    return node.property.value;
  }

  if (node.computed && node.property?.type === "NumericLiteral") {
    return String(node.property.value);
  }

  return null;
}

/** 取 MemberExpression 的静态属性名；计算键非字符串字面量时返回 null。 */
export function staticMemberName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property) ? node.property.name : null;
  }

  return t.isStringLiteral(node.property) ? node.property.value : null;
}

/**
 * 记录一次原型成员写入：静态键进入命名集合，无法静态确定时使用通配标记。
 *
 * @param {Set<string>} prototypeTainted
 * @param {object | null | undefined} keyNode
 */
export function addPrototypeName(
  prototypeTainted: Set<string>,
  keyNode: t.Node | null | undefined
) {
  if (
    t.isStringLiteral(keyNode) ||
    t.isNumericLiteral(keyNode) ||
    t.isBigIntLiteral(keyNode)
  ) {
    prototypeTainted.add(String(keyNode.value));

    return;
  }

  prototypeTainted.add(PROTOTYPE_WILDCARD);
}

/**
 * 判断调用是否是一次针对原型对象的 `Reflect.set` / `Reflect.defineProperty`。
 *
 * `isPrototype` 由调用方注入（`globals.js` 的 `isPrototypeValue`），避免
 * `globals.js` 与 `globals-dynamic-code.js` 互相导入形成循环。
 *
 * @param {object} callee
 * @param {object[]} args
 * @param {object} scope
 * @param {(node: object) => boolean} isPrototype
 * @returns {boolean}
 */
export function isReflectPrototypeWrite(
  callee: t.Node,
  args: readonly t.Node[],
  scope: Scope,
  isPrototype: (node: t.Node | null | undefined) => boolean
) {
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return false;
  }

  const method = staticMemberName(callee);

  if (method !== "defineProperty" && method !== "set") {
    return false;
  }

  if (!t.isIdentifier(callee.object, { name: "Reflect" })) {
    return false;
  }

  if (scope.getBinding("Reflect")) {
    return false;
  }

  return Boolean(isPrototype(args[0]));
}

/**
 * 描述符对象是否只包含可被指纹观测的可枚举数据属性。
 *
 * `Object.defineProperty` 缺省 `enumerable: false`，而指纹只暴露部分自有属性
 * 的值与 accessor 存在性；非枚举或 accessor 描述符都可能写入指纹看不到的
 * 通道。
 *
 * @param {object | null | undefined} node
 * @param {object} scope
 * @returns {boolean}
 */
export function descriptorIsObservable(
  node: t.Node | null | undefined,
  scope: Scope
) {
  const object = staticDescriptorObject(node, scope);

  if (!object) {
    return false;
  }

  let enumerable = false;

  for (const property of object.properties) {
    if (!t.isObjectProperty(property)) {
      return false;
    }

    const key = staticObjectKey(property);

    if (key == null || key === "get" || key === "set") {
      return false;
    }

    if (key === "enumerable") {
      if (!t.isBooleanLiteral(property.value, { value: true })) {
        return false;
      }

      enumerable = true;
    }
  }

  return enumerable;
}

/**
 * 描述符表（`Object.defineProperties` 第二实参）是否含不可观测描述符。
 *
 * @param {object | null | undefined} node
 * @param {object} scope
 * @returns {boolean}
 */
export function descriptorsHaveUnobservable(
  node: t.Node | null | undefined,
  scope: Scope
) {
  const object = staticDescriptorObject(node, scope);

  if (!object) {
    return true;
  }

  return object.properties.some((property) => {
    if (!t.isObjectProperty(property)) {
      return true;
    }

    return !descriptorIsObservable(property.value, scope);
  });
}

/**
 * 解析对象字面量或其未重绑定的静态别名；用于描述符参数。
 *
 * @param {object | null | undefined} node
 * @param {object} scope
 * @returns {object | null}
 */
export function staticDescriptorObject(
  node: t.Node | null | undefined,
  scope: Scope
) {
  if (t.isObjectExpression(node)) {
    return node;
  }

  if (!t.isIdentifier(node)) {
    return null;
  }

  const binding = scope.getBinding(node.name);

  if (
    !binding?.path.isVariableDeclarator() ||
    binding.constantViolations.length > 0
  ) {
    return null;
  }

  const { init } = binding.path.node;

  return t.isObjectExpression(init) ? init : null;
}

/**
 * 对象属性键的静态字符串形式；无法静态确定时返回 null。
 *
 * @param {object} property
 * @returns {string | null}
 */
export function staticObjectKey(property: t.ObjectProperty) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name;
  }

  if (t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  if (t.isNumericLiteral(property.key)) {
    return String(property.key.value);
  }

  return null;
}
