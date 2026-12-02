import * as t from "@babel/types";

const BLOCK_TYPES = new Set(["Program", "BlockStatement", "StaticBlock"]);

/**
 * 判断一个表达式是否位于 **directive prologue** 位置。
 *
 * Babel 把真正的 directive 放在 `directives` 里，body 中位于开头的
 * 字符串表达式语句（例如 `("use strict");`）在重新生成时会丢掉括号，
 * 从而在下一次解析时变成真正的 directive。任何把表达式替换成字符串
 * 字面量的 pass 都必须避开这个位置。
 */
export function isInDirectivePrologue(expressionPath) {
  const statementPath = expressionPath.parentPath;

  if (!statementPath || !statementPath.isExpressionStatement()) {
    return false;
  }

  const blockPath = statementPath.parentPath;

  if (!blockPath || !BLOCK_TYPES.has(blockPath.node.type)) {
    return false;
  }

  const { body } = blockPath.node;
  const index = body.indexOf(statementPath.node);

  if (index === -1) {
    return false;
  }

  for (let i = 0; i < index; i++) {
    const statement = body[i];

    if (
      !t.isExpressionStatement(statement) ||
      !t.isStringLiteral(statement.expression)
    ) {
      return false;
    }
  }

  return true;
}

/** 将表达式替换为字符串字面量是否会意外制造 directive。 */
export function canReplaceWithStringLiteral(expressionPath, replacement) {
  return !(
    t.isStringLiteral(replacement) && isInDirectivePrologue(expressionPath)
  );
}

/**
 * 保护 **带括号** 的 prologue 字符串。
 *
 *     ("use strict");   // 不是 directive
 *     x = 1;
 *
 * 经过 Babel 重新生成后括号会丢失，下一轮解析就会变成真正的
 * `"use strict"` directive。这里把它改写成 `(0, "use strict");`，
 * 既保持非 directive 语义，又保持求值结果。
 */
export function protectParenthesizedPrologueStrings(programPath) {
  protectBlock(programPath.node);

  programPath.traverse({
    "BlockStatement|StaticBlock"(blockPath) {
      protectBlock(blockPath.node);
    },
  });
}

/** 将 directive 保护逻辑包装成标准 Babel plugin。 */
export function protectDirectives() {
  return {
    name: "protect-parenthesized-prologue-strings",
    visitor: {
      Program: {
        exit(programPath) {
          protectParenthesizedPrologueStrings(programPath);
        },
      },
    },
  };
}

function protectBlock(blockNode) {
  const { body } = blockNode;

  if (!Array.isArray(body)) {
    return;
  }

  for (const statement of body) {
    if (
      !t.isExpressionStatement(statement) ||
      !t.isStringLiteral(statement.expression)
    ) {
      break;
    }

    if (statement.expression.extra?.parenthesized) {
      statement.expression = t.sequenceExpression([
        t.numericLiteral(0),
        t.stringLiteral(statement.expression.value),
      ]);
    }
  }
}
