import * as t from "@babel/types";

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

    // 读取必须可证明发生在表初始化之后：`read(); const T = [...]` 里的
    // `T.x` 会抛 TDZ（或读到 var 的 undefined），不能折成表里的值。
    if (!isInitializedBeforeRead(binding, memberPath)) {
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
  const binding = functionBinding(functionPath);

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

function functionBinding(functionPath) {
  const { node } = functionPath;

  if (t.isFunctionDeclaration(node) && node.id) {
    return (
      functionPath.scope.getBinding(node.id.name) ??
      functionPath.parentPath?.scope.getBinding(node.id.name) ??
      null
    );
  }

  const parent = functionPath.parentPath;

  if (parent?.isVariableDeclarator() && t.isIdentifier(parent.node.id)) {
    return parent.scope.getBinding(parent.node.id.name) ?? null;
  }

  return null;
}
