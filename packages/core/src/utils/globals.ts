import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  addPrototypeName,
  collectGlobalMemberWrites,
  descriptorIsObservable,
  descriptorsHaveUnobservable,
  GLOBAL_MEMBER_WILDCARD,
  isDynamicCallee,
  isGlobalObjectExpression,
  isReflectPrototypeWrite,
  PROTOTYPE_WILDCARD,
  staticMemberName,
  staticObjectKey,
} from "./globals-dynamic-code.js";
import {
  collectPrototypeAliases,
  isIntrinsicPrototypeTarget,
  isPrototypeTarget,
  isPrototypeValue,
} from "./globals-prototypes.js";
import type { PrototypeAliasContext } from "./globals-prototypes.js";
import { PURE_STRING_METHOD_NAME_SET } from "./string-method-names.js";

export {
  collectGlobalMemberWrites,
  GLOBAL_MEMBER_WILDCARD,
  PROTOTYPE_WILDCARD,
};

/** Static evidence collected for dynamic global / prototype behavior. */
export interface GlobalTaint {
  readonly tainted: ReadonlySet<string>;
  readonly prototypeTainted: ReadonlySet<string>;
  readonly unobservableWrites: readonly (number | null | undefined)[];
  readonly hasDirectEval: boolean;
  readonly hasDynamicCode: boolean;
  readonly hasWith: boolean;
}

interface GlobalTaintMemoEntry {
  readonly generation: number;
  readonly value: GlobalTaint;
}

/**
 * 方法名是否可能已被原型改写。
 *
 * 精确键（`String.prototype.slice = ...` 或 `X.prototype["slice"] = ...`）
 * 按名匹配；无法静态确定键的写入记录为 `PROTOTYPE_WILDCARD`，此时任何
 * 成员名都必须视为可能被改写。所有消费 `prototypeTainted` 的折叠 / 沙箱
 * 判定都应通过本函数，避免各自实现而漏掉通配标记。
 */
export function isPrototypeTainted(
  taint: Pick<GlobalTaint, "prototypeTainted"> | null | undefined,
  key: string
) {
  const tainted = taint?.prototypeTainted;

  if (!tainted) {
    return false;
  }

  return tainted.has(key) || tainted.has(PROTOTYPE_WILDCARD);
}

/** 只有未绑定的 `Object` / `Reflect` 才是内建静态方法的接收者。 */
const OBJECT_RECEIVER_NAMES: ReadonlySet<string> = new Set(["Object"]);
const OBJECT_OR_REFLECT_RECEIVER_NAMES: ReadonlySet<string> = new Set([
  "Object",
  "Reflect",
]);

function isBuiltinReceiver(
  node: t.Node | null | undefined,
  scope: Scope,
  names: ReadonlySet<string>
) {
  return Boolean(
    t.isIdentifier(node) && names.has(node.name) && !scope.getBinding(node.name)
  );
}

/**
 * 每轮变换开始时递增的分析代次。整程序扫描（全局污点 / 动态作用域）在
 * 同一轮内会被多个 pass 重复请求；按 Program 节点 + 代次缓存，避免 20+
 * 次全树遍历。pass 只会删除 / 改写节点，不会新增 eval / with / 全局写入，
 * 因此复用本轮较早的（更保守的）结果仍然安全。
 */
let globalAnalysisGeneration = 0;

const globalTaintMemo = new WeakMap<t.Program, GlobalTaintMemoEntry>();

/** 开始新一轮变换；使上一轮的全程序分析缓存失效。 */
export function beginGlobalAnalysisRound() {
  globalAnalysisGeneration += 1;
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
export function collectGlobalTaint(programPath: NodePath<t.Program>) {
  const programNode = programPath?.node;
  const memoized = programNode ? globalTaintMemo.get(programNode) : undefined;

  if (memoized && memoized.generation === globalAnalysisGeneration) {
    return memoized.value;
  }

  const value: GlobalTaint = computeGlobalTaint(programPath);

  if (programNode) {
    globalTaintMemo.set(programNode, {
      generation: globalAnalysisGeneration,
      value,
    });
  }

  return value;
}

function computeGlobalTaint(programPath: NodePath<t.Program>) {
  const tainted = new Set<string>();
  const prototypeTainted = new Set<string>();
  const unobservableWrites: (number | null | undefined)[] = [];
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
      if (isGlobalDynamicMember(path)) {
        hasDynamicCode = true;
      }
    },
    OptionalMemberExpression(path) {
      if (isGlobalDynamicMember(path)) {
        hasDynamicCode = true;
      }
    },
    NewExpression(path) {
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
      if (hasProtoKey(path.node)) {
        unobservableWrites.push(path.node.start);
      }
    },
    "CallExpression|OptionalCallExpression"(path) {
      const { callee, arguments: args } = path.node;

      if (
        path.isCallExpression() &&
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

      if (
        !t.isMemberExpression(callee) &&
        !t.isOptionalMemberExpression(callee)
      ) {
        return;
      }

      const calleeMember = callee;
      const method = staticMemberName(calleeMember);

      if (method == null) {
        return;
      }

      // Reflect.set / Reflect.defineProperty 直接写原型成员时，封闭运行时
      // 指纹同样看不到；`isPrototypeValue` 覆盖 Object.getPrototypeOf 派生原型。
      if (
        isReflectPrototypeWrite(callee, args, path.scope, (node) =>
          isPrototypeValue(node, path.scope, aliases)
        )
      ) {
        addPrototypeName(prototypeTainted, args[1]);
        unobservableWrites.push(path.node.start);

        return;
      }

      if (method === "defineProperty") {
        if (
          !isBuiltinReceiver(
            calleeMember.object,
            path.scope,
            OBJECT_RECEIVER_NAMES
          )
        ) {
          return;
        }

        // Object.defineProperty(target, "atob", ...)
        const target = args[0];
        const keyNode = args[1];

        const targetIsPrototype = isPrototypeTarget(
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
        const target = calleeMember.object;
        const keyNode = args[0];

        const targetIsPrototype = isPrototypeTarget(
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

        if (
          !isBuiltinReceiver(calleeMember.object, path.scope, receiverNames)
        ) {
          return;
        }

        if (isPrototypeTarget(args[0], path.scope, aliases)) {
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
 * `Object` 字面量是否包含非计算的 `__proto__` 键（原型链替换，指纹不可见）。
 */
function hasProtoKey(node: t.ObjectExpression) {
  return node.properties.some(
    (property) =>
      t.isObjectProperty(property) &&
      !property.computed &&
      staticObjectKey(property) === "__proto__"
  );
}

/** `eval` / `Function` 是否经由全局对象的成员访问出现。 */
function isGlobalDynamicMember(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>
) {
  const name = staticMemberName(path.node);

  return (
    (name === "eval" || name === "Function") &&
    isGlobalObjectExpression(path.node.object, path.scope)
  );
}

/**
 * 直接 `eval` / `with` 会使标识符解析动态化；返回首个原因码或 `null`。
 *
 * 结构变换与验证驱动删除共用这一判定，避免多处实现漂移。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {"direct-eval" | "with-statement" | null}
 */
type DynamicScopeReason = (
  programPath: NodePath<t.Program>
) => "direct-eval" | "with-statement" | null;

/** Return the first dynamic-scope reason, or null when resolution is static. */
export const dynamicScopeReason: DynamicScopeReason = (programPath) => {
  const { hasDirectEval, hasWith } = collectGlobalTaint(programPath);

  if (hasDirectEval) {
    return "direct-eval";
  }

  if (hasWith) {
    return "with-statement";
  }

  return null;
};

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
export function isGlobalObjectAliasRisk(
  readPath: NodePath<t.Node | null> | null | undefined,
  memberWrites: ReadonlySet<string> | null | undefined
) {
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

  const program = readPath.findParent((path) => path.isProgram());

  if (!program?.isProgram() || program.node.sourceType === "module") {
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
export function isUnshadowedGlobal(
  path: NodePath<t.Node>,
  name: string,
  taint: GlobalTaint
) {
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
  node: t.Node | null | undefined,
  tainted: Set<string>,
  prototypeTainted: Set<string>,
  unobservableWrites: (number | null | undefined)[],
  scope: Scope,
  aliases: PrototypeAliasContext
) {
  if (t.isAssignmentPattern(node)) {
    addAssignmentTarget(
      node.left,
      tainted,
      prototypeTainted,
      unobservableWrites,
      scope,
      aliases
    );

    return;
  }

  if (t.isRestElement(node)) {
    addAssignmentTarget(
      node.argument,
      tainted,
      prototypeTainted,
      unobservableWrites,
      scope,
      aliases
    );

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of node.properties) {
      addAssignmentTarget(
        t.isRestElement(property) ? property.argument : property.value,
        tainted,
        prototypeTainted,
        unobservableWrites,
        scope,
        aliases
      );
    }

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of node.elements) {
      if (element) {
        addAssignmentTarget(
          element,
          tainted,
          prototypeTainted,
          unobservableWrites,
          scope,
          aliases
        );
      }
    }

    return;
  }

  if (t.isIdentifier(node)) {
    tainted.add(node.name);

    return;
  }

  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return;
  }

  let name: string | null = null;

  if (!node.computed && t.isIdentifier(node.property)) {
    name = node.property.name;
  } else if (node.computed && t.isStringLiteral(node.property)) {
    name = node.property.value;
  }

  const targetIsPrototype = isPrototypeTarget(node.object, scope, aliases);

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
