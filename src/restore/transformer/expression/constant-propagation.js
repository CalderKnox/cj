import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "../../../utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isNonWritableGlobalBinding,
} from "../../../utils/scope.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import {
  processAssignmentTarget,
  processExpression,
  processWithoutFold,
} from "./constant-propagation-evaluator.js";
import { toLiteralNode } from "./literal-node.js";

const ABRUPT_TYPES = new Set([
  "ReturnStatement",
  "ThrowStatement",
  "BreakStatement",
  "ContinueStatement",
]);

const ABRUPT_SELECTOR =
  "ReturnStatement|ThrowStatement|BreakStatement|ContinueStatement";

/**
 * 局部常量传播。
 *
 * 在同一个函数作用域内按语句顺序维护“绑定 → 原始字面量”的环境：
 *
 *     var a = "abcdef";
 *     a = a.slice(0, 4);   // a → "abcd"
 *     use(a);              // → use("abcd")
 *
 * 也处理初始化器内部的赋值链（`var a = (a = "...").slice(...)`）：只要
 * 初始化器的全部副作用都只是对正在声明的这个 `var` 赋值、且求值结果
 * 已知，就整体折叠成字面量。这样上面的例子会被折叠两次。
 *
 * 安全边界：
 * - 只在同一函数 / Program 的直线语句序列内传播；分支做环境交集，循环
 *   在进入前剔除可能被改写的绑定；
 * - 未知调用、成员读取、迭代、spread、`in` / `instanceof` 等可能触发
 *   用户代码的位置会清除“被闭包捕获”的绑定；
 * - 直接 `eval`、`with`、`arguments` 别名（sloppy 参数映射）存在时跳过；
 * - `let` / `const` 初始化器中的任意赋值都不做整体折叠（TDZ 可能会抛）；
 * - 只折叠白名单内的纯字符串方法，且 `String.prototype.<name>` 未被改写。
 */
export function foldLocalConstants() {
  return {
    name: "fold-local-constants",
    visitor: {
      Program: {
        exit(programPath) {
          // 结构 pass 可能刚改写过 AST，先刷新绑定信息再建立环境。
          programPath.scope.crawl();

          const taint = collectGlobalTaint(programPath);

          if (taint.hasDirectEval || taint.hasWith) {
            return;
          }

          // 必须在 Program.exit 执行：switch dispatcher 还原等结构 pass 会
          // 依赖 `switch (state)` 这类可识别形态，不能被提前折叠掉。
          const shared = {
            taint,
            captured: collectCapturedBindings(programPath),
            // 脚本顶层 var / 函数声明是全局对象属性；成员写可绕过局部环境，
            // 因此这些绑定不能参与常量传播（否则会把已被改写的值折成初值）。
            memberWrites: collectGlobalMemberWrites(programPath),
          };

          programPath.traverse({
            Function: {
              exit(functionPath) {
                processFunction(functionPath, shared);
              },
            },
          });

          processStatements(programPath.get("body"), createContext(shared));
        },
      },
    },
  };
}

function processFunction(path, shared) {
  // sloppy 模式下 arguments 与参数互相别名，任意 member 写都可能改写参数。
  if (usesArguments(path)) {
    return;
  }

  const body = path.get("body");
  const ctx = createContext(shared);

  if (body.isBlockStatement()) {
    processStatements(body.get("body"), ctx);
  } else {
    processExpression(body, ctx);
  }
}

function usesArguments(path) {
  let found = false;

  path.traverse({
    Function(inner) {
      if (!inner.isArrowFunctionExpression()) {
        inner.skip();
      }
    },
    Identifier(identifierPath) {
      if (identifierPath.node.name !== "arguments") {
        return;
      }

      if (!identifierPath.isReferencedIdentifier()) {
        return;
      }

      if (identifierPath.scope.getBinding("arguments")) {
        return;
      }

      found = true;
    },
  });

  return found;
}

function createContext(shared) {
  return {
    env: new Map(),
    taint: shared.taint,
    captured: shared.captured,
    memberWrites: shared.memberWrites,
    target: null,
    tdz: null,
    externalEffects: false,
    hasWrite: false,
    unsafeWrite: false,
  };
}

function cloneContext(ctx) {
  return { ...ctx, env: new Map(ctx.env) };
}

function processStatements(statementPaths, ctx) {
  for (const statementPath of statementPaths) {
    if (processStatement(statementPath, ctx)) {
      return true;
    }
  }

  return false;
}

/** @returns {boolean} 该语句是否使当前块剩余部分不可达 */
function processStatement(path, ctx) {
  switch (path.node.type) {
    case "BlockStatement": {
      return processStatements(path.get("body"), ctx);
    }

    case "ExpressionStatement": {
      processExpression(path.get("expression"), ctx);

      return false;
    }

    case "VariableDeclaration": {
      processVariableDeclaration(path, ctx);

      return false;
    }

    case "ReturnStatement":
    case "ThrowStatement": {
      if (path.node.argument) {
        processExpression(path.get("argument"), ctx);
      }

      return true;
    }

    case "BreakStatement":
    case "ContinueStatement": {
      return true;
    }

    case "IfStatement": {
      return processIf(path, ctx);
    }

    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement": {
      processLoop(path, ctx);

      return false;
    }

    case "SwitchStatement": {
      processSwitch(path, ctx);

      return false;
    }

    case "TryStatement": {
      processTry(path, ctx);

      return false;
    }

    case "LabeledStatement": {
      processStatement(path.get("body"), ctx);

      return false;
    }

    case "ClassDeclaration": {
      // superClass / 计算键 / static block 可能在声明时执行用户代码
      clearCaptured(ctx);
      ctx.env.clear();

      return false;
    }

    case "FunctionDeclaration": {
      return false;
    }

    case "ExportNamedDeclaration": {
      if (path.node.declaration) {
        processStatement(path.get("declaration"), ctx);
      }

      return false;
    }

    case "ExportDefaultDeclaration": {
      const declaration = path.get("declaration");

      if (declaration.isClassDeclaration()) {
        processStatement(declaration, ctx);
      } else if (!declaration.isFunctionDeclaration()) {
        processExpression(declaration, ctx);
      }

      return false;
    }

    default: {
      return false;
    }
  }
}

function processVariableDeclaration(path, ctx) {
  const { kind } = path.node;
  const pending = kind === "var" ? null : collectDeclarationBindings(path);

  for (const declaratorPath of path.get("declarations")) {
    const current = declaratorBinding(declaratorPath);
    const tdz = pending ? new Set(pending) : null;

    if (tdz && current) {
      tdz.add(current);
    }

    processDeclarator(declaratorPath, kind, tdz, ctx);

    if (pending && current) {
      pending.delete(current);
    }
  }
}

function processDeclarator(path, kind, tdz, ctx) {
  const id = path.get("id");
  const init = path.get("init");

  if (!init.node) {
    // 裸 `let a;` 虽然会把 a 初始化为 undefined，但把它纳入环境会让
    // 声明合并等后续 pass 的 TDZ 判断依赖本 pass；这里保守地不跟踪。
    return;
  }

  if (!id.isIdentifier()) {
    // 解构会执行用户代码：对象 getter / Proxy / Symbol.iterator 都可能在
    // 初始化时改写被嵌套函数捕获的绑定。这里与未知调用一样标记外部副作用
    // 并清空捕获绑定，否则后续会把陈旧常量折进去。
    processExpression(init, ctx);
    invalidatePatternBindings(id, ctx);
    clearCaptured(ctx);
    ctx.externalEffects = true;
    ctx.unsafeWrite = true;

    return;
  }

  const binding = id.scope.getBinding(id.node.name);

  const child = {
    ...ctx,
    target: binding,
    tdz,
    externalEffects: false,
    hasWrite: false,
    unsafeWrite: false,
  };

  const info = processExpression(init, child);

  // 分支 / 逗号表达式可能替换 child.env（交集），需要同步回父环境，
  // 否则父环境会继续持有分支前的陈旧值。
  ctx.env = child.env;
  ctx.externalEffects = ctx.externalEffects || child.externalEffects;
  ctx.hasWrite = ctx.hasWrite || child.hasWrite;
  ctx.unsafeWrite = ctx.unsafeWrite || child.unsafeWrite;

  if (binding) {
    if (
      info.known &&
      !isNonWritableGlobalBinding(binding) &&
      !isGlobalBindingWritableByDynamicCode(binding, ctx.taint)
    ) {
      ctx.env.set(binding, info.value);
    } else {
      ctx.env.delete(binding);
    }
  }

  if (!info.known || child.externalEffects || child.unsafeWrite) {
    return;
  }

  if (kind !== "var" && child.hasWrite) {
    return;
  }

  const literal = toLiteralNode(info.value);

  if (!literal || sameLiteral(init.node, literal)) {
    return;
  }

  if (!canReplaceWithStringLiteral(init, literal)) {
    return;
  }

  init.replaceWith(literal);
}

function collectDeclarationBindings(declarationPath) {
  const bindings = new Set();

  for (const declaratorPath of declarationPath.get("declarations")) {
    const binding = declaratorBinding(declaratorPath);

    if (binding) {
      bindings.add(binding);
    }
  }

  return bindings;
}

function declaratorBinding(declaratorPath) {
  const id = declaratorPath.get("id");

  if (!id.isIdentifier()) {
    return null;
  }

  return id.scope.getBinding(id.node.name);
}

function invalidatePatternBindings(patternPath, ctx) {
  for (const name of Object.keys(t.getBindingIdentifiers(patternPath.node))) {
    const binding = patternPath.scope.getBinding(name);

    if (binding) {
      ctx.env.delete(binding);
    }
  }

  patternPath.traverse({
    AssignmentPattern(assignmentPath) {
      processExpression(assignmentPath.get("right"), ctx);
    },
  });
}

function processIf(path, ctx) {
  const test = processExpression(path.get("test"), ctx);

  if (test.known) {
    const branch = test.value ? path.get("consequent") : path.get("alternate");

    if (branch.node) {
      processStatement(branch, ctx);
    }

    if (containsAbrupt(path)) {
      ctx.env.clear();
    }

    return false;
  }

  const consequentCtx = cloneContext(ctx);
  const alternateCtx = cloneContext(ctx);

  const consequentAbrupt = processStatement(
    path.get("consequent"),
    consequentCtx
  );

  const alternateAbrupt = path.node.alternate
    ? processStatement(path.get("alternate"), alternateCtx)
    : false;

  ctx.env = intersectEnvs(consequentCtx.env, alternateCtx.env);
  ctx.externalEffects =
    ctx.externalEffects ||
    consequentCtx.externalEffects ||
    alternateCtx.externalEffects;
  ctx.hasWrite =
    ctx.hasWrite || consequentCtx.hasWrite || alternateCtx.hasWrite;

  if (consequentAbrupt || alternateAbrupt || containsAbrupt(path)) {
    ctx.env.clear();
  }

  return false;
}

function processLoop(path, ctx) {
  const written = collectWrittenBindings(path);

  // collectWrittenBindings 只遍历子孙节点，根节点的 for-in / for-of 左值
  // 不在遍历结果里；必须单独登记，否则循环后的读取会沿用旧常量。
  if (path.isForInStatement() || path.isForOfStatement()) {
    addTargetBindings(path.get("left"), written);
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);

  switch (path.node.type) {
    case "ForStatement": {
      processForStatement(path, ctx, written);
      break;
    }

    case "WhileStatement":
    case "DoWhileStatement": {
      const loopCtx = cloneContext(ctx);
      processExpression(path.get("test"), loopCtx);
      processStatement(path.get("body"), loopCtx);
      break;
    }

    case "ForInStatement":
    case "ForOfStatement": {
      processExpression(path.get("right"), ctx);
      const loopCtx = cloneContext(ctx);
      processLoopLeft(path.get("left"), loopCtx);
      processStatement(path.get("body"), loopCtx);
      break;
    }

    default: {
      break;
    }
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);
}

function processForStatement(path, ctx, written) {
  const init = path.get("init");

  if (init.node) {
    if (init.isVariableDeclaration()) {
      processStatement(init, ctx);
    } else {
      processExpression(init, ctx);
    }
  }

  // init 在循环前只执行一次；其余部分每轮都会重新求值。凡是循环内被改写
  // 的绑定，都不能用 init 的值去折叠 test / update / body。
  const loopCtx = cloneContext(ctx);
  pruneBindings(loopCtx, written);

  if (path.node.test) {
    processExpression(path.get("test"), loopCtx);
  }

  if (path.node.update) {
    processExpression(path.get("update"), loopCtx);
  }

  processStatement(path.get("body"), loopCtx);
}

function processLoopLeft(path, ctx) {
  if (path.isVariableDeclaration()) {
    processStatement(path, ctx);

    return;
  }

  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);

    if (binding) {
      ctx.env.delete(binding);
    }

    return;
  }

  if (path.isObjectPattern() || path.isArrayPattern()) {
    invalidatePatternBindings(path, ctx);

    return;
  }

  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    processAssignmentTarget(path, ctx);

    return;
  }

  processExpression(path, ctx);
}

function processSwitch(path, ctx) {
  // 保留 `switch (state)` 形态：dispatcher 还原 pass 可能依赖它，且这里
  // 折叠判别式并不会带来额外收益。仍然处理其副作用（共享 env）。
  processWithoutFold(path.get("discriminant"), ctx);

  const written = collectWrittenBindings(path);
  pruneBindings(ctx, written);
  clearCaptured(ctx);

  for (const casePath of path.get("cases")) {
    const caseCtx = cloneContext(ctx);

    if (casePath.node.test) {
      processExpression(casePath.get("test"), caseCtx);
    }

    processStatements(casePath.get("consequent"), caseCtx);
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);
}

function processTry(path, ctx) {
  const block = path.get("block");
  const handler = path.get("handler");
  const finalizer = path.get("finalizer");

  const written = collectWrittenBindings(block);

  if (handler.node) {
    for (const binding of collectWrittenBindings(handler)) {
      written.add(binding);
    }
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);

  processStatement(block, cloneContext(ctx));

  if (handler.node) {
    const catchCtx = cloneContext(ctx);

    if (handler.node.param) {
      invalidatePatternBindings(handler.get("param"), catchCtx);
    }

    processStatement(handler.get("body"), catchCtx);
  }

  clearCaptured(ctx);

  if (finalizer.node) {
    processStatement(finalizer, ctx);
  }
}

function collectWrittenBindings(path) {
  const written = new Set();

  path.traverse({
    Function(inner) {
      inner.skip();
    },
    AssignmentExpression(expressionPath) {
      addTargetBindings(expressionPath.get("left"), written);
    },
    UpdateExpression(expressionPath) {
      addTargetBindings(expressionPath.get("argument"), written);
    },
    VariableDeclarator(declaratorPath) {
      for (const name of Object.keys(
        t.getBindingIdentifiers(declaratorPath.node.id)
      )) {
        const binding = declaratorPath.scope.getBinding(name);

        if (binding) {
          written.add(binding);
        }
      }
    },
    ForInStatement(statementPath) {
      addTargetBindings(statementPath.get("left"), written);
    },
    ForOfStatement(statementPath) {
      addTargetBindings(statementPath.get("left"), written);
    },
  });

  return written;
}

function addTargetBindings(targetPath, written) {
  if (targetPath.isIdentifier()) {
    const binding = targetPath.scope.getBinding(targetPath.node.name);

    if (binding) {
      written.add(binding);
    }

    return;
  }

  for (const name of Object.keys(t.getBindingIdentifiers(targetPath.node))) {
    const binding = targetPath.scope.getBinding(name);

    if (binding) {
      written.add(binding);
    }
  }
}

function pruneBindings(ctx, bindings) {
  for (const binding of bindings) {
    ctx.env.delete(binding);
  }
}

function clearCaptured(ctx) {
  for (const binding of ctx.captured) {
    ctx.env.delete(binding);
  }
}

function containsAbrupt(path) {
  if (!path.node) {
    return false;
  }

  if (ABRUPT_TYPES.has(path.node.type)) {
    return true;
  }

  let found = false;
  path.traverse({
    Function(inner) {
      inner.skip();
    },
    [ABRUPT_SELECTOR]() {
      found = true;
    },
  });

  return found;
}

function intersectEnvs(first, second) {
  const result = new Map();

  for (const [binding, value] of first) {
    if (second.has(binding) && Object.is(second.get(binding), value)) {
      result.set(binding, value);
    }
  }

  return result;
}

function sameLiteral(left, right) {
  if (left.type !== right.type) {
    return false;
  }

  switch (right.type) {
    case "StringLiteral":
    case "BooleanLiteral": {
      return left.value === right.value;
    }

    case "NumericLiteral": {
      return Object.is(left.value, right.value);
    }

    case "NullLiteral": {
      return true;
    }

    case "BigIntLiteral": {
      return left.value === right.value;
    }

    case "UnaryExpression": {
      return (
        left.operator === right.operator &&
        left.argument?.type === "NumericLiteral" &&
        right.argument?.type === "NumericLiteral" &&
        Object.is(left.argument.value, right.argument.value)
      );
    }

    default: {
      return false;
    }
  }
}
