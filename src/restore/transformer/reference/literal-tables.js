import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
} from "../../../utils/globals.js";
import { getStaticPropertyKey } from "../expression/literal-lookup.js";
import { isInitializedBeforeRead } from "../inline/binding-initialization.js";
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
  // 别名链上的每个绑定都要检查：根表被全局改写时，别名读取同样会变。
  for (const chainBinding of table.bindings ?? new Set([binding])) {
    if (hasGlobalMutationRisk(chainBinding, guard)) {
      return null;
    }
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
      // `analyzeSafeLiteralTable` 已证明非成员引用只能是安全的常量别名
      // 初始化（`const U = T`）；别名自身的读取由它自己的候选处理。
      continue;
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
