import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
} from "../../../utils/globals.js";
import { functionBindingOf } from "../../../utils/scope.js";
import { getStaticPropertyKey } from "../expression/literal-lookup.js";
import {
  isBindingInitializedBeforeUse,
  statementParentOf,
} from "../inline/binding-initialization.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { analyzeSafeLiteralTable } from "./table-analysis.js";

/**
 * 字面量查表还原（字符串数组 / 对象常量池）。
 *
 *     var table = ["alpha", "beta"];     table[0]     → "alpha"
 *     const pool = {a: 1, b: "x"};       pool.a       → 1
 *
 * 安全分析见 `table-analysis.js`。任何函数调用 / mutation / 逃逸都会让
 * 整个表保持原样。声明本身不会被删除，因此副作用与全局绑定语义都保持
 * 不变。
 */
export function resolveLiteralTables() {
  return {
    name: "resolve-literal-tables",
    visitor: {
      Program: {
        exit(programPath) {
          const taint = collectGlobalTaint(programPath);

          // 直接 / 间接 eval、Function 构造器或 with 都可以按名改写绑定，
          // 整趟跳过（hasDynamicCode 覆盖未绑定的 eval / Function 参考）。
          if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
            return;
          }

          const guard = {
            memberWrites: collectGlobalMemberWrites(programPath),
          };
          const candidates = [];

          programPath.traverse({
            VariableDeclarator(declaratorPath) {
              const candidate = analyze(declaratorPath, guard);

              if (candidate) {
                candidates.push(candidate);
              }
            },
          });

          for (const candidate of candidates) {
            apply(candidate);
          }
        },
      },
    },
  };
}

function analyze(declaratorPath, guard) {
  const declarator = declaratorPath.node;

  if (!t.isIdentifier(declarator.id)) {
    return null;
  }

  const binding = declaratorPath.scope.getBinding(declarator.id.name);

  if (!binding || binding.identifier !== declarator.id) {
    return null;
  }

  const table = analyzeSafeLiteralTable(declaratorPath);

  if (!table) {
    return null;
  }

  // 顶层绑定可能被 globalThis.X 写入、间接 eval 或 Function 构造器改写。
  if (hasGlobalMutationRisk(binding, guard)) {
    return null;
  }

  const references = binding.referencePaths;

  if (references.length === 0) {
    return null;
  }

  const replacements = [];

  for (const reference of references) {
    if (!reference.node) {
      return null;
    }

    const memberPath = reference.parentPath;

    if (!memberPath || !memberPath.isMemberExpression()) {
      return null;
    }

    // 读取必须可证明发生在表初始化之后：`read(); const T = [...]` 里的
    // `T.x` 会抛 TDZ（或读到 var 的 undefined），不能折成表里的值。
    // 该引用不可证明时只跳过它；同一张表的其它静态键读取仍然安全。
    if (!isInitializedBeforeRead(binding, memberPath)) {
      continue;
    }

    // 动态键读取不参与折叠，但也不影响其它静态键读取（表本身仍只读）。
    const key = getStaticPropertyKey(memberPath.node);

    if (key == null) {
      continue;
    }

    // 整表含函数值 / 嵌套对象 / 访问器 / spread / 动态键时，所有键都无法
    // 字面量化（整表保持原样）；动态键、缺失键、未初始化读取只跳过当前引用。
    const replacement = table.resolve(key);

    if (!replacement) {
      continue;
    }

    if (!canReplaceWithStringLiteral(memberPath, replacement)) {
      continue;
    }

    replacements.push({ memberPath, replacement });
  }

  return replacements.length > 0 ? replacements : null;
}

function apply(replacements) {
  for (const { memberPath, replacement } of replacements) {
    if (!memberPath.node || memberPath.removed) {
      continue;
    }

    memberPath.replaceWith(replacement);
  }
}

/**
 * 顶层绑定是否可能被全局对象成员写改写。
 *
 * 脚本顶层的 `var` / 函数声明是全局对象属性，`globalThis.name = ...`、
 * `Object.defineProperty(globalThis, "name", ...)` 或动态键写入都会直接
 * 改掉它；函数局部表与模块绑定不受影响。间接 eval / Function 构造器已由
 * `collectGlobalTaint().hasDirectEval` 统一关闭本 pass。
 */
function hasGlobalMutationRisk(binding, guard) {
  const scopePath = binding?.scope?.path;

  if (!scopePath?.isProgram?.() || scopePath.node.sourceType === "module") {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const name = binding.identifier?.name;

  return Boolean(
    name &&
    (guard.memberWrites.has(name) ||
      guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD))
  );
}

/**
 * 读取点是否一定在表初始化之后执行。
 *
 * - 同一函数作用域：复用语句顺序证明；
 * - 嵌套函数：要求该函数（以及外层函数）的所有引用都出现在声明之后的
 *   兄弟语句里——单线程下，函数体只可能在这些引用求值之后运行；
 * - 匿名函数（IIFE / 回调）：按它所在的语句求值时机判断。
 *
 * 无法证明时返回 false，保持原样。
 */
function isInitializedBeforeRead(binding, readPath) {
  if (isBindingInitializedBeforeUse(binding, readPath)) {
    return true;
  }

  const declaration = statementParentOf(binding.path);
  const container = declaration?.parentPath;

  if (!declaration || !isStatementContainer(container)) {
    return false;
  }

  const list = container.node.body;
  const declarationIndex = list.indexOf(declaration.node);

  if (declarationIndex < 0) {
    return false;
  }

  const functionPath = readPath.getFunctionParent();

  if (!functionPath) {
    return false;
  }

  return functionRunsAfter(
    functionPath,
    container,
    list,
    declarationIndex,
    new Set()
  );
}

function isStatementContainer(path) {
  return Boolean(
    path &&
    (path.isProgram() || path.isBlockStatement() || path.isStaticBlock())
  );
}

/**
 * 函数是否只可能在声明之后的兄弟语句求值时被调用。
 */
function functionRunsAfter(
  functionPath,
  container,
  list,
  declarationIndex,
  seen
) {
  const binding = functionBindingOf(functionPath);

  if (!binding) {
    return anonymousRunsAfter(
      functionPath,
      container,
      list,
      declarationIndex,
      seen
    );
  }

  if (seen.has(binding)) {
    return true;
  }

  seen.add(binding);

  for (const reference of binding.referencePaths) {
    if (
      !reference.node ||
      !referenceIsAfter(
        reference,
        container,
        list,
        declarationIndex,
        seen,
        functionPath
      )
    ) {
      return false;
    }
  }

  return true;
}

function referenceIsAfter(
  reference,
  container,
  list,
  declarationIndex,
  seen,
  selfPath
) {
  let current = reference;

  while (current?.parentPath && current.parentPath !== container) {
    if (current.isFunction()) {
      if (current === selfPath || seen.has(current.node)) {
        return true;
      }

      return functionRunsAfter(
        current,
        container,
        list,
        declarationIndex,
        seen
      );
    }

    current = current.parentPath;
  }

  if (!current || current.parentPath !== container) {
    return false;
  }

  return list.indexOf(current.node) > declarationIndex;
}

function anonymousRunsAfter(
  functionPath,
  container,
  list,
  declarationIndex,
  seen
) {
  let current = functionPath;

  while (current?.parentPath && current.parentPath !== container) {
    if (current !== functionPath && current.isFunction()) {
      return functionRunsAfter(
        current,
        container,
        list,
        declarationIndex,
        seen
      );
    }

    current = current.parentPath;
  }

  if (!current || current.parentPath !== container) {
    return false;
  }

  return list.indexOf(current.node) > declarationIndex;
}
