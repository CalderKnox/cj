import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { isFunctionBodyBlock } from "./ast.js";
import {
  CODE_ARGUMENTS,
  CODE_BLOCK_FUNCTION,
  CODE_DELETE_IDENTIFIER,
  CODE_DELETE_MEMBER,
  CODE_DUPLICATE_PARAMETERS,
  CODE_EVAL,
  CODE_LEGACY_OCTAL,
  CODE_NESTED_THIS,
  CODE_NEW_TARGET,
  CODE_RESERVED_IDENTIFIER,
  CODE_UNDECLARED_ASSIGNMENT,
  CODE_UNSUPPORTED_BODY,
  CODE_WITH_STATEMENT,
  GUARD_CLASS_SYNTAX,
  GUARD_DYNAMIC_SCOPE,
  GUARD_SLOPPY_THIS,
  GUARD_STRICT_MODE,
  STRICT_RESERVED,
} from "./constants.js";
import { reject } from "./decisions.js";

/**
 * 构造器 / 方法体的 strict-mode 差异守卫。
 *
 * class body 是 strict；原函数可能是 sloppy。这里逐项拒绝会改变行为的
 * 用法（`arguments` 别名、未声明赋值、`with`、直接 `eval`、块级函数、
 * 旧式八进制等）。
 */
export function hasSimpleParameters(params: readonly t.Node[]) {
  if (!Array.isArray(params)) {
    return false;
  }

  const names = new Set();

  for (const param of params) {
    if (!t.isIdentifier(param)) {
      return false;
    }

    if (param.name === "arguments" || param.name === "eval") {
      return false;
    }

    if (STRICT_RESERVED.has(param.name)) {
      return false;
    }

    if (names.has(param.name)) {
      return false;
    }

    names.add(param.name);
  }

  return true;
}

/**
 * class 声明的绑定名在 strict mode 下是否合法（`eval` / `arguments` /
 * 严格保留字在 class 声明中都是早期语法错误）。
 */
export function hasStrictBindingName(name: string) {
  return name !== "eval" && name !== "arguments" && !STRICT_RESERVED.has(name);
}

/**
 * 分析构造器 / 方法体中的严格模式差异与不支持语法。
 *
 */
export function analyzeFunctionBody(functionPath: NodePath<t.Function>) {
  let issue: ReturnType<typeof reject> | null = null;

  const bodyPath = functionPath.get("body");

  if (!bodyPath?.node) {
    return reject(GUARD_STRICT_MODE, CODE_UNSUPPORTED_BODY);
  }

  bodyPath.traverse({
    Identifier(path) {
      if (issue) {
        return;
      }

      const name = path.node.name;
      const bindingIdentifier = Boolean(path.isBindingIdentifier());

      if (bindingIdentifier) {
        if (
          name === "arguments" ||
          name === "eval" ||
          STRICT_RESERVED.has(name)
        ) {
          issue = reject(GUARD_STRICT_MODE, CODE_RESERVED_IDENTIFIER);
        }

        return;
      }

      if (!path.isReferencedIdentifier()) {
        return;
      }

      if (name === "arguments") {
        issue = reject(GUARD_STRICT_MODE, CODE_ARGUMENTS);
        return;
      }

      if (STRICT_RESERVED.has(name)) {
        issue = reject(GUARD_STRICT_MODE, CODE_RESERVED_IDENTIFIER);
      }
    },
    WithStatement() {
      issue ??= reject(GUARD_DYNAMIC_SCOPE, CODE_WITH_STATEMENT);
    },
    CallExpression(path) {
      if (issue) {
        return;
      }

      const callee = path.get("callee");

      if (callee.isIdentifier({ name: "eval" })) {
        issue = reject(GUARD_DYNAMIC_SCOPE, CODE_EVAL);
      }
    },
    AssignmentExpression(path) {
      if (issue) {
        return;
      }

      if (hasUndeclaredAssignmentTarget(path.node.left, path.scope)) {
        issue = reject(GUARD_STRICT_MODE, CODE_UNDECLARED_ASSIGNMENT);
      }
    },
    ForInStatement(path) {
      if (issue) {
        return;
      }

      if (hasUndeclaredAssignmentTarget(path.node.left, path.scope)) {
        issue = reject(GUARD_STRICT_MODE, CODE_UNDECLARED_ASSIGNMENT);
      }
    },
    ForOfStatement(path) {
      if (issue) {
        return;
      }

      if (hasUndeclaredAssignmentTarget(path.node.left, path.scope)) {
        issue = reject(GUARD_STRICT_MODE, CODE_UNDECLARED_ASSIGNMENT);
      }
    },
    UpdateExpression(path) {
      if (issue) {
        return;
      }

      const argument = path.get("argument");

      if (
        argument.isIdentifier() &&
        !argument.scope.getBinding(argument.node.name)
      ) {
        issue = reject(GUARD_STRICT_MODE, CODE_UNDECLARED_ASSIGNMENT);
      }
    },
    UnaryExpression(path) {
      if (issue || path.node.operator !== "delete") {
        return;
      }

      const argument = path.get("argument");

      if (argument.isIdentifier()) {
        issue = reject(GUARD_STRICT_MODE, CODE_DELETE_IDENTIFIER);
        return;
      }

      // strict 模式下删除不可配置属性会抛 TypeError，sloppy 只返回 false。
      if (
        argument.isMemberExpression() ||
        argument.isOptionalMemberExpression()
      ) {
        issue = reject(GUARD_STRICT_MODE, CODE_DELETE_MEMBER);
      }
    },
    MetaProperty() {
      issue ??= reject(GUARD_STRICT_MODE, CODE_NEW_TARGET);
    },
    NumericLiteral(path) {
      if (issue) {
        return;
      }

      // 旧式八进制 / 前导零字面量在 strict / class body 中是语法错误。
      const raw = path.node.extra?.raw;

      if (typeof raw === "string" && /^0[0-9]/.test(raw)) {
        issue = reject(GUARD_STRICT_MODE, CODE_LEGACY_OCTAL);
      }
    },
    StringLiteral(path) {
      const raw = path.node.extra?.raw;

      if (!issue && typeof raw === "string" && hasLegacyOctalEscape(raw)) {
        issue = reject(GUARD_STRICT_MODE, CODE_LEGACY_OCTAL);
      }
    },
    DirectiveLiteral(path) {
      const raw = path.node.extra?.raw;

      if (!issue && typeof raw === "string" && hasLegacyOctalEscape(raw)) {
        issue = reject(GUARD_STRICT_MODE, CODE_LEGACY_OCTAL);
      }
    },
    FunctionDeclaration(path) {
      if (issue) {
        return;
      }

      // 函数作用域顶层的函数声明在 strict / sloppy 下行为一致；块级
      // 函数声明有 Annex B 差异，必须拒绝。
      if (!isFunctionBodyBlock(path.parentPath)) {
        issue = reject(GUARD_STRICT_MODE, CODE_BLOCK_FUNCTION);
      }
    },
    AwaitExpression() {
      issue ??= reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_BODY);
    },
    YieldExpression() {
      issue ??= reject(GUARD_CLASS_SYNTAX, CODE_UNSUPPORTED_BODY);
    },
    Function(path) {
      if (issue) {
        return;
      }

      if (hasDuplicateParameterNames(path.node.params)) {
        issue = reject(GUARD_STRICT_MODE, CODE_DUPLICATE_PARAMETERS);
      }
    },
    ThisExpression(path) {
      if (issue) {
        return;
      }

      if (isNestedFunctionThis(path, functionPath)) {
        issue = reject(GUARD_SLOPPY_THIS, CODE_NESTED_THIS);
      }
    },
  });

  return issue;
}

/**
 * class body 的 strict 模式会沿词法嵌套传递给内部普通函数：原本 sloppy
 * 的嵌套函数在改写后变成 strict，未绑定接收者调用时 `this` 由 global
 * 变为 undefined。箭头函数继承外层 this，嵌套 class 原本就已是 strict，
 * 两者不构成差异。
 */
function isNestedFunctionThis(
  path: NodePath,
  outerFunction: NodePath<t.Function>
) {
  let current = path.parentPath;
  let crossedFunction = false;
  let insideClass = false;

  while (current && current.node !== outerFunction.node) {
    if (current.isClassDeclaration?.() || current.isClassExpression?.()) {
      insideClass = true;
    }

    if (current.isFunction?.() && !current.isArrowFunctionExpression?.()) {
      crossedFunction = true;
    }

    current = current.parentPath;
  }

  return crossedFunction && !insideClass;
}

/** `\1`..`\9` / `\0<digit>` 是 legacy octal escape；`\0` 本身允许。 */
function hasLegacyOctalEscape(raw: string) {
  return /\\(?:[1-9]|0[0-9])/.test(raw);
}

/** strict 模式禁止重复形参名（sloppy 简单形参列表允许）。 */
function hasDuplicateParameterNames(params: readonly t.Node[]) {
  const names = new Set<string>();

  for (const param of params) {
    for (const name of Object.keys(t.getBindingIdentifiers(param))) {
      if (names.has(name)) {
        return true;
      }

      names.add(name);
    }
  }

  return false;
}

/**
 * 赋值目标（含解构 / `for-in` / `for-of` 左值）是否会写入未声明标识符。
 *
 * sloppy 模式下这会创建全局属性；class body 是 strict，会直接抛
 * ReferenceError，因此必须拒绝。未知形态 fail-closed。
 */
function hasUndeclaredAssignmentTarget(
  target: t.Node | null | undefined,
  scope: Scope
): boolean {
  if (!target) {
    return false;
  }

  if (t.isIdentifier(target)) {
    return !scope.getBinding(target.name);
  }

  if (
    t.isMemberExpression(target) ||
    t.isOptionalMemberExpression(target) ||
    t.isVariableDeclaration(target)
  ) {
    return false;
  }

  if (t.isAssignmentPattern(target)) {
    return hasUndeclaredAssignmentTarget(target.left, scope);
  }

  if (t.isRestElement(target)) {
    return hasUndeclaredAssignmentTarget(target.argument, scope);
  }

  if (t.isArrayPattern(target)) {
    return target.elements.some((element) =>
      hasUndeclaredAssignmentTarget(element, scope)
    );
  }

  if (t.isObjectPattern(target)) {
    return target.properties.some((property) => {
      if (t.isRestElement(property)) {
        return hasUndeclaredAssignmentTarget(property.argument, scope);
      }

      if (t.isObjectProperty(property)) {
        return hasUndeclaredAssignmentTarget(property.value, scope);
      }

      return false;
    });
  }

  return true;
}
