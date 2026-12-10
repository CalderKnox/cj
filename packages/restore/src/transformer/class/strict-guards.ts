import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { isFunctionBodyBlock } from "./ast.js";
import {
  CODE_ARGUMENTS,
  CODE_BLOCK_FUNCTION,
  CODE_DELETE_IDENTIFIER,
  CODE_EVAL,
  CODE_LEGACY_OCTAL,
  CODE_NEW_TARGET,
  CODE_RESERVED_IDENTIFIER,
  CODE_UNDECLARED_ASSIGNMENT,
  CODE_UNSUPPORTED_BODY,
  CODE_WITH_STATEMENT,
  GUARD_CLASS_SYNTAX,
  GUARD_DYNAMIC_SCOPE,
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
        if (name === "arguments" || STRICT_RESERVED.has(name)) {
          issue = reject(GUARD_STRICT_MODE, CODE_RESERVED_IDENTIFIER);
        }

        return;
      }

      if (!path.isReferencedIdentifier()) {
        return;
      }

      if (name === "arguments") {
        issue = reject(GUARD_STRICT_MODE, CODE_ARGUMENTS);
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

      const left = path.get("left");

      if (left.isIdentifier() && !left.scope.getBinding(left.node.name)) {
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

      if (path.get("argument").isIdentifier()) {
        issue = reject(GUARD_STRICT_MODE, CODE_DELETE_IDENTIFIER);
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
      if (issue) {
        return;
      }

      // `\1`..`\9` / `\0<digit>` 是 legacy octal escape；`\0` 本身允许。
      const raw = path.node.extra?.raw;

      if (typeof raw === "string" && /\\(?:[1-9]|0[0-9])/.test(raw)) {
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
  });

  return issue;
}
