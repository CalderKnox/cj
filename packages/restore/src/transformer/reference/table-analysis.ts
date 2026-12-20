import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalTaint,
  PROTOTYPE_WILDCARD,
} from "@cj/core/utils/globals.js";

import { isScriptGlobalAliasWritten } from "../analysis/indirect-shared.js";
import {
  getStaticPropertyKey,
  isReadUse,
  resolveArrayLiteralProperty,
  resolveObjectLiteralProperty,
} from "../expression/literal-lookup.js";
import {
  isBindingInitializedBeforeUse,
  isInitializedBeforeRead,
} from "../inline/binding-initialization.js";

/**
 * 常见会修改数组 / 对象自身的成员方法。即使调用点被省略
 * （`var f = table.push`），也视为表可能被修改。
 */
const MUTATING_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "delete",
  "clear",
  "add",
]);

/**
 * 非破坏性数组方法：在只读常量表上调用它们不会改写表本身。
 *
 * `slice` 用于控制流平坦化的入口向量拼接；其余方法同样返回新值。
 * 调用这些方法仍然要求表的所有其它引用都是只读访问。
 */
const READ_ONLY_METHODS = new Set([
  "slice",
  "join",
  "concat",
  "indexOf",
  "lastIndexOf",
  "includes",
  "at",
]);

/**
 * 别名链深度上限。别名只用于把常量绑定闭包到同一张只读字面量表；
 * 超过上限说明形态可疑，整体拒绝。
 */
const MAX_ALIAS_DEPTH = 8;

/** 只读常量表的安全分析结果：字面量、涉及的全部绑定与静态键解析器。 */
export interface TableResult {
  readonly init: t.ArrayExpression | t.ObjectExpression;
  readonly bindings: Set<Binding>;
  resolve: (key: string) => t.Expression | null;
}

/** 可选的全程序成员写 / 原型改写证据；提供时用于拒绝可被成员写或原型方法改写影响的表。 */
export interface LiteralTableOptions {
  readonly memberWrites?: ReadonlySet<string> | null;
  readonly prototypeTainted?: ReadonlySet<string>;
}

interface TableState {
  readonly path: Set<Binding>;
  readonly allowed: Set<Binding>;
  readonly chain: Set<Binding>;
  readonly depth: number;
  readonly allowReadOnlyMethods: boolean;
  readonly memberWrites: ReadonlySet<string> | null;
  readonly prototypeTainted: ReadonlySet<string>;
}

function hasGlobalAliasWrite(
  binding: Binding,
  memberWrites: ReadonlySet<string> | null
) {
  return isScriptGlobalAliasWritten(binding, memberWrites);
}

/**
 * 引用是否是 `const alias = <table>` 的别名初始化，且别名整条引用链安全。
 *
 * `allowed` 覆盖“从别名反向走到根表”时根表对起点的回引用；`path` 负责
 * 环检测；`chain` 汇总所有别名绑定。
 */
const isAliasInitializer: (
  reference: NodePath,
  state: TableState
) => boolean = (reference, state) => {
  if (!reference?.node || state.depth > MAX_ALIAS_DEPTH) {
    return false;
  }

  const declaratorPath = reference.parentPath;

  if (!declaratorPath?.isVariableDeclarator()) {
    return false;
  }

  if (declaratorPath.node.init !== reference.node) {
    return false;
  }

  if (!t.isIdentifier(declaratorPath.node.id)) {
    return false;
  }

  const alias = declaratorPath.scope.getBinding(declaratorPath.node.id.name);

  if (
    !alias ||
    alias.identifier !== declaratorPath.node.id ||
    !alias.constant ||
    hasGlobalAliasWrite(alias, state.memberWrites)
  ) {
    return false;
  }

  if (state.allowed.has(alias)) {
    return true;
  }

  if (state.path.has(alias)) {
    return false;
  }

  state.path.add(alias);
  state.chain.add(alias);

  try {
    return alias.referencePaths.every(
      (referencePath) =>
        isSafeTableReference(
          referencePath,
          state.allowReadOnlyMethods,
          state.prototypeTainted
        ) ||
        isAliasInitializer(referencePath, {
          path: state.path,
          allowed: state.allowed,
          chain: state.chain,
          depth: state.depth + 1,
          allowReadOnlyMethods: state.allowReadOnlyMethods,
          memberWrites: state.memberWrites,
          prototypeTainted: state.prototypeTainted,
        })
    );
  } finally {
    state.path.delete(alias);
  }
};

/**
 * `state.path` 是当前递归路径（环检测）；`state.allowed` 是从别名起点
 * 反向走到根表时已经验证过的别名（允许根表引用回它们）；`state.chain`
 * 汇总整条链上的所有绑定，供调用方做全局成员写检查。
 */
const analyzeTable: (
  declaratorPath: NodePath<t.VariableDeclarator>,
  state: TableState
) => TableResult | null = (declaratorPath, state) => {
  if (!declaratorPath?.node || state.depth > MAX_ALIAS_DEPTH) {
    return null;
  }

  const declarator = declaratorPath.node;

  if (!t.isIdentifier(declarator.id)) {
    return null;
  }

  const binding = declaratorPath.scope.getBinding(declarator.id.name);

  if (!binding || binding.identifier !== declarator.id) {
    return null;
  }

  if (
    !binding.constant ||
    state.path.has(binding) ||
    hasGlobalAliasWrite(binding, state.memberWrites)
  ) {
    return null;
  }

  state.path.add(binding);
  state.chain.add(binding);

  try {
    const { init } = declarator;

    if (t.isArrayExpression(init) || t.isObjectExpression(init)) {
      const referenceState = {
        ...state,
        allowReadOnlyMethods: t.isArrayExpression(init),
      };

      for (const reference of binding.referencePaths) {
        if (
          isSafeTableReference(
            reference,
            referenceState.allowReadOnlyMethods,
            referenceState.prototypeTainted
          )
        ) {
          continue;
        }

        if (!isAliasInitializer(reference, referenceState)) {
          return null;
        }
      }

      return tableResult(init, state.chain);
    }

    // `const T = make()`：工厂必须是无参、纯、只返回字面量数组 / 对象的
    // 本地函数；否则返回的字面量无法静态证明。
    if (t.isCallExpression(init)) {
      const factory = literalFactoryInit(declaratorPath, init);

      if (
        !factory ||
        hasGlobalAliasWrite(factory.binding, state.memberWrites)
      ) {
        return null;
      }

      const referenceState = {
        ...state,
        allowReadOnlyMethods: t.isArrayExpression(factory.init),
      };

      for (const reference of binding.referencePaths) {
        if (
          isSafeTableReference(
            reference,
            referenceState.allowReadOnlyMethods,
            referenceState.prototypeTainted
          )
        ) {
          continue;
        }

        if (!isAliasInitializer(reference, referenceState)) {
          return null;
        }
      }

      state.chain.add(factory.binding);

      return tableResult(factory.init, state.chain);
    }

    // `const U = T`：别名本身必须是常量，根表必须在别名初始化器读取
    // 之前就已初始化（否则 `var U = T; var T = {...}` 会把 undefined
    // 读取折成表值），且别名的所有引用也必须只读。
    if (t.isIdentifier(init)) {
      const rootBinding = declaratorPath.scope.getBinding(init.name);
      const rootPath = rootBinding?.path;

      if (!rootBinding || !rootPath?.isVariableDeclarator()) {
        return null;
      }

      const initPath = declaratorPath.get("init");

      if (!initPath?.node) {
        return null;
      }

      if (!isInitializedBeforeRead(rootBinding, initPath)) {
        return null;
      }

      const allowed = new Set(state.allowed);
      allowed.add(binding);

      const result = analyzeTable(rootPath, {
        path: state.path,
        allowed,
        chain: state.chain,
        depth: state.depth + 1,
        allowReadOnlyMethods: state.allowReadOnlyMethods,
        memberWrites: state.memberWrites,
        prototypeTainted: state.prototypeTainted,
      });

      if (!result) {
        return null;
      }

      const referenceState = {
        ...state,
        allowReadOnlyMethods: t.isArrayExpression(result.init),
      };

      for (const reference of binding.referencePaths) {
        if (
          isSafeTableReference(
            reference,
            referenceState.allowReadOnlyMethods,
            referenceState.prototypeTainted
          )
        ) {
          continue;
        }

        if (!isAliasInitializer(reference, referenceState)) {
          return null;
        }
      }

      return result;
    }

    return null;
  } finally {
    state.path.delete(binding);
  }
};

/**
 * 分析一个 `const/var/let name = [..] | {..}` 是否可以作为“只读常量表”使用。
 *
 * 安全条件：
 * - 声明是简单标识符 + 数组 / 对象字面量；
 * - 绑定没有被重新赋值（binding.constant）；
 * - 所有引用都是读取位置的成员访问，或是另一个**同样安全**的常量别名
 *   （`const U = T`）；
 * - 别名链上每个绑定都满足同一条件，且每个别名至多向前指向同一张表。
 *
 * 成员访问没有被直接调用（`table.push(...)`）、没有作为 new 的 callee、
 * 没有使用已知的 mutation 方法名。
 *
 * 注意：键不需要全部静态可求值——调用方在真正解析某个读取时再检查。
 * 这样 `table[i - offset]` 这种参数化索引也能参与内联后的解析。
 */
export function analyzeSafeLiteralTable(
  declaratorPath: NodePath<t.VariableDeclarator>,
  options: LiteralTableOptions = {}
) {
  return analyzeTable(declaratorPath, {
    path: new Set(),
    allowed: new Set(),
    chain: new Set(),
    depth: 0,
    allowReadOnlyMethods: false,
    memberWrites: options.memberWrites ?? null,
    prototypeTainted: resolvePrototypeTaint(declaratorPath, options),
  });
}

/** 解析调用方提供的原型改写集合；缺省时按当前 Program 收集，失败关闭。 */
function resolvePrototypeTaint(
  declaratorPath: NodePath,
  options: LiteralTableOptions
) {
  if (options.prototypeTainted !== undefined) {
    return options.prototypeTainted;
  }

  const programPath = declaratorPath.scope?.getProgramParent?.()?.path;

  if (programPath?.isProgram?.()) {
    return collectGlobalTaint(programPath).prototypeTainted;
  }

  return new Set([PROTOTYPE_WILDCARD]);
}

/**
 * 表的解析结果。虽然表声明保留、只替换读取点，但表内只要存在 accessor /
 * 方法 / 函数值 / spread / 动态键，别的引用就可能通过读取 getter 或
 * `.call` / `?.()` 调用而改写表，因此仍要求整表是常量数据。
 */
function tableResult(
  init: t.ArrayExpression | t.ObjectExpression,
  bindings: Set<Binding>
) {
  return {
    init,
    bindings,
    resolve(key: string) {
      return t.isArrayExpression(init)
        ? resolveArrayLiteralProperty(init, key)
        : resolveObjectLiteralProperty(init, key);
    },
  };
}

/**
 * `const T = make()`：识别无参、纯、只返回字面量数组 / 对象的本地工厂。
 *
 * 只接受：
 * - 直接调用一个本地 `binding.constant` 函数，调用点为 0 实参；
 * - 函数可证明先于调用点初始化（函数声明可提升）；
 * - 函数体恰好是单个 `return [..] | {..}`，或无块体的箭头直接返回字面量；
 * - 无参数、async、generator。
 *
 * 返回的字面量每次调用都是新对象；折叠只读取 T 持有的那一份，因此工厂
 * 在别处的调用或结果 mutation 不影响本表的只读证明。
 */
function literalFactoryInit(
  declaratorPath: NodePath<t.VariableDeclarator>,
  call: t.CallExpression
) {
  if (call.arguments.length !== 0 || !t.isIdentifier(call.callee)) {
    return null;
  }

  const binding = declaratorPath.scope.getBinding(call.callee.name);

  if (!binding || !binding.constant) {
    return null;
  }

  if (!isBindingInitializedBeforeUse(binding, declaratorPath)) {
    return null;
  }

  const init = factoryReturnedLiteral(binding);

  return init ? { init, binding } : null;
}

function factoryReturnedLiteral(binding: Binding) {
  const path = binding?.path;

  if (!path) {
    return null;
  }

  let fn: t.Function | null = null;

  if (path.isFunctionDeclaration()) {
    fn = path.node;
  } else if (path.isVariableDeclarator() && t.isIdentifier(path.node.id)) {
    const candidate = path.node.init;

    if (
      t.isFunctionExpression(candidate) ||
      t.isArrowFunctionExpression(candidate)
    ) {
      fn = candidate;
    }
  }

  if (!fn || fn.async || fn.generator || fn.params.length > 0) {
    return null;
  }

  if (t.isArrowFunctionExpression(fn) && !t.isBlockStatement(fn.body)) {
    const body = fn.body;

    return t.isArrayExpression(body) || t.isObjectExpression(body)
      ? body
      : null;
  }

  const { body } = fn;

  if (!t.isBlockStatement(body) || body.body.length !== 1) {
    return null;
  }

  const [statement] = body.body;

  if (!statement || !t.isReturnStatement(statement) || !statement.argument) {
    return null;
  }

  const argument = statement.argument;

  return t.isArrayExpression(argument) || t.isObjectExpression(argument)
    ? argument
    : null;
}

/** 从 Binding 反查声明并做安全分析。 */
export function safeLiteralTableForBinding(
  binding: Binding | null | undefined,
  options: LiteralTableOptions = {}
) {
  if (!binding) {
    return null;
  }

  let declaratorPath: NodePath<t.VariableDeclarator> | null = null;

  if (binding.path.isVariableDeclarator()) {
    declaratorPath = binding.path;
  } else if (binding.path.isVariableDeclaration()) {
    for (const candidate of binding.path.get("declarations")) {
      if (candidate.node.id === binding.identifier) {
        declaratorPath = candidate;
        break;
      }
    }
  }

  return declaratorPath
    ? analyzeSafeLiteralTable(declaratorPath, options)
    : null;
}

/** 该引用是否只是对表的只读访问，且不可能触发 mutation。 */
function isSafeTableReference(
  reference: NodePath,
  allowReadOnlyMethods: boolean,
  prototypeTainted: ReadonlySet<string>
) {
  if (!reference.node) {
    return false;
  }

  const memberPath = reference.parentPath;

  if (
    !memberPath ||
    !memberPath.isMemberExpression() ||
    memberPath.node.object !== reference.node
  ) {
    return false;
  }

  let current: NodePath = memberPath;
  let depth = 0;

  while (true) {
    const node = current.node;

    if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
      return false;
    }

    if (!isReadUse(current)) {
      return false;
    }

    const key = getStaticPropertyKey(node);

    if (key != null && MUTATING_METHODS.has(key)) {
      return false;
    }

    // 原型方法 / 访问器被改写时，哪怕只是静态成员读取也可能执行 getter 或
    // 触发被替换的方法改写表；与 literal-tables 的口径保持一致，动态键在
    // 存在原型污染时同样失败关闭。
    if (
      prototypeTainted.size > 0 &&
      (key == null ||
        prototypeTainted.has(key) ||
        prototypeTainted.has(PROTOTYPE_WILDCARD))
    ) {
      return false;
    }

    const parent: NodePath | null = current.parentPath;

    if (!parent) {
      return true;
    }

    // table.push(...) / table[0](...) / new table[0]() / table[0]?.()
    if (
      (parent.isCallExpression() ||
        parent.isNewExpression() ||
        parent.isOptionalCallExpression()) &&
      parent.node.callee === node
    ) {
      // 只有表自身的直接只读数组方法调用是安全的；更深的成员调用
      // （`T.a.mutate()` / `T.foo.call(...)`）可能经 this 或闭包改写表。
      if (depth !== 0) {
        return false;
      }

      return Boolean(
        allowReadOnlyMethods && key != null && READ_ONLY_METHODS.has(key)
      );
    }

    // `T.x\`...\`` 以表本身作为 this 调用方法，可能改写表。
    if (parent.isTaggedTemplateExpression() && parent.node.tag === node) {
      return false;
    }

    if (parent.isMemberExpression()) {
      if (parent.node.object !== node) {
        return true;
      }

      current = parent;
      depth++;
      continue;
    }

    if (parent.isOptionalMemberExpression()) {
      if (parent.node.object !== node) {
        return true;
      }

      current = parent;
      depth++;
      continue;
    }

    return true;
  }
}
