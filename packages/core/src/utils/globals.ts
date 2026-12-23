import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import {
  resetGlobalAliasSourceCache,
  staticObjectPropertyName,
} from "./globals-alias-sources.js";
import { bindingReferencesAreReadStable } from "./globals-alias-values.js";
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
  isPrototypeHolder,
  isPrototypeTarget,
  isPrototypeValue,
  resolveBuiltinReceiverNames,
} from "./globals-prototypes.js";
import type { PrototypeAliasContext } from "./globals-prototypes.js";
import { isPureStringMethodName } from "./string-method-names.js";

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
  taint:
    | (Pick<GlobalTaint, "prototypeTainted"> &
        Partial<Pick<GlobalTaint, "hasDirectEval" | "hasDynamicCode">>)
    | null
    | undefined,
  key: string
) {
  if (!taint) {
    return false;
  }

  // 动态 eval / Function 可以在运行时改写任意原型方法，按通配处理。
  if (taint.hasDirectEval === true || taint.hasDynamicCode === true) {
    return true;
  }

  const tainted = taint.prototypeTainted;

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
  names: ReadonlySet<string>,
  aliases: PrototypeAliasContext
) {
  for (const receiverName of resolveBuiltinReceiverNames(
    node,
    scope,
    aliases
  )) {
    if (names.has(receiverName)) {
      return true;
    }
  }

  return false;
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
  resetGlobalAliasSourceCache();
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

interface TaintScanState {
  readonly tainted: Set<string>;
  readonly prototypeTainted: Set<string>;
  readonly unobservableWrites: (number | null | undefined)[];
  readonly aliases: PrototypeAliasContext;
  hasDirectEval: boolean;
  hasDynamicCode: boolean;
  hasWith: boolean;
}

type CallPath = NodePath<t.CallExpression | t.OptionalCallExpression>;
type CallArguments = readonly (
  | t.Expression
  | t.SpreadElement
  | t.ArgumentPlaceholder
)[];

function computeGlobalTaint(programPath: NodePath<t.Program>) {
  const aliases = collectPrototypeAliases(programPath);
  const state: TaintScanState = {
    tainted: new Set<string>(),
    prototypeTainted: new Set<string>(),
    unobservableWrites: [],
    aliases,
    hasDirectEval: false,
    hasDynamicCode: false,
    hasWith: false,
  };
  const markTarget = (node: t.Node | null | undefined, scope: Scope) =>
    addAssignmentTarget(
      node,
      state.tainted,
      state.prototypeTainted,
      state.unobservableWrites,
      scope,
      state.aliases
    );

  programPath.traverse({
    WithStatement() {
      state.hasWith = true;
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
        state.hasDynamicCode = true;
      }
    },
    MemberExpression(path) {
      if (isGlobalDynamicMember(path)) {
        state.hasDynamicCode = true;
      }
    },
    OptionalMemberExpression(path) {
      if (isGlobalDynamicMember(path)) {
        state.hasDynamicCode = true;
      }
    },
    NewExpression(path) {
      if (isDynamicCallee(path.node.callee, path.scope)) {
        state.hasDynamicCode = true;
      }
      markPrototypeArgumentCall(path, path.node.arguments, state);
    },
    AssignmentExpression(path) {
      markTarget(path.node.left, path.scope);
    },
    UpdateExpression(path) {
      markTarget(path.node.argument, path.scope);
    },
    ForInStatement(path) {
      markTarget(path.node.left, path.scope);
    },
    ForOfStatement(path) {
      markTarget(path.node.left, path.scope);
    },
    UnaryExpression(path) {
      // 删除全局 / 原型成员同样是可观察写入。
      if (path.node.operator === "delete") {
        markTarget(path.node.argument, path.scope);
      }
    },
    ObjectExpression(path) {
      if (hasProtoKey(path.node)) {
        state.unobservableWrites.push(path.node.start);
      }
    },
    "CallExpression|OptionalCallExpression"(path) {
      // SAFETY: the combined visitor only matches CallExpression or OptionalCallExpression nodes.
      collectCallTaint(path as CallPath, state);
    },
  });

  if (aliases.failClosed) {
    state.prototypeTainted.add(PROTOTYPE_WILDCARD);
    state.unobservableWrites.push(programPath.node.start);
  }

  // 动态代码可在运行时修改任意原型方法，把通配标记回写到结果集合，
  // 让直接读取 prototypeTainted 的消费方同样失败关闭。
  if (state.hasDirectEval || state.hasDynamicCode) {
    state.prototypeTainted.add(PROTOTYPE_WILDCARD);
  }

  return {
    tainted: state.tainted,
    prototypeTainted: state.prototypeTainted,
    unobservableWrites: state.unobservableWrites,
    hasDirectEval: state.hasDirectEval,
    hasDynamicCode: state.hasDynamicCode,
    hasWith: state.hasWith,
  };
}

function collectCallTaint(path: CallPath, state: TaintScanState) {
  const { callee, arguments: args } = path.node;

  if (
    path.isCallExpression() &&
    t.isIdentifier(callee, { name: "eval" }) &&
    !path.scope.getBinding("eval")
  ) {
    state.hasDirectEval = true;
  }

  if (isDynamicCallee(callee, path.scope)) {
    state.hasDynamicCode = true;
  }

  markPrototypeArgumentCall(path, args, state);

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return;
  }

  const method = staticMemberName(callee);

  if (method == null) {
    handleUnresolvedBuiltinMethod(path, callee, state);

    return;
  }

  if (handleReflectPrototypeWrite(path, callee, args, state)) {
    return;
  }

  if (handleReflectMutation(path, callee, method, args, state)) {
    return;
  }

  if (method === "defineProperty") {
    handleObjectDefineProperty(path, callee, args, state);

    return;
  }

  if (method === "__defineGetter__" || method === "__defineSetter__") {
    handleDefineAccessor(path, callee, args, state);

    return;
  }

  if (
    method === "defineProperties" ||
    method === "assign" ||
    method === "setPrototypeOf"
  ) {
    handleObjectAggregate(path, callee, method, args, state);
  }
}

/**
 * 把原型对象作为实参传递在真实 bundle 中很罕见；无法追踪被调函数如何
 * 使用它时，保守地把整个原型命名空间标记为不确定。这条规则覆盖了
 * 参数写入、成员调用、多级包装以及先声明后赋值的被调函数。
 */
function markPrototypeArgumentCall(
  path: NodePath,
  args: CallArguments,
  state: TaintScanState
) {
  const passesPrototype = args.some((argument) => {
    if (t.isSpreadElement(argument)) {
      return spreadArgumentMayContainPrototype(
        argument.argument,
        path.scope,
        state.aliases
      );
    }

    return (
      isPrototypeValue(argument, path.scope, state.aliases) ||
      isPrototypeHolder(argument, path.scope, state.aliases)
    );
  });

  if (!passesPrototype) {
    return;
  }

  state.prototypeTainted.add(PROTOTYPE_WILDCARD);
  state.unobservableWrites.push(path.node.start);
}

interface SpreadSource {
  readonly node: t.Node;
  readonly scope: Scope;
}

function spreadArgumentMayContainPrototype(
  argument: t.Node,
  scope: Scope,
  aliases: PrototypeAliasContext
) {
  const elements = spreadArrayElements(argument, scope, new Set<Binding>());

  if (elements === null) {
    return true;
  }

  return elements.some(
    (source) =>
      isPrototypeValue(source.node, source.scope, aliases) ||
      isPrototypeHolder(source.node, source.scope, aliases)
  );
}

function spreadArrayElements(
  node: t.Node | null | undefined,
  scope: Scope,
  seen: Set<Binding>
): SpreadSource[] | null {
  if (!node) {
    return null;
  }

  if (t.isParenthesizedExpression(node)) {
    return spreadArrayElements(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);

    return last ? spreadArrayElements(last, scope, seen) : null;
  }

  if (t.isConditionalExpression(node)) {
    const left = spreadArrayElements(node.consequent, scope, seen);
    const right = spreadArrayElements(node.alternate, scope, seen);

    return left && right ? [...left, ...right] : null;
  }

  if (t.isLogicalExpression(node)) {
    const left = spreadArrayElements(node.left, scope, seen);
    const right = spreadArrayElements(node.right, scope, seen);

    return left && right ? [...left, ...right] : null;
  }

  if (t.isAssignmentExpression(node) && node.operator === "=") {
    return spreadArrayElements(node.right, scope, seen);
  }

  if (t.isArrayExpression(node)) {
    const results: SpreadSource[] = [];

    for (const element of node.elements) {
      if (element === null) {
        continue;
      }

      if (t.isSpreadElement(element)) {
        const nested = spreadArrayElements(element.argument, scope, seen);

        if (!nested) {
          return null;
        }

        results.push(...nested);
        continue;
      }

      results.push({ node: element, scope });
    }

    return results;
  }

  if (!t.isIdentifier(node)) {
    return null;
  }

  const binding = scope.getBinding(node.name);

  if (!binding || seen.has(binding)) {
    return null;
  }

  if (!binding.path.isVariableDeclarator()) {
    return null;
  }

  const { id, init } = binding.path.node;

  if (!init || !t.isIdentifier(id, { name: node.name })) {
    return null;
  }

  if (!bindingReferencesAreReadStable(binding, node)) {
    return null;
  }

  seen.add(binding);

  try {
    const results = spreadArrayElements(init, binding.scope, seen);

    if (!results) {
      return null;
    }

    for (const violation of binding.constantViolations) {
      if (
        !violation.isAssignmentExpression() ||
        violation.node.operator !== "=" ||
        !t.isIdentifier(violation.node.left, { name: node.name })
      ) {
        return null;
      }

      const assigned = spreadArrayElements(
        violation.node.right,
        violation.scope,
        seen
      );

      if (!assigned) {
        return null;
      }

      results.push(...assigned);
    }

    return results;
  } finally {
    seen.delete(binding);
  }
}

type MemberCallee = t.MemberExpression | t.OptionalMemberExpression;

/**
 * `Object["define" + "Property"](...)` / `Reflect[k](...)` 等无法静态解析方法名
 * 的内建调用：接收者是内建对象、其别名或原型目标时无法排除全局 / 原型写入，
 * 保守地标记通配。
 */
function handleUnresolvedBuiltinMethod(
  path: CallPath,
  callee: MemberCallee,
  state: TaintScanState
) {
  const receiverNames = resolveBuiltinReceiverNames(
    callee.object,
    path.scope,
    state.aliases
  );

  if (receiverNames.size > 0) {
    state.tainted.add(GLOBAL_MEMBER_WILDCARD);
    state.prototypeTainted.add(PROTOTYPE_WILDCARD);
    state.unobservableWrites.push(path.node.start);

    return;
  }

  if (
    isPrototypeValue(callee.object, path.scope, state.aliases) ||
    state.aliases.failClosed
  ) {
    state.prototypeTainted.add(PROTOTYPE_WILDCARD);
    state.unobservableWrites.push(path.node.start);
  }
}

function handleReflectPrototypeWrite(
  path: CallPath,
  callee: MemberCallee,
  args: CallArguments,
  state: TaintScanState
) {
  // Reflect.set / Reflect.defineProperty 直接写原型成员时，封闭运行时
  // 指纹同样看不到；`isPrototypeValue` 覆盖 Object.getPrototypeOf 派生原型。
  if (
    !isReflectPrototypeWrite(
      callee,
      args,
      path.scope,
      (node) => isPrototypeValue(node, path.scope, state.aliases),
      state.aliases
    )
  ) {
    return false;
  }

  addPrototypeName(state.prototypeTainted, args[1]);
  state.unobservableWrites.push(path.node.start);

  return true;
}

function handleReflectMutation(
  path: CallPath,
  calleeMember: MemberCallee,
  method: string,
  args: CallArguments,
  state: TaintScanState
) {
  if (
    (method !== "set" &&
      method !== "defineProperty" &&
      method !== "deleteProperty") ||
    !resolveBuiltinReceiverNames(
      calleeMember.object,
      path.scope,
      state.aliases
    ).has("Reflect")
  ) {
    return false;
  }

  const target = args[0];
  const keyName = staticKeyName(args[1]);

  if (keyName != null) {
    state.tainted.add(keyName);

    if (
      isPureStringMethodName(keyName) &&
      !isPlainObjectTarget(target, path.scope)
    ) {
      state.prototypeTainted.add(keyName);
    }
  } else if (isGlobalObjectExpression(target, path.scope)) {
    state.tainted.add(GLOBAL_MEMBER_WILDCARD);
  }

  if (
    method === "defineProperty" &&
    (isGlobalObjectExpression(target, path.scope) ||
      !descriptorIsObservable(args[2], path.scope))
  ) {
    state.unobservableWrites.push(path.node.start);
  }

  return true;
}

function handleObjectDefineProperty(
  path: CallPath,
  calleeMember: MemberCallee,
  args: CallArguments,
  state: TaintScanState
) {
  if (
    !isBuiltinReceiver(
      calleeMember.object,
      path.scope,
      OBJECT_RECEIVER_NAMES,
      state.aliases
    )
  ) {
    return;
  }

  // Object.defineProperty(target, "atob", ...)
  const target = args[0];
  const keyName = staticKeyName(args[1]);
  const targetIsPrototype = isPrototypeTarget(
    target,
    path.scope,
    state.aliases
  );

  if (keyName != null) {
    state.tainted.add(keyName);

    // 只有目标可能为原型对象（显式原型或未知目标）时才污染方法名；静态
    // 已知的普通对象写入只影响该对象本身，避免破坏无关折叠精度。
    if (
      targetIsPrototype ||
      (isPureStringMethodName(keyName) &&
        !isPlainObjectTarget(target, path.scope))
    ) {
      state.prototypeTainted.add(keyName);
    }
  } else if (
    targetIsPrototype ||
    isGlobalObjectExpression(target, path.scope)
  ) {
    // 计算键无法确定改写了哪个成员：保守地污染整个原型命名空间。
    if (targetIsPrototype) {
      state.prototypeTainted.add(PROTOTYPE_WILDCARD);
    } else {
      state.tainted.add(GLOBAL_MEMBER_WILDCARD);
    }
  }

  // 非枚举 / accessor / 符号键描述符写入指纹看不到的通道。
  if (
    targetIsPrototype ||
    keyName == null ||
    !descriptorIsObservable(args[2], path.scope)
  ) {
    state.unobservableWrites.push(path.node.start);
  }
}

function handleDefineAccessor(
  path: CallPath,
  calleeMember: MemberCallee,
  args: CallArguments,
  state: TaintScanState
) {
  // String.prototype.__defineGetter__("slice", fn) / __defineSetter__
  const target = calleeMember.object;
  const keyName = staticKeyName(args[0]);
  const targetIsPrototype = isPrototypeTarget(
    target,
    path.scope,
    state.aliases
  );
  const targetIsGlobal = isGlobalObjectExpression(target, path.scope);

  if (keyName == null) {
    if (targetIsPrototype) {
      state.prototypeTainted.add(PROTOTYPE_WILDCARD);
    }

    if (targetIsGlobal) {
      state.tainted.add(GLOBAL_MEMBER_WILDCARD);
    }
  } else {
    state.tainted.add(keyName);

    if (targetIsPrototype || isPureStringMethodName(keyName)) {
      state.prototypeTainted.add(keyName);
    }
  }

  // accessor 定义对指纹不透明：任何目标上的 getter / setter 都不可观测。
  state.unobservableWrites.push(path.node.start);
}

function handleObjectAggregate(
  path: CallPath,
  calleeMember: MemberCallee,
  method: "defineProperties" | "assign" | "setPrototypeOf",
  args: CallArguments,
  state: TaintScanState
) {
  // Object.defineProperties / Object.assign / Object.setPrototypeOf 可以把
  // 任意方法整体挂到内建原型上（含访问器与原型链替换）。
  const receiverNames =
    method === "setPrototypeOf"
      ? OBJECT_OR_REFLECT_RECEIVER_NAMES
      : OBJECT_RECEIVER_NAMES;

  if (
    !isBuiltinReceiver(
      calleeMember.object,
      path.scope,
      receiverNames,
      state.aliases
    )
  ) {
    return;
  }

  const targetIsPrototype = isPrototypeTarget(
    args[0],
    path.scope,
    state.aliases
  );
  const targetIsGlobal = isGlobalObjectExpression(args[0], path.scope);
  const uncertainTarget = targetIsGlobal || targetIsPrototype;
  const taintPrototypeNames =
    targetIsPrototype || !isPlainObjectTarget(args[0], path.scope);

  if (targetIsPrototype) {
    state.prototypeTainted.add(PROTOTYPE_WILDCARD);
    state.unobservableWrites.push(path.node.start);
  }

  if (method === "defineProperties") {
    addSourcePropertyNames(
      args[1],
      state.tainted,
      state.prototypeTainted,
      uncertainTarget,
      taintPrototypeNames
    );
  } else if (method === "assign") {
    for (const source of args.slice(1)) {
      addSourcePropertyNames(
        source,
        state.tainted,
        state.prototypeTainted,
        uncertainTarget,
        taintPrototypeNames
      );
    }
  } else if (method === "setPrototypeOf" && args[1]?.type !== "NullLiteral") {
    addSourcePropertyNames(
      args[1],
      state.tainted,
      state.prototypeTainted,
      uncertainTarget,
      taintPrototypeNames
    );
  }

  // 原型链替换对指纹不透明；描述符表里的非枚举 / accessor 同理。
  if (
    method === "setPrototypeOf" ||
    (method === "defineProperties" &&
      descriptorsHaveUnobservable(args[1], path.scope))
  ) {
    state.unobservableWrites.push(path.node.start);
  }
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
 * @param {Set<string>} memberWrites - {@link collectGlobalMemberWrites} 的结果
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
    // 脚本模式下的未绑定标识符按全局对象属性解析：成员写命中的同名
    // 自由变量同样有被改写风险，按失败关闭处理。
    return true;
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
  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return false;
  }

  if (taint.tainted.has(name) || taint.tainted.has(GLOBAL_MEMBER_WILDCARD)) {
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

function staticKeyName(node: t.Node | null | undefined) {
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBigIntLiteral(node)
  ) {
    return String(node.value);
  }

  return null;
}

function sourcePropertyName(property: t.ObjectProperty | t.ObjectMethod) {
  if (t.isObjectProperty(property)) {
    return staticObjectPropertyName(property);
  }

  if (!property.computed && t.isIdentifier(property.key)) {
    return property.key.name;
  }

  return staticKeyName(property.key);
}

function addSourcePropertyNames(
  node: t.Node | null | undefined,
  tainted: Set<string>,
  prototypeTainted: Set<string>,
  uncertainTarget: boolean,
  taintPrototypeNames: boolean
) {
  if (!node) {
    return;
  }

  if (!t.isObjectExpression(node)) {
    if (uncertainTarget) {
      tainted.add(GLOBAL_MEMBER_WILDCARD);
    }

    return;
  }

  for (const property of node.properties) {
    if (t.isSpreadElement(property)) {
      if (uncertainTarget) {
        tainted.add(GLOBAL_MEMBER_WILDCARD);
      }

      continue;
    }

    const name = sourcePropertyName(property);

    if (name != null) {
      tainted.add(name);

      if (taintPrototypeNames && isPureStringMethodName(name)) {
        prototypeTainted.add(name);
      }
    } else if (uncertainTarget) {
      tainted.add(GLOBAL_MEMBER_WILDCARD);
    }
  }
}

function isPlainObjectTarget(
  node: t.Node | null | undefined,
  scope: Scope,
  depth = 0
): boolean {
  if (!node || depth > 8) {
    return false;
  }

  if (t.isObjectExpression(node) || t.isArrayExpression(node)) {
    return true;
  }

  if (t.isParenthesizedExpression(node)) {
    return isPlainObjectTarget(node.expression, scope, depth + 1);
  }

  if (t.isSequenceExpression(node) && node.expressions.length > 0) {
    return isPlainObjectTarget(node.expressions.at(-1), scope, depth + 1);
  }

  if (!t.isIdentifier(node)) {
    return false;
  }

  const binding = scope.getBinding(node.name);

  if (!binding || binding.constantViolations.length > 0) {
    return false;
  }

  if (!binding.path.isVariableDeclarator()) {
    return false;
  }

  return isPlainObjectTarget(
    binding.path.node.init,
    binding.path.scope,
    depth + 1
  );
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

    if (isGlobalObjectExpression(node.object, scope)) {
      tainted.add(GLOBAL_MEMBER_WILDCARD);
    }

    return;
  }

  tainted.add(name);

  // 任何位置以白名单方法名写入成员（`p.slice`、`h.p.charAt`、`Foo.prototype.trim`）
  // 都可能通过函数参数、对象属性或构造器别名影响字符串方法。静态分析无法
  // 排除这些间接路径时，保守地禁用该方法折叠；漏折叠只是少优化，错折叠会
  // 改变可观察行为。
  if (isPureStringMethodName(name)) {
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
