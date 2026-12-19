import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isNonWritableGlobalBinding,
} from "@cj/core/utils/scope.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { hasShadowingArgumentsBinding } from "./arguments-alias.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import {
  processAssignmentTarget,
  processConditionalValue,
  processExpression,
  processWithoutFold,
} from "./constant-propagation-evaluator.js";
import type { EvaluationContext } from "./constant-propagation-evaluator.js";
import {
  processPatternExpressions,
  isObservableScriptGlobalBinding,
} from "./constant-propagation-guards.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";

const ABRUPT_TYPES = new Set([
  "ReturnStatement",
  "ThrowStatement",
  "BreakStatement",
  "ContinueStatement",
]);

const ABRUPT_SELECTOR =
  "ReturnStatement|ThrowStatement|BreakStatement|ContinueStatement";

interface SharedContext {
  taint: ReturnType<typeof collectGlobalTaint>;
  captured: ReadonlySet<Binding>;
  memberWrites: ReadonlySet<string>;
}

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
        exit(programPath: NodePath<t.Program>) {
          // 结构 pass 可能刚改写过 AST，先刷新绑定信息再建立环境。
          programPath.scope.crawl();

          const taint = collectGlobalTaint(programPath);

          if (taint.hasDirectEval || taint.hasWith) {
            return;
          }

          // 必须在 Program.exit 执行：switch dispatcher 还原等结构 pass 会
          // 依赖 `switch (state)` 这类可识别形态，不能被提前折叠掉。
          const shared: SharedContext = {
            taint,
            captured: collectCapturedBindings(programPath),
            // 脚本顶层 var / 函数声明是全局对象属性；成员写可绕过局部环境，
            // 因此这些绑定不能参与常量传播（否则会把已被改写的值折成初值）。
            memberWrites: collectGlobalMemberWrites(programPath),
          };

          programPath.traverse({
            Function: {
              exit(functionPath: NodePath<t.Function>) {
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

function processFunction(path: NodePath<t.Function>, shared: SharedContext) {
  // sloppy 模式下 arguments 与参数互相别名，任意 member 写都可能改写参数。
  if (usesArguments(path)) {
    return;
  }

  const body = path.get("body");
  const ctx = createContext(shared);

  if (body.isBlockStatement()) {
    processStatements(body.get("body"), ctx);
  } else {
    // SAFETY: an arrow function's non-block body is an expression path.
    processExpression(body as NodePath, ctx);
  }
}

function usesArguments(path: NodePath<t.Function>) {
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

      if (hasShadowingArgumentsBinding(identifierPath)) {
        return;
      }

      found = true;
    },
  });

  return found;
}

function createContext(shared: SharedContext) {
  return {
    env: new Map<Binding, LiteralValue>(),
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

function cloneContext(ctx: EvaluationContext) {
  return { ...ctx, env: new Map(ctx.env) };
}

const processStatements: (
  statementPaths: NodePath[],
  ctx: EvaluationContext
) => boolean = (statementPaths, ctx) => {
  for (const statementPath of statementPaths) {
    if (processStatement(statementPath, ctx)) {
      return true;
    }
  }

  return false;
};

/** 该语句是否使当前块剩余部分不可达 */
const processStatement: (path: NodePath, ctx: EvaluationContext) => boolean = (
  path,
  ctx
) => {
  if (path.isBlockStatement()) {
    return processStatements(path.get("body"), ctx);
  }

  if (path.isExpressionStatement()) {
    processExpression(path.get("expression"), ctx);

    return false;
  }

  if (path.isVariableDeclaration()) {
    processVariableDeclaration(path, ctx);

    return false;
  }

  if (path.isReturnStatement() || path.isThrowStatement()) {
    if (path.node.argument) {
      // SAFETY: return/throw argument slots hold expression paths.
      processExpression(path.get("argument") as NodePath, ctx);
    }

    return true;
  }

  if (path.isBreakStatement() || path.isContinueStatement()) {
    return true;
  }

  if (path.isIfStatement()) {
    return processIf(path, ctx);
  }

  if (
    path.isForStatement() ||
    path.isForInStatement() ||
    path.isForOfStatement() ||
    path.isWhileStatement() ||
    path.isDoWhileStatement()
  ) {
    processLoop(path, ctx);

    return false;
  }

  if (path.isSwitchStatement()) {
    processSwitch(path, ctx);

    return false;
  }

  if (path.isTryStatement()) {
    processTry(path, ctx);

    return false;
  }

  if (path.isLabeledStatement()) {
    const bodyPath = path.get("body");

    processStatement(bodyPath, ctx);

    // `break label` / `break outer` 会跳过标签体剩余语句并落到标签之后；
    // 标签体末尾的环境状态不能代表所有到达路径。循环 / switch 的早退由
    // processLoop / processSwitch 自行剔除写入绑定，其余标签体清空环境。
    if (labeledBodyMayExit(bodyPath)) {
      ctx.env.clear();
    }

    return false;
  }

  if (path.isClassDeclaration()) {
    // superClass / 计算键 / static block 可能在声明时执行用户代码
    clearCaptured(ctx);
    ctx.env.clear();

    return false;
  }

  if (path.isFunctionDeclaration()) {
    return false;
  }

  if (path.isExportNamedDeclaration()) {
    if (path.node.declaration) {
      // SAFETY: an export declaration slot holds a statement-level declaration.
      processStatement(path.get("declaration") as NodePath, ctx);
    }

    return false;
  }

  if (path.isExportDefaultDeclaration()) {
    const declaration = path.get("declaration");

    if (declaration.isClassDeclaration()) {
      processStatement(declaration, ctx);
    } else if (!declaration.isFunctionDeclaration()) {
      processExpression(declaration, ctx);
    }

    return false;
  }

  return false;
};

function processVariableDeclaration(
  path: NodePath<t.VariableDeclaration>,
  ctx: EvaluationContext
) {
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

function processDeclarator(
  path: NodePath<t.VariableDeclarator>,
  kind: t.VariableDeclaration["kind"],
  tdz: Set<Binding> | null,
  ctx: EvaluationContext
) {
  const id = path.get("id");
  const init = path.get("init");
  const initNode = init.node;

  if (!initNode) {
    // 裸 `let a;` 虽然会把 a 初始化为 undefined，但把它纳入环境会让
    // 声明合并等后续 pass 的 TDZ 判断依赖本 pass；这里保守地不跟踪。
    return;
  }

  if (!id.isIdentifier()) {
    // 解构会执行用户代码：对象 getter / Proxy / Symbol.iterator 都可能在
    // 初始化时改写被嵌套函数捕获的绑定。这里与未知调用一样标记外部副作用
    // 并清空捕获绑定，否则后续会把陈旧常量折进去。
    processExpression(init, ctx);
    // 解构模式的计算键 / 默认值已由 processDeclaratorPattern 按源码顺序处理。
    invalidatePatternBindings(id, ctx);
    clearCaptured(ctx);
    ctx.externalEffects = true;
    ctx.unsafeWrite = true;

    return;
  }

  const binding = id.scope.getBinding(id.node.name) ?? null;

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

  const observableGlobal =
    binding != null &&
    isObservableScriptGlobalBinding(binding, ctx.taint, ctx.memberWrites);

  if (binding) {
    if (
      info.known &&
      !observableGlobal &&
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

  // 全局属性的中间自写可能被访问器 / 成员写观察到，不能随初始化器折叠删除。
  if (observableGlobal && child.hasWrite) {
    return;
  }

  const literal = toLiteralNode(info.value);

  if (!literal || sameLiteral(initNode, literal)) {
    return;
  }

  if (!canReplaceWithStringLiteral(init, literal)) {
    return;
  }

  init.replaceWith(literal);
}

function collectDeclarationBindings(
  declarationPath: NodePath<t.VariableDeclaration>
) {
  const bindings = new Set<Binding>();

  for (const declaratorPath of declarationPath.get("declarations")) {
    const binding = declaratorBinding(declaratorPath);

    if (binding) {
      bindings.add(binding);
    }
  }

  return bindings;
}

function declaratorBinding(declaratorPath: NodePath<t.VariableDeclarator>) {
  const id = declaratorPath.get("id");

  if (!id.isIdentifier()) {
    return null;
  }

  return id.scope.getBinding(id.node.name) ?? null;
}

function invalidatePatternBindings(
  patternPath: NodePath,
  ctx: EvaluationContext
) {
  for (const name of Object.keys(t.getBindingIdentifiers(patternPath.node))) {
    const binding = patternPath.scope.getBinding(name);

    if (binding) {
      ctx.env.delete(binding);
    }
  }
}

function processIf(path: NodePath<t.IfStatement>, ctx: EvaluationContext) {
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
    ? // SAFETY: the alternate slot holds an expression-statement path when present.
      processStatement(path.get("alternate") as NodePath, alternateCtx)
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

function processLoop(path: NodePath, ctx: EvaluationContext) {
  const written = collectWrittenBindings(path);

  // collectWrittenBindings 只遍历子孙节点，根节点的 for-in / for-of 左值
  // 不在遍历结果里；必须单独登记，否则循环后的读取会沿用旧常量。
  if (path.isForInStatement() || path.isForOfStatement()) {
    addTargetBindings(path.get("left"), written);
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);

  if (path.isForStatement()) {
    processForStatement(path, ctx, written);
  } else if (path.isWhileStatement()) {
    const loopCtx = cloneContext(ctx);
    processExpression(path.get("test"), loopCtx);
    processStatement(path.get("body"), loopCtx);
  } else if (path.isDoWhileStatement()) {
    // do-while 首次 body 先于 test 求值；test 写入不能回流到 body，body 写入
    // 也不能当作 test 的输入。两者从已剔除循环写入的基环境独立求值。
    const bodyCtx = cloneContext(ctx);
    processStatement(path.get("body"), bodyCtx);
    const testCtx = cloneContext(ctx);
    processExpression(path.get("test"), testCtx);
  } else if (path.isForInStatement() || path.isForOfStatement()) {
    processExpression(path.get("right"), ctx);
    const loopCtx = cloneContext(ctx);
    // right 只求值一次，但其中的写入可能命中循环体也会改写的绑定；
    // 这些绑定在后续迭代中的值不再等于 right 刚写入的值。
    pruneBindings(loopCtx, written);
    processLoopLeft(path.get("left"), loopCtx);
    processStatement(path.get("body"), loopCtx);
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);
}

function processForStatement(
  path: NodePath<t.ForStatement>,
  ctx: EvaluationContext,
  written: Set<Binding>
) {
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
    // test 在每轮 body / update 之前求值，其无条件写入对同轮两者都可见。
    // SAFETY: a for-statement test slot is an expression path.
    processExpression(path.get("test") as NodePath, loopCtx);
  }

  // update 在 body 之后执行：其写入不能污染首次迭代的 body；body 的写入
  // 同样不在首轮 update 之前。两者使用独立环境副本。
  const bodyCtx = cloneContext(loopCtx);
  const updateCtx = cloneContext(loopCtx);

  // SAFETY: a for-statement body slot is a statement path.
  processStatement(path.get("body") as NodePath, bodyCtx);

  if (path.node.update) {
    // SAFETY: a for-statement update slot is an expression path.
    processExpression(path.get("update") as NodePath, updateCtx);
  }
}

/**
 * 非循环 / 非 switch 的标签体是否包含跳出该标签体的 `break` / `continue`。
 *
 * 只检查带标签的跳转；无标签跳转若出现在标签体内必然由更内层循环 /
 * switch 捕获。标签体内部的嵌套函数 / 类静态区域不共享外层标签。
 */
function labeledBodyMayExit(bodyPath: NodePath | null | undefined) {
  if (!bodyPath?.node || bodyPath.isLoop() || bodyPath.isSwitchStatement()) {
    return false;
  }

  const innerLabels = new Set<string>();

  bodyPath.traverse({
    Function(inner) {
      inner.skip();
    },
    Class(inner) {
      inner.skip();
    },
    LabeledStatement(inner) {
      innerLabels.add(inner.node.label.name);
    },
  });

  let exits = false;

  bodyPath.traverse({
    Function(inner) {
      inner.skip();
    },
    Class(inner) {
      inner.skip();
    },
    BreakStatement(inner) {
      if (inner.node.label && !innerLabels.has(inner.node.label.name)) {
        exits = true;
      }
    },
    ContinueStatement(inner) {
      if (inner.node.label && !innerLabels.has(inner.node.label.name)) {
        exits = true;
      }
    },
  });

  return exits;
}

function processLoopLeft(path: NodePath, ctx: EvaluationContext) {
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
    // 与声明解构一致：先让模式绑定退出环境，再按源码顺序处理计算键与
    // 有条件默认值，避免默认值里的写入被当成必然发生。
    invalidatePatternBindings(path, ctx);
    processPatternExpressions(path, ctx, processConditionalValue);

    return;
  }

  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    processAssignmentTarget(path, ctx);

    return;
  }

  processExpression(path, ctx);
}

function processSwitch(
  path: NodePath<t.SwitchStatement>,
  ctx: EvaluationContext
) {
  // 保留 `switch (state)` 形态：dispatcher 还原 pass 可能依赖它，且这里
  // 折叠判别式并不会带来额外收益。仍然处理其副作用（共享 env）。
  processWithoutFold(path.get("discriminant"), ctx);

  const written = collectWrittenBindings(path);
  pruneBindings(ctx, written);
  clearCaptured(ctx);

  for (const casePath of path.get("cases")) {
    const caseCtx = cloneContext(ctx);

    if (casePath.node.test) {
      // SAFETY: a switch-case test slot holds an expression path when present.
      processExpression(casePath.get("test") as NodePath, caseCtx);
    }

    processStatements(casePath.get("consequent"), caseCtx);
  }

  pruneBindings(ctx, written);
  clearCaptured(ctx);
}

function processTry(path: NodePath<t.TryStatement>, ctx: EvaluationContext) {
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
      // SAFETY: a catch clause param slot is a binding pattern path.
      const param = handler.get("param") as NodePath;

      invalidatePatternBindings(param, catchCtx);
      processPatternExpressions(param, catchCtx, processConditionalValue);
    }

    processStatement(handler.get("body"), catchCtx);
  }

  clearCaptured(ctx);

  if (finalizer.node) {
    processStatement(finalizer, ctx);
  }
}

function collectWrittenBindings(path: NodePath) {
  const written = new Set<Binding>();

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

function addTargetBindings(targetPath: NodePath, written: Set<Binding>) {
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

function pruneBindings(ctx: EvaluationContext, bindings: ReadonlySet<Binding>) {
  for (const binding of bindings) {
    ctx.env.delete(binding);
  }
}

function clearCaptured(ctx: EvaluationContext) {
  for (const binding of ctx.captured) {
    ctx.env.delete(binding);
  }
}

function containsAbrupt(path: NodePath) {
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

function intersectEnvs(
  first: Map<Binding, LiteralValue>,
  second: Map<Binding, LiteralValue>
) {
  const result = new Map<Binding, LiteralValue>();

  for (const [binding, value] of first) {
    if (second.has(binding) && Object.is(second.get(binding), value)) {
      result.set(binding, value);
    }
  }

  return result;
}

function sameLiteral(left: t.Node, right: t.Node) {
  if (left.type !== right.type) {
    return false;
  }

  if (right.type === "StringLiteral" && left.type === "StringLiteral") {
    return left.value === right.value;
  }

  if (right.type === "BooleanLiteral" && left.type === "BooleanLiteral") {
    return left.value === right.value;
  }

  if (right.type === "NumericLiteral" && left.type === "NumericLiteral") {
    return Object.is(left.value, right.value);
  }

  if (right.type === "NullLiteral") {
    return true;
  }

  if (right.type === "BigIntLiteral" && left.type === "BigIntLiteral") {
    return left.value === right.value;
  }

  if (right.type === "UnaryExpression" && left.type === "UnaryExpression") {
    return (
      left.operator === right.operator &&
      left.argument?.type === "NumericLiteral" &&
      right.argument?.type === "NumericLiteral" &&
      Object.is(left.argument.value, right.argument.value)
    );
  }

  return false;
}
