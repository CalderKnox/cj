import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

const BLOCK_TYPES = new Set(["Program", "BlockStatement", "StaticBlock"]);

type DirectiveBodyNode = t.Program | t.BlockStatement | t.StaticBlock;

/**
 * 判断一个表达式是否位于 **directive prologue** 位置。
 *
 * Babel 把真正的 directive 放在 `directives` 里，body 中位于开头的
 * 字符串表达式语句（例如 `("use strict");`）在重新生成时会丢掉括号，
 * 从而在下一次解析时变成真正的 directive。任何把表达式替换成字符串
 * 字面量的 pass 都必须避开这个位置。
 */
export function isInDirectivePrologue(expressionPath: NodePath) {
  const statementPath = expressionPath.parentPath;

  if (!statementPath || !statementPath.isExpressionStatement()) {
    return false;
  }

  const blockPath = statementPath.parentPath;

  if (!blockPath || !isDirectiveBodyNode(blockPath.node)) {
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
export function canReplaceWithStringLiteral(
  expressionPath: NodePath,
  replacement: t.Node
) {
  return !(
    t.isStringLiteral(replacement) && isInDirectivePrologue(expressionPath)
  );
}

/**
 * 判断节点是否是字符串字面量表达式（含括号包裹的字符串）。
 *
 * Babel 默认不生成 ParenthesizedExpression 节点，而是用
 * `extra.parenthesized` 标记；两种形态都要识别，因为生成器会丢掉括号，
 * 让 `("use strict")` 重新解析成 directive。
 */
export function isStringLiteralExpression(node: t.Node | null | undefined) {
  const expression = t.isParenthesizedExpression(node) ? node.expression : node;

  return t.isStringLiteral(expression);
}

/**
 * 判断表达式是否位于 **真正会生效** 的 directive prologue：Program 或
 * 函数体开头。
 *
 * Babel 只为 Program 与函数体解析 `directives`；普通 `BlockStatement` 与
 * class `StaticBlock` 没有 directive 语义，其中的首字符串不会改变严格
 * 模式，因此可以安全地拆分。
 */
export function isInEffectiveDirectivePrologue(expressionPath: NodePath) {
  if (!isInDirectivePrologue(expressionPath)) {
    return false;
  }

  const blockPath = expressionPath.parentPath?.parentPath;

  return isDirectiveHostBlock(blockPath ?? null);
}

/** 该块是否拥有真正生效的 directive prologue（Program / 函数体）。 */
function isDirectiveHostBlock(
  blockPath: NodePath | null | undefined
): blockPath is NodePath<t.Program | t.BlockStatement> {
  if (!blockPath) {
    return false;
  }

  if (blockPath.isProgram()) {
    return true;
  }

  if (!blockPath.isBlockStatement()) {
    return false;
  }

  const hostPath = blockPath.parentPath;

  return Boolean(
    hostPath?.isFunction() && hostPath.node.body === blockPath.node
  );
}

/** 是否为字符串字面量表达式语句（生成器可能丢掉括号）。 */
function isStringExpressionStatement(node: t.Node | null | undefined) {
  return Boolean(
    node &&
    t.isExpressionStatement(node) &&
    isStringLiteralExpression(node.expression)
  );
}

/**
 * 判断表达式是否位于 **忽略某条将被删除的语句后** 的有效 directive
 * prologue。
 *
 * 声明合并会把 `var` 下移到赋值点；如果声明语句随后被删除，它之前的
 * 字符串语句可能被提升为函数体 / Program 的首语句。这里模拟删除后的
 * 语句列表，供调用方在改写前判断。
 */
export function isInEffectiveDirectivePrologueIgnoring(
  statementPath: NodePath,
  excludedNode: t.Node
) {
  const blockPath = statementPath.parentPath;

  if (!isDirectiveHostBlock(blockPath)) {
    return false;
  }

  const body = blockPath.node.body;
  const statement = statementPath.node;

  if (!t.isStatement(statement)) {
    return false;
  }

  const index = body.indexOf(statement);

  if (index === -1) {
    return false;
  }

  for (let i = 0; i < index; i++) {
    if (body[i] === excludedNode) {
      continue;
    }

    if (!isStringExpressionStatement(body[i])) {
      return false;
    }
  }

  return true;
}

/**
 * 删除该语句是否会把紧随其后的字符串字面量语句提升为 directive。
 *
 * 条件：所在块是 Program / 函数体；该语句之前的语句全部是字符串表达式
 * 语句（或为空）；下一条语句正是字符串表达式语句。删除后这条字符串会
 * 进入 directive prologue，重新 parse 时可能变成真正的指令。
 */
export function removalPromotesDirective(statementPath: NodePath) {
  const blockPath = statementPath.parentPath;

  if (!isDirectiveHostBlock(blockPath)) {
    return false;
  }

  const body = blockPath.node.body;
  const statement = statementPath.node;

  if (!t.isStatement(statement)) {
    return false;
  }

  const index = body.indexOf(statement);

  if (index === -1) {
    return false;
  }

  for (let i = 0; i < index; i++) {
    if (!isStringExpressionStatement(body[i])) {
      return false;
    }
  }

  return isStringExpressionStatement(body[index + 1]);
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
export function protectParenthesizedPrologueStrings(
  programPath: NodePath<t.Program>
) {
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
        exit(programPath: NodePath<t.Program>) {
          protectParenthesizedPrologueStrings(programPath);
        },
      },
    },
  };
}

function protectBlock(blockNode: DirectiveBodyNode) {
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

function isDirectiveBodyNode(node: t.Node): node is DirectiveBodyNode {
  return BLOCK_TYPES.has(node.type);
}
