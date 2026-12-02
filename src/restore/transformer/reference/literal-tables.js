import * as t from "@babel/types";

import { getStaticPropertyKey } from "../expression/literal-lookup.js";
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
          const candidates = [];

          programPath.traverse({
            VariableDeclarator(declaratorPath) {
              const candidate = analyze(declaratorPath);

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

function analyze(declaratorPath) {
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

    const key = getStaticPropertyKey(memberPath.node);

    if (key == null) {
      return null;
    }

    const replacement = table.resolve(key);

    if (!replacement) {
      return null;
    }

    if (!canReplaceWithStringLiteral(memberPath, replacement)) {
      return null;
    }

    replacements.push({ memberPath, replacement });
  }

  return replacements;
}

function apply(replacements) {
  for (const { memberPath, replacement } of replacements) {
    if (!memberPath.node || memberPath.removed) {
      continue;
    }

    memberPath.replaceWith(replacement);
  }
}
