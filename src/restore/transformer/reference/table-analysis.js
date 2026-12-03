import * as t from "@babel/types";

import {
  getStaticPropertyKey,
  isReadUse,
  resolveArrayLiteralProperty,
  resolveObjectLiteralProperty,
} from "../expression/literal-lookup.js";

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
 * 分析一个 `const/var/let name = [..] | {..}` 是否可以作为“只读常量表”使用。
 *
 * 安全条件：
 * - 声明是简单标识符 + 数组 / 对象字面量；
 * - 绑定没有被重新赋值（binding.constant）；
 * - 所有引用都是读取位置的成员访问；
 * - 成员访问没有被直接调用（`table.push(...)`）、没有作为 new 的 callee、
 *   没有使用已知的 mutation 方法名。
 *
 * 注意：键不需要全部静态可求值——调用方在真正解析某个读取时再检查。
 * 这样 `table[i - offset]` 这种参数化索引也能参与内联后的解析。
 */
export function analyzeSafeLiteralTable(declaratorPath) {
  const declarator = declaratorPath.node;

  if (!t.isIdentifier(declarator.id)) {
    return null;
  }

  const { init } = declarator;

  if (!t.isArrayExpression(init) && !t.isObjectExpression(init)) {
    return null;
  }

  const binding = declaratorPath.scope.getBinding(declarator.id.name);

  if (!binding || binding.identifier !== declarator.id) {
    return null;
  }

  if (!binding.constant) {
    return null;
  }

  for (const reference of binding.referencePaths) {
    if (!isSafeTableReference(reference)) {
      return null;
    }
  }

  return {
    init,
    resolve(key) {
      // 虽然表声明保留、只替换读取点，但表内只要存在 accessor / 方法 /
      // 函数值 / spread / 动态键，别的引用就可能通过读取 getter 或
      // `.call` / `?.()` 调用而改写表，因此仍要求整表是常量数据。
      return t.isArrayExpression(init)
        ? resolveArrayLiteralProperty(init, key)
        : resolveObjectLiteralProperty(init, key);
    },
  };
}

/** 从 Binding 反查声明并做安全分析。 */
export function safeLiteralTableForBinding(binding) {
  if (!binding) {
    return null;
  }

  let declaratorPath = null;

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

  return declaratorPath ? analyzeSafeLiteralTable(declaratorPath) : null;
}

/** 该引用是否只是对表的只读访问，且不可能触发 mutation。 */
function isSafeTableReference(reference) {
  if (!reference.node) {
    return false;
  }

  const memberPath = reference.parentPath;

  if (!memberPath || !memberPath.isMemberExpression()) {
    return false;
  }

  if (memberPath.node.object !== reference.node) {
    return false;
  }

  if (!isReadUse(memberPath)) {
    return false;
  }

  const key = getStaticPropertyKey(memberPath.node);

  if (key != null && MUTATING_METHODS.has(key)) {
    return false;
  }

  const parent = memberPath.parentPath;

  if (!parent) {
    return true;
  }

  // table.push(...) / table[0](...) / new table[0]()
  if (
    (parent.isCallExpression() || parent.isNewExpression()) &&
    parent.node.callee === memberPath.node
  ) {
    return key != null && READ_ONLY_METHODS.has(key);
  }

  return true;
}
