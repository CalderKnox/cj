import type { NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";
import { isImmutableExpressionNameBinding } from "@cj/core/utils/scope.js";

import { flattenSequenceExpression } from "../expression/index.js";
import { isProgramCompletionPosition } from "../statement/completion-value.js";
import {
  isInDirectivePrologue,
  isInEffectiveDirectivePrologue,
  isStatementListParent,
  isStringLiteralExpression,
  replaceStatementWithStatements,
} from "../statement/index.js";
import {
  isAfterUnconditionalTerminator,
  isLintSafeStatementExpression,
} from "../statement/lint-safe.js";

/**
 * 声明 / 赋值 / 初始化的单一化。
 *
 * 目标规范形：
 * - 一条 `VariableDeclaration` 只含一个 declarator；
 * - 一条 `ExpressionStatement` 只做一次赋值，且不含逗号运算符；
 * - 每个 declarator 只保留自己的初始化器。
 *
 * 变换：
 *
 *     var a = 1, b = 2;        → var a = 1; var b = 2;
 *     let a = 1, b = 2;        → let a = 1; let b = 2;
 *     if (c) var a = 1, b = 2; → if (c) { var a = 1; var b = 2; }
 *     a = b = c = 1;           → c = 1; b = c; a = b;
 *     a = 1, b = 2;            → a = 1; b = 2;
 *     foo(), bar();            → foo(); bar();
 *
 * 安全边界：
 * - 出现直接 `eval` / `with` 时整体跳过：它们可以观察 completion value
 *   或动态解析标识符；
 * - 声明拆分只处理 `var` / `let` / `const`，跳过 `export`、`for` 头部、
 *   `for-in/of` 左侧、label 与 TS `declare`；
 * - 非语句列表位置（如 `if (c) var ...`）只拆 `var`，并用 BlockStatement
 *   包住；`let` / `const` 在该位置本来就不是合法单语句；
 * - 链式赋值只拆“所有目标都是函数局部 Identifier 绑定”的链。局部标识符
 *   读取不会被 getter / Proxy 观察，因此 `b = c; a = b;` 与
 *   `a = b = c;` 的求值顺序、写入次数和 completion value 一致；
 * - 成员表达式、解构目标、全局绑定、`arguments`、复合赋值（`+=` 等）
 *   一律不拆；
 * - 逗号表达式只在 **ExpressionStatement** 位置拆分。拆分后最后一个元素
 *   仍是最后一条语句，因此 Program / block 的 completion value 不变；
 * - directive prologue 中首元素是字符串字面量的逗号表达式保持原样：拆成
 *   独立语句会把它变成真正的 directive，改变严格模式语义；普通嵌套块与
 *   class static block 没有 directive prologue，仍可正常拆分；
 * - `(0, "use strict")` 这类 protectDirectives 生成的保护序列保持原样：
 *   拆分虽然语义不变，但会新增 `no-unused-expressions` 诊断；
 * - 位于无条件终止语句（`return` / `throw` / `break` / `continue`）之后的
 *   不可达语句保持原样：拆分不会改变语义，只会把一条 `no-unreachable`
 *   诊断变成多条，让差分类 lint 门禁误判为“新引入诊断”；
 * - 值仍被使用的逗号表达式（`return a, b`、实参、条件、初始化器）不在
 *   本 pass 的证明范围，保持原样。
 */
export function normalizeSingleBindings() {
  return {
    name: "normalize-single-bindings",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          const taint = collectGlobalTaint(programPath);

          if (taint.hasDirectEval || taint.hasWith) {
            return;
          }

          const declarations: NodePath<t.VariableDeclaration>[] = [];
          const assignments: {
            stmtPath: NodePath<t.ExpressionStatement>;
            statements: t.Statement[];
          }[] = [];
          const returnSequences: NodePath<t.ReturnStatement>[] = [];

          programPath.traverse({
            VariableDeclaration(declPath) {
              if (canSplitDeclaration(declPath)) {
                declarations.push(declPath);
              }
            },
            ExpressionStatement(stmtPath) {
              const statements = buildStatements(stmtPath);

              if (statements) {
                assignments.push({ stmtPath, statements });
              }
            },
            ReturnStatement(returnPath) {
              if (isSplittableReturnSequence(returnPath)) {
                returnSequences.push(returnPath);
              }
            },
          });

          for (const declPath of declarations) {
            if (!declPath.node || declPath.removed) {
              continue;
            }

            splitDeclaration(declPath);
          }

          for (const { stmtPath, statements } of assignments) {
            if (!stmtPath.node || stmtPath.removed) {
              continue;
            }

            replaceStatementWithStatements(stmtPath, statements);
          }

          for (const returnPath of returnSequences) {
            if (!returnPath.node || returnPath.removed) {
              continue;
            }

            splitReturnSequence(returnPath);
          }

          collapseVarRedeclarations(programPath);
        },
      },
    },
  };
}

/**
 * `return (e1, e2, ..., en);` 是否可以拆成
 * `e1; e2; ...; return en;`。
 *
 * 只有语句块中的 return 才可拆；前 n-1 个元素必须在**表达式语句**位置
 * 也合法且不会触发 lint（赋值 / 更新 / 调用 / new / delete 等），
 * 因此排除三元、逻辑短路与 tagged template。嵌套逗号先展平，拆分后不会
 * 残留顶层 SequenceExpression。yield / await / super / import() 保持原样，
 * 避免改变语法位置带来的边界问题。
 */
function isSplittableReturnSequence(returnPath: NodePath<t.ReturnStatement>) {
  const { node } = returnPath;

  if (!node.argument || !t.isSequenceExpression(node.argument)) {
    return false;
  }

  if (!returnPath.parentPath?.isBlockStatement()) {
    return false;
  }

  if (isAfterUnconditionalTerminator(returnPath)) {
    return false;
  }

  const elements = flattenSequenceExpression(node.argument);

  if (elements.length < 2) {
    return false;
  }

  const firstElement = elements[0];

  if (!firstElement) {
    return false;
  }

  // directive 检查放在白名单之前：字符串字面量当前不在白名单内，但显式
  // 检查让“未来放宽白名单”不会悄悄制造 `"use strict"` directive。
  if (mayIntroduceDirective(returnPath, firstElement)) {
    return false;
  }

  if (!elements.slice(0, -1).every(isLintSafeStatementExpression)) {
    return false;
  }

  return elements.every(
    (element) => !containsUnsupportedSequenceExpression(element)
  );
}

/**
 * 拆分后第一个新语句若落在 directive prologue 位置，字符串字面量会变成
 * 真正的 directive（例如凭空出现 `"use strict";`），必须保持原样。
 */
function mayIntroduceDirective(
  returnPath: NodePath<t.ReturnStatement>,
  firstElement: t.Expression
) {
  if (!t.isStringLiteral(firstElement)) {
    return false;
  }

  const block = returnPath.parentPath;

  if (!block?.isBlockStatement()) {
    return false;
  }

  const host = block.parentPath;

  if (!host?.isFunction() || host.node.body !== block.node) {
    return false;
  }

  const index = block.node.body.indexOf(returnPath.node);

  for (let i = 0; i < index; i++) {
    const statement = block.node.body[i];

    if (
      !t.isExpressionStatement(statement) ||
      !t.isStringLiteral(statement.expression)
    ) {
      return false;
    }
  }

  return true;
}

function containsUnsupportedSequenceExpression(node: t.Node) {
  let found = false;

  t.traverseFast(node, (child) => {
    if (found) {
      return;
    }

    if (
      t.isYieldExpression(child) ||
      t.isAwaitExpression(child) ||
      t.isSuper(child) ||
      child.type === "ImportExpression"
    ) {
      found = true;
    }
  });

  return found;
}

function splitReturnSequence(returnPath: NodePath<t.ReturnStatement>) {
  const argument = returnPath.node.argument;

  if (!argument) {
    return;
  }

  const elements = flattenSequenceExpression(argument);
  const statements: t.Statement[] = elements
    .slice(0, -1)
    .map((expression) => t.expressionStatement(expression));

  statements.push(t.returnStatement(elements.at(-1)));

  const [first] = statements;

  if (first) {
    t.inheritsComments(first, returnPath.node);
  }

  returnPath.replaceWithMultiple(statements);
}

/**
 * `var` 重复声明折叠成赋值。
 *
 *     var o = r[0];
 *     var o = W + o;   →   var o = r[0];  o = W + o;
 *
 * `var` 绑定在进入函数 / Program 时已经创建，重复声明没有运行时效果；
 * 只有初始化器是一次赋值。因此第二次声明可以改写成普通赋值。无初始化器
 * 的重复声明（`var o;`）可以直接删除。
 *
 * 安全边界：
 * - 只处理语句位置、单一简单标识符 declarator；
 * - 必须解析到**同一个** `var` Binding（不是被 let / const / 参数遮蔽）；
 * - 跳过 export / for 头部 / label / 直接 eval / with（由调用方统一跳过）；
 * - 初始化器所在语句若可能构成脚本完成值则保持原样：`var o = 1` 的完成值
 *   为空，改成 `o = 1` 会把完成值变成 1。
 */
function collapseVarRedeclarations(programPath: NodePath<t.Program>) {
  // 前两步的替换 / 删除让 binding 信息过期，重新爬取作用域。
  programPath.scope.crawl();

  const redeclarations: NodePath<t.VariableDeclaration>[] = [];

  programPath.traverse({
    VariableDeclaration(declPath) {
      if (isVarRedeclaration(declPath)) {
        redeclarations.push(declPath);
      }
    },
  });

  for (const declPath of redeclarations) {
    if (!declPath.node || declPath.removed) {
      continue;
    }

    collapseRedeclaration(declPath);
  }
}

function isVarRedeclaration(declPath: NodePath<t.VariableDeclaration>) {
  const { node } = declPath;

  if (node.kind !== "var" || node.declare || node.declarations.length !== 1) {
    return false;
  }

  const [declarator] = node.declarations;

  if (
    !declarator ||
    !t.isIdentifier(declarator.id) ||
    declarator.id.name === "arguments"
  ) {
    return false;
  }

  const parent = declPath.parentPath;

  if (
    !parent ||
    parent.isExportNamedDeclaration() ||
    parent.isExportDefaultDeclaration()
  ) {
    return false;
  }

  if (parent.isForStatement() && parent.node.init === node) {
    return false;
  }

  if (
    parent.isForInStatement() ||
    parent.isForOfStatement() ||
    parent.isLabeledStatement()
  ) {
    return false;
  }

  const binding = declPath.scope.getBinding(declarator.id.name);

  return Boolean(
    binding && binding.kind === "var" && binding.identifier !== declarator.id
  );
}

function collapseRedeclaration(declPath: NodePath<t.VariableDeclaration>) {
  const [declarator] = declPath.node.declarations;

  if (!declarator) {
    return;
  }

  if (!declarator.init) {
    // 没有初始化器就没有运行时效果；仅在语句列表中删除，避免破坏
    // `if (c) var o;` 这类单语句位置。
    if (isStatementListParent(declPath.parentPath)) {
      declPath.remove();
    }

    return;
  }

  if (isProgramCompletionPosition(declPath)) {
    return;
  }

  const id = declarator.id;

  if (t.isVoidPattern(id)) {
    return;
  }

  const assignment = t.expressionStatement(
    t.assignmentExpression("=", t.cloneNode(id), declarator.init)
  );

  t.inheritsComments(assignment, declPath.node);
  declPath.replaceWith(assignment);
}

/**
 * 语句是否位于同一语句列表中某个无条件终止语句之后。
 *
 * 这类语句不可达。拆分它们不会改变程序行为，却会把一条 `no-unreachable`
 * 诊断变成多条；clean 的差分类 lint 门禁按规则计数，会把这种增加误判为
 * “新引入诊断”并回退等价产物。因此保持不可达语句原样。
 */
function canSplitDeclaration(declPath: NodePath<t.VariableDeclaration>) {
  const { node } = declPath;

  if (node.declarations.length <= 1) {
    return false;
  }

  if (isAfterUnconditionalTerminator(declPath)) {
    return false;
  }

  if (node.kind !== "var" && node.kind !== "let" && node.kind !== "const") {
    return false;
  }

  if (node.declare) {
    return false;
  }

  const parent = declPath.parentPath;

  if (!parent) {
    return false;
  }

  if (
    parent.isExportNamedDeclaration() ||
    parent.isExportDefaultDeclaration()
  ) {
    return false;
  }

  if (parent.isForStatement() && parent.node.init === node) {
    return false;
  }

  if (parent.isForInStatement() || parent.isForOfStatement()) {
    return false;
  }

  if (parent.isLabeledStatement()) {
    return false;
  }

  // 语句列表里可以安全地换成多条声明；单语句位置只有 var 可以包成 block。
  return isStatementListParent(parent) || node.kind === "var";
}

function splitDeclaration(declPath: NodePath<t.VariableDeclaration>) {
  const declarations = declPath.node.declarations.map((declarator) =>
    t.variableDeclaration(declPath.node.kind, [declarator])
  );

  // 注释只保留在第一段，避免同一段注释在每条声明上重复。
  const [first] = declarations;

  if (first) {
    t.inheritsComments(first, declPath.node);
  }

  replaceStatementWithStatements(declPath, declarations);
}

/**
 * 把一条 ExpressionStatement 规范化为“一条语句一次赋值”。
 *
 * 先展平顶层逗号表达式，再对每个元素单独拆分链式赋值：
 *
 *     a = b = 1, c = 2;  → b = 1; a = b; c = 2;
 *
 * 没有可拆分内容时返回 null。
 */
function buildStatements(stmtPath: NodePath<t.ExpressionStatement>) {
  const { expression } = stmtPath.node;

  if (expression == null) {
    return null;
  }

  if (isAfterUnconditionalTerminator(stmtPath)) {
    return null;
  }

  const elements = flattenSequenceExpression(expression);

  if (elements.length > 1 && splitsIntoDirective(stmtPath, elements)) {
    return null;
  }

  const statements: t.Statement[] = [];
  let changed = elements.length > 1;

  for (const element of elements) {
    const chain = buildChainStatements(element, stmtPath.scope);

    if (chain) {
      statements.push(...chain);
      changed = true;

      continue;
    }

    statements.push(t.expressionStatement(element));
  }

  if (!changed) {
    return null;
  }

  // 注释只保留在第一段，避免同一段注释在每条新语句上重复。
  const [first] = statements;

  if (first) {
    t.inheritsComments(first, stmtPath.node);
  }

  return statements;
}

/**
 * 拆分逗号表达式是否会把字符串字面量变成 directive prologue 中的指令。
 *
 * 只有 **首元素** 是字符串时才可能制造 directive：后续元素前面已经有一条
 * 非字符串语句，prologue 已经结束。例外是 protectDirectives 生成的
 * `(0, "<string>")` 保护序列，拆分它会新增 lint 诊断，因此保持原样。
 */
function splitsIntoDirective(
  stmtPath: NodePath<t.ExpressionStatement>,
  elements: t.Expression[]
) {
  const expressionPath = stmtPath.get("expression");

  if (
    isDirectiveProtectionSequence(elements) &&
    isInDirectivePrologue(expressionPath)
  ) {
    return true;
  }

  if (!isInEffectiveDirectivePrologue(expressionPath)) {
    return false;
  }

  return isStringLiteralExpression(elements[0]);
}

/** `protectDirectives` 用来保持非 directive 语义的 `(0, "<string>")`。 */
function isDirectiveProtectionSequence(elements: t.Expression[]) {
  return (
    elements.length === 2 &&
    t.isNumericLiteral(elements[0], { value: 0 }) &&
    t.isStringLiteral(elements[1])
  );
}

/**
 * 把 `a = b = c` 拆成 `b = c; a = b;`；不满足安全条件时返回 null。
 *
 * 所有目标都必须是函数局部的简单 Identifier：局部读取不会被 getter 或
 * Proxy 观察，额外的 `b` 读取因此不可观测。
 */
function buildChainStatements(expression: t.Expression, scope: Scope) {
  if (!t.isAssignmentExpression(expression) || expression.operator !== "=") {
    return null;
  }

  const targets: t.Identifier[] = [];
  let right: t.Expression = expression;

  while (t.isAssignmentExpression(right) && right.operator === "=") {
    if (!t.isIdentifier(right.left)) {
      return null;
    }

    if (!isLocalWriteTarget(right.left, scope)) {
      return null;
    }

    targets.push(right.left);
    right = right.right;
  }

  if (targets.length < 2) {
    return null;
  }

  const statements: t.Statement[] = [];

  for (let index = targets.length - 1; index >= 0; index--) {
    const target = targets[index];
    const nextTarget = targets[index + 1];

    if (!target || (index !== targets.length - 1 && !nextTarget)) {
      continue;
    }

    const value =
      index === targets.length - 1 || !nextTarget
        ? right
        : t.cloneNode(nextTarget, true);

    statements.push(
      t.expressionStatement(
        t.assignmentExpression("=", t.cloneNode(target, true), value)
      )
    );
  }

  return statements;
}

function isLocalWriteTarget(identifier: t.Identifier, scope: Scope) {
  if (identifier.name === "arguments") {
    return false;
  }

  const binding = scope.getBinding(identifier.name);

  if (!binding) {
    return false;
  }

  // 具名函数 / 类表达式的名字绑定是不可变的：非严格模式下对具名函数
  // 表达式的写入会被静默忽略，回读得到的是函数对象而不是赋入的值。
  // 因此不能拆成“先写、后读”的形式。
  if (isImmutableExpressionNameBinding(binding)) {
    return false;
  }

  // 只允许函数内部的绑定；顶层 var 是全局对象属性，读取可能触发 getter。
  return binding.scope.getFunctionParent() != null;
}
