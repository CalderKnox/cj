import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  GLOBAL_MEMBER_WILDCARD,
  isDynamicCallee,
  isGlobalObjectExpression,
  staticMemberName,
} from "./globals-dynamic-code.js";
import { PURE_STRING_METHOD_NAME_SET } from "./string-method-names.js";

export { collectGlobalMemberWrites, GLOBAL_MEMBER_WILDCARD };

/**
 * 计算型属性名无法静态确定时的通配标记。只要某个原型成员以未知键写入
 * （`String.prototype[key] = ...` / `Object.defineProperty(String.prototype, key, ...)`），
 * 就把它加入 `prototypeTainted`，让所有基于原型成员名的折叠判定保守失效。
 */
export const PROTOTYPE_WILDCARD = "*";

/**
 * 方法名是否可能已被原型改写。
 *
 * 精确键（`String.prototype.slice = ...` 或 `X.prototype["slice"] = ...`）
 * 按名匹配；无法静态确定键的写入记录为 `PROTOTYPE_WILDCARD`，此时任何
 * 成员名都必须视为可能被改写。所有消费 `prototypeTainted` 的折叠 / 沙箱
 * 判定都应通过本函数，避免各自实现而漏掉通配标记。
 */
export function isPrototypeTainted(taint, key) {
  const tainted = taint?.prototypeTainted;

  if (!tainted) {
    return false;
  }

  return tainted.has(key) || tainted.has(PROTOTYPE_WILDCARD);
}

/** 原型被整体改写时，可能影响本 pass 折叠判定的内建构造器。 */
const INTRINSIC_CONSTRUCTORS = new Set([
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

/** 只有未绑定的 `Object` / `Reflect` 才是内建静态方法的接收者。 */
const OBJECT_RECEIVER_NAMES = new Set(["Object"]);
const OBJECT_OR_REFLECT_RECEIVER_NAMES = new Set(["Object", "Reflect"]);

function isBuiltinReceiver(node, scope, names) {
  return Boolean(
    t.isIdentifier(node) && names.has(node.name) && !scope.getBinding(node.name)
  );
}

/**
 * 扫描程序中可能改写“全局函数 / 内建原型”的静态证据。
 *
 * 例如 `atob = ...`、`window.atob = ...`、`String.fromCharCode = ...`、
 * `Array.prototype.push = ...`，以及直接 eval（可能动态创建同名绑定）。
 *
 * 返回：
 * - tainted: 所有被赋值的标识符 / 成员名（用于拒绝直接改写全局的调用）；
 * - prototypeTainted: 明确改写 `X.prototype.<name>` 的方法名（用于判断本地
 *   值上的方法调用是否可能受原型污染影响）；未知键写入时包含
 *   `PROTOTYPE_WILDCARD`；
 * - hasDirectEval: 是否存在直接 eval；
 * - hasDynamicCode: 是否存在 eval / Function 动态代码入口（含间接形式）；
 * - hasWith: 是否存在 `with`（会重定向标识符解析）；
 * - unobservableWrites: 封闭运行时指纹看不到的写入位置（`node.start`）：原型
 *   命名空间写、非枚举 / accessor 描述符、原型链替换。验证驱动的删除 / 桩化
 *   必须据此做静态拒绝。
 */
export function collectGlobalTaint(programPath) {
  const tainted = new Set();
  const prototypeTainted = new Set();
  const unobservableWrites = [];
  const aliases = collectPrototypeAliases(programPath);
  let hasDirectEval = false;
  let hasDynamicCode = false;
  let hasWith = false;

  programPath.traverse({
    WithStatement() {
      hasWith = true;
    },
    ReferencedIdentifier(path) {
      const { name } = path.node;

      // eval / Function 的任何未绑定参考都可能被用于动态执行。这里只标记
      // hasDynamicCode，避免把普通 `Function.prototype` 等引用误当成直接
      // eval 而关闭无关的语句变换。
      if (
        (name === "eval" || name === "Function") &&
        !path.scope.getBinding(name)
      ) {
        hasDynamicCode = true;
      }
    },
    MemberExpression(path) {
      const name = staticMemberName(path.node);

      if (
        (name === "eval" || name === "Function") &&
        isGlobalObjectExpression(path.node.object, path.scope)
      ) {
        hasDynamicCode = true;
      }
    },
    NewExpression(path) {
      if (isDynamicCallee(path.node.callee, path.scope)) {
        hasDynamicCode = true;
      }
    },
    OptionalCallExpression(path) {
      if (isDynamicCallee(path.node.callee, path.scope)) {
        hasDynamicCode = true;
      }
    },
    AssignmentExpression(path) {
      addAssignmentTarget(
        path.node.left,
        tainted,
        prototypeTainted,
        unobservableWrites,
        path.scope,
        aliases
      );
    },
    UpdateExpression(path) {
      addAssignmentTarget(
        path.node.argument,
        tainted,
        prototypeTainted,
        unobservableWrites,
        path.scope,
        aliases
      );
    },
    ForInStatement(path) {
      addAssignmentTarget(
        path.node.left,
        tainted,
        prototypeTainted,
        unobservableWrites,
        path.scope,
        aliases
      );
    },
    ForOfStatement(path) {
      addAssignmentTarget(
        path.node.left,
        tainted,
        prototypeTainted,
        unobservableWrites,
        path.scope,
        aliases
      );
    },
    UnaryExpression(path) {
      // 原型成员删除也是写入，但不进入命名的 `tainted` 集合。
      if (path.node.operator === "delete") {
        addAssignmentTarget(
          path.node.argument,
          new Set(),
          prototypeTainted,
          unobservableWrites,
          path.scope,
          aliases
        );
      }
    },
    ObjectExpression(path) {
      if (
        path.node.properties.some(
          (property) =>
            t.isObjectProperty(property) &&
            !property.computed &&
            staticObjectKey(property) === "__proto__"
        )
      ) {
        unobservableWrites.push(path.node.start);
      }
    },
    CallExpression(path) {
      const { callee, arguments: args } = path.node;

      if (
        t.isIdentifier(callee, { name: "eval" }) &&
        !path.scope.getBinding("eval")
      ) {
        hasDirectEval = true;
      }

      if (isDynamicCallee(callee, path.scope)) {
        hasDynamicCode = true;
      }

      // 把原型对象作为实参传递在真实 bundle 中很罕见；无法追踪被调函数如何
      // 使用它时，保守地把整个原型命名空间标记为不确定。这条规则覆盖了
      // 参数写入、成员调用、多级包装以及先声明后赋值的被调函数。
      if (
        args.some(
          (argument) =>
            !t.isSpreadElement(argument) &&
            isPrototypeValue(argument, path.scope, aliases)
        )
      ) {
        prototypeTainted.add(PROTOTYPE_WILDCARD);
        unobservableWrites.push(path.node.start);
      }

      const method = staticMemberName(callee);

      if (method == null) {
        return;
      }

      if (method === "defineProperty") {
        if (
          !isBuiltinReceiver(callee.object, path.scope, OBJECT_RECEIVER_NAMES)
        ) {
          return;
        }

        // Object.defineProperty(target, "atob", ...)
        const target = args[0];
        const keyNode = args[1];

        const targetIsPrototype = isPrototypeWriteTarget(
          target,
          path.scope,
          aliases
        );

        if (t.isStringLiteral(keyNode)) {
          tainted.add(keyNode.value);

          // 只有目标可解析为原型对象时才污染方法名。目标无关时写入只影响
          // 该对象本身；原型实参经由调用边界传入的情况由上面的实参规则覆盖。
          if (targetIsPrototype) {
            prototypeTainted.add(keyNode.value);
          }
        } else if (targetIsPrototype) {
          // 计算键无法确定改写了哪个成员：保守地污染整个原型命名空间。
          prototypeTainted.add(PROTOTYPE_WILDCARD);
        }

        // 非枚举 / accessor / 符号键描述符写入指纹看不到的通道。
        const staticKey =
          t.isStringLiteral(keyNode) || t.isNumericLiteral(keyNode);

        if (
          targetIsPrototype ||
          !staticKey ||
          !descriptorIsObservable(args[2], path.scope)
        ) {
          unobservableWrites.push(path.node.start);
        }

        return;
      }

      // String.prototype.__defineGetter__("slice", fn) / __defineSetter__
      if (method === "__defineGetter__" || method === "__defineSetter__") {
        const target = callee.object;
        const keyNode = args[0];

        const targetIsPrototype = isPrototypeWriteTarget(
          target,
          path.scope,
          aliases
        );

        if (t.isStringLiteral(keyNode)) {
          if (
            targetIsPrototype ||
            PURE_STRING_METHOD_NAME_SET.has(keyNode.value)
          ) {
            prototypeTainted.add(keyNode.value);
          }
        } else if (targetIsPrototype) {
          prototypeTainted.add(PROTOTYPE_WILDCARD);
        }

        // accessor 定义对指纹不透明：任何目标上的 getter / setter 都不可观测。
        unobservableWrites.push(path.node.start);

        return;
      }

      // Object.defineProperties / Object.assign / Object.setPrototypeOf 可以把
      // 任意方法整体挂到内建原型上（含访问器与原型链替换）。
      if (
        method === "defineProperties" ||
        method === "assign" ||
        method === "setPrototypeOf"
      ) {
        const receiverNames =
          method === "setPrototypeOf"
            ? OBJECT_OR_REFLECT_RECEIVER_NAMES
            : OBJECT_RECEIVER_NAMES;

        if (!isBuiltinReceiver(callee.object, path.scope, receiverNames)) {
          return;
        }

        if (isIntrinsicPrototypeTarget(args[0], path.scope, aliases)) {
          prototypeTainted.add(PROTOTYPE_WILDCARD);
          unobservableWrites.push(path.node.start);
        }

        // 原型链替换对指纹不透明；描述符表里的非枚举 / accessor 同理。
        if (
          method === "setPrototypeOf" ||
          (method === "defineProperties" &&
            descriptorsHaveUnobservable(args[1], path.scope))
        ) {
          unobservableWrites.push(path.node.start);
        }
      }
    },
  });

  return {
    tainted,
    prototypeTainted,
    unobservableWrites,
    hasDirectEval,
    hasDynamicCode,
    hasWith,
  };
}

/**
 * 直接 `eval` / `with` 会使标识符解析动态化；返回首个原因码或 `null`。
 *
 * 结构变换与验证驱动删除共用这一判定，避免多处实现漂移。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {"direct-eval" | "with-statement" | null}
 */
export function dynamicScopeReason(programPath) {
  const { hasDirectEval, hasWith } = collectGlobalTaint(programPath);

  if (hasDirectEval) {
    return "direct-eval";
  }

  if (hasWith) {
    return "with-statement";
  }

  return null;
}

/**
 * 判断一个读取点是否可能被“通过全局对象”的成员写改写。
 *
 * 只对脚本模式（非 ESM）的 Program 作用域 `var` / 函数声明（hoisted）生效：
 * 模块作用域的绑定不是全局对象属性。命中后所有消费方都必须放弃折叠 / 执行。
 *
 * @param {import("@babel/traverse").NodePath} readPath
 * @param {Set<string>} memberWrites {@link collectGlobalMemberWrites} 的结果
 * @returns {boolean}
 */
export function isGlobalObjectAliasRisk(readPath, memberWrites) {
  if (!readPath?.isIdentifier?.()) {
    return false;
  }

  if (!memberWrites?.size) {
    return false;
  }

  const { name } = readPath.node;

  if (!memberWrites.has(name) && !memberWrites.has(GLOBAL_MEMBER_WILDCARD)) {
    return false;
  }

  const program = readPath.findParent((path) => path.isProgram?.());

  if (!program || program.node.sourceType === "module") {
    return false;
  }

  const binding = readPath.scope.getBinding(name);

  if (!binding) {
    return false;
  }

  if (!binding.scope?.path?.isProgram?.()) {
    return false;
  }

  return binding.kind === "var" || binding.kind === "hoisted";
}

/** 该标识符是否是当前作用域中未被遮蔽 / 未被改写的全局。 */
export function isUnshadowedGlobal(path, name, taint) {
  if (taint.hasDirectEval) {
    return false;
  }

  if (taint.tainted.has(name)) {
    return false;
  }

  if (path.scope.getBinding(name)) {
    return false;
  }

  if (path.findParent((ancestor) => ancestor.isWithStatement())) {
    return false;
  }

  return true;
}

function addAssignmentTarget(
  node,
  tainted,
  prototypeTainted,
  unobservableWrites,
  scope,
  aliases
) {
  if (t.isIdentifier(node)) {
    tainted.add(node.name);

    return;
  }

  if (!t.isMemberExpression(node)) {
    return;
  }

  let name = null;

  if (!node.computed && t.isIdentifier(node.property)) {
    name = node.property.name;
  } else if (node.computed && t.isStringLiteral(node.property)) {
    name = node.property.value;
  }

  const targetIsPrototype = isPrototypeWriteTarget(node.object, scope, aliases);

  if (name == null) {
    // 计算键无法静态确定：若写入目标是原型对象（直接 / 别名 / __proto__ 链），
    // 无法知道被改写的方法名，保守地污染整个原型命名空间。
    if (targetIsPrototype) {
      prototypeTainted.add(PROTOTYPE_WILDCARD);
      unobservableWrites.push(node.start);
    }

    return;
  }

  tainted.add(name);

  // 任何位置以白名单方法名写入成员（`p.slice`、`h.p.charAt`、`Foo.prototype.trim`）
  // 都可能通过函数参数、对象属性或构造器别名影响字符串方法。静态分析无法
  // 排除这些间接路径时，保守地禁用该方法折叠；漏折叠只是少优化，错折叠会
  // 改变可观察行为。
  if (PURE_STRING_METHOD_NAME_SET.has(name)) {
    prototypeTainted.add(name);
  }

  if (targetIsPrototype) {
    prototypeTainted.add(name);
    unobservableWrites.push(node.start);

    // 改写原型对象的 `__proto__` 会替换整条原型链，所有继承成员都可能变化。
    if (
      name === "__proto__" &&
      isIntrinsicPrototypeTarget(node.object, scope, aliases)
    ) {
      prototypeTainted.add(PROTOTYPE_WILDCARD);
    }
  } else if (name === "__proto__") {
    // 普通对象的 `__proto__` 赋值同样替换原型链，指纹看不到。
    unobservableWrites.push(node.start);
  }
}

/**
 * 描述符对象是否只包含可被指纹观测的可枚举数据属性。
 *
 * `Object.defineProperty` 缺省 `enumerable: false`，而指纹只暴露部分自有属性
 * 的值与 accessor 存在性；非枚举或 accessor 描述符都可能写入指纹看不到的
 * 通道。
 */
function descriptorIsObservable(node, scope) {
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

/** 描述符表（`Object.defineProperties` 第二实参）是否含不可观测描述符。 */
function descriptorsHaveUnobservable(node, scope) {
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

/** 解析对象字面量或其未重绑定的静态别名；用于描述符参数。 */
export function staticDescriptorObject(node, scope) {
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

function staticObjectKey(property) {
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
function collectPrototypeAliases(programPath) {
  const context = {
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

function addAliasBinding(scope, name, init, context, onChange) {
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
function collectDestructuredAliases(pattern, scope, context, onChange) {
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
function collectPatternPrototypeBindings(pattern, scope, context, onChange) {
  for (const name of patternBindingNames(pattern)) {
    const binding = scope.getBinding(name);

    if (binding && !context.prototypeAliases.has(binding)) {
      context.prototypeAliases.add(binding);
      onChange();
    }
  }
}

function patternBindingNames(pattern) {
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
function isPrototypeValue(node, scope, context, seen = new Set()) {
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

  // Object.getPrototypeOf / Reflect.getPrototypeOf(<prototype-like | string>)
  // 在运行时派生原型对象；字符串原始值的原型就是 String.prototype。
  if (isGetPrototypeOfCall(node, scope, context)) {
    if (node.arguments.length !== 1) {
      return false;
    }

    const argument = node.arguments[0];

    return (
      isPrototypeValue(argument, scope, context, seen) ||
      t.isStringLiteral(argument) ||
      t.isTemplateLiteral(argument)
    );
  }

  // 本地零参数函数只返回一个原型表达式（`function get() { return String.prototype; }`）。
  if (isLocalFactoryReturnPrototype(node, scope, context, seen)) {
    return true;
  }

  // 持有者成员读取（`h.p`、`h[0]`、`h.a.p`）无法静态区分具体属性，一律视为原型。
  if (isHolderMember(node, scope, context)) {
    return true;
  }

  return hasProtoTail(node);
}

/** 对象 / 数组持有者（可嵌套）：任一元素静态指向原型对象或嵌套持有者。 */
function isPrototypeHolder(node, scope, context) {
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
}

/** 成员读取的根标识符是否绑定到原型持有者。 */
function isHolderMember(node, scope, context) {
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

function holderRootIdentifier(node) {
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
function isGetPrototypeOfCall(node, scope, context) {
  if (!t.isCallExpression(node)) {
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
function isLocalFactoryReturnPrototype(node, scope, context, seen) {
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

function singleReturnExpression(functionNode) {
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
function isPrototypeWriteTarget(node, scope, context) {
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
function isIntrinsicPrototypeTarget(node, scope, context) {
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

function isPrototypeMember(node) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property, { name: "prototype" });
  }

  return t.isStringLiteral(node.property, { value: "prototype" });
}

/** `X.prototype` 中 X 是否解析为某个未被遮蔽 / 别名化的内建构造器。 */
function isIntrinsicPrototype(node, scope, context) {
  if (!isPrototypeMember(node)) {
    return false;
  }

  return resolveConstructorName(node.object, scope, context) != null;
}

function isIntrinsicConstructor(node, scope, context) {
  return resolveConstructorName(node, scope, context) != null;
}

/**
 * 把标识符解析为内建构造器名：直接未遮蔽的全局，或经 `var S = String`
 * 之类传递别名（含括号 / 序列表达式）。也识别 `value.constructor`
 * 派生（`("x").constructor`、`String.prototype.constructor`）。
 */
function resolveConstructorName(node, scope, context) {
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
function resolveConstructorOfValue(node, scope, context) {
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
}

/**
 * 调用目标解析为本地函数声明 / 函数表达式 / 箭头函数（含 IIFE，以及
 * `var f; f = function () {}` 这类由赋值引入的实现），并尽量带回函数自身作用域。
 */
function resolveCallableInfo(callNode, scope) {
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
}

function resolveFunctionBindingInfo(binding) {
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
}

function isFunctionNode(node) {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

function isPrototypeKey(property) {
  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name === "prototype";
  }

  return t.isStringLiteral(property.key) && property.key.value === "prototype";
}

/** 对象链中是否出现过 `__proto__` 成员（写入会落到某个原型对象上）。 */
function hasProtoTail(node) {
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
