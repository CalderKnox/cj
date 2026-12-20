import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { CallNode } from "./call-shape.js";
import { isClassNode, isFunctionNode } from "./op-ast.js";
import { accessPathOf } from "./references.js";
import {
  asStatementPath,
  isExpressionType,
  pathArray,
  staticName,
} from "./taint-ast.js";
import { calleeIdentity, taintPolicyOf } from "./taint-spec.js";
import {
  cloneInfo,
  cloneState,
  emptyInfo,
  joinInfo,
  joinState,
  lookupPath,
  lookupRead,
  markPropagated,
  makeSource,
  overrideKey,
  stateEqual,
  writePath,
} from "./taint-state.js";
import type {
  TaintAnalysisContext,
  TaintCFGNode,
  TaintEvaluationContext,
  TaintFunctionCFG,
  TaintInfo,
  TaintReferenceIndex,
  TaintSharedContext,
} from "./taint-types.js";

/** 表达式求值、CFG 迁移与单调不动点求解；sink 报告与过程间摘要位于其他 taint-* 模块。 */

type EvalExpr = (
  path: NodePath<t.Node | null> | null | undefined,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) => TaintInfo;

/** 求值一个表达式的污点，并执行其中内嵌赋值的状态副作用。 */
export const evalExpr: EvalExpr = (path, state, ctx) => {
  if (!path?.node) {
    return emptyInfo();
  }
  const { node } = path;

  if (isFunctionNode(node)) {
    return emptyInfo();
  }

  if (isClassNode(node)) {
    evalClass(path, state, ctx);
    return emptyInfo();
  }

  switch (node.type) {
    case "Identifier": {
      return lookupRead(accessPathOf(path, ctx.table), node.name, state, ctx);
    }

    case "ThisExpression": {
      return lookupPath("this", state);
    }

    case "ParenthesizedExpression":
    case "TypeCastExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "TSInstantiationExpression": {
      return evalExpr(path.get("expression"), state, ctx);
    }

    case "MemberExpression":
    case "OptionalMemberExpression": {
      const accessPath = accessPathOf(path, ctx.table);

      if (accessPath) {
        evaluateMemberChainSideEffects(path, state, ctx);
        return lookupRead(accessPath, staticName(node), state, ctx);
      }
      const objectInfo = evalExpr(path.get("object"), state, ctx);

      if (node.computed) {
        evalMaybeSkipped(
          path.get("property"),
          state,
          ctx,
          node.type === "OptionalMemberExpression"
        );
      }
      return joinInfo(objectInfo, { ...emptyInfo(), unknown: true });
    }

    case "CallExpression":
    case "NewExpression":
    case "OptionalCallExpression": {
      // SAFETY: the switch discriminant establishes one of the three call-node shapes.
      return evalCall(path as EvalCallPath, state, ctx);
    }

    case "AssignmentExpression": {
      // SAFETY: the switch discriminant establishes an assignment expression.
      return evalAssignment(
        path as NodePath<t.AssignmentExpression>,
        state,
        ctx
      );
    }

    case "UpdateExpression": {
      // SAFETY: the switch discriminant establishes an update expression.
      return evalUpdate(path as NodePath<t.UpdateExpression>, state, ctx);
    }

    case "BinaryExpression": {
      return joinInfo(
        evalExpr(path.get("left"), state, ctx),
        evalExpr(path.get("right"), state, ctx)
      );
    }

    case "LogicalExpression": {
      // SAFETY: the switch discriminant establishes a logical expression.
      return evalLogical(path as NodePath<t.LogicalExpression>, state, ctx);
    }

    case "ConditionalExpression": {
      // SAFETY: the switch discriminant establishes a conditional expression.
      return evalConditional(
        path as NodePath<t.ConditionalExpression>,
        state,
        ctx
      );
    }

    case "SequenceExpression": {
      return unionPaths(pathArray(path.get("expressions")), state, ctx);
    }

    case "UnaryExpression":
    case "AwaitExpression":
    case "YieldExpression":
    case "SpreadElement": {
      return evalExpr(node.argument ? path.get("argument") : null, state, ctx);
    }

    case "TemplateLiteral": {
      return unionPaths(pathArray(path.get("expressions")), state, ctx);
    }

    case "TaggedTemplateExpression": {
      const tagInfo = evalExpr(path.get("tag"), state, ctx);
      const quasi = path.get("quasi");
      const quasiInfo = unionPaths(
        quasi?.node?.expressions ? pathArray(quasi.get("expressions")) : [],
        state,
        ctx
      );
      return joinInfo(tagInfo, quasiInfo);
    }

    case "ArrayExpression": {
      return unionPaths(pathArray(path.get("elements")), state, ctx);
    }

    case "ObjectExpression": {
      // SAFETY: the switch discriminant establishes an object expression.
      return evalObject(path as NodePath<t.ObjectExpression>, state, ctx);
    }

    case "AssignmentPattern": {
      return evalMaybeSkipped(path.get("right"), state, ctx, true);
    }

    default: {
      return emptyInfo();
    }
  }
};

type EvalCallPath = NodePath<CallNode>;

function unionPaths(
  paths: readonly NodePath<t.Node | null>[],
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  let info = emptyInfo();

  for (const path of paths) {
    if (!path?.node) {
      continue;
    }

    // SAFETY: an argument path with a node resolves to an evaluable AST node.
    const target = (
      path.node.type === "SpreadElement" ? path.get("argument") : path
    ) as NodePath<t.Node>;

    info = joinInfo(info, evalExpr(target, state, ctx));
  }
  return info;
}

function replaceState(
  target: Map<string, TaintInfo>,
  source: ReadonlyMap<string, TaintInfo>
) {
  target.clear();

  for (const [accessPath, info] of source) {
    target.set(accessPath, info);
  }
}

/** 条件表达式只有一支会执行：两支各自求值后 join，避免干净写入覆盖污点。 */
function evalConditional(
  path: NodePath<t.ConditionalExpression>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const testInfo = evalExpr(path.get("test"), state, ctx);
  const consequentState = cloneState(state);
  const consequentInfo = evalExpr(path.get("consequent"), consequentState, ctx);
  const alternateState = cloneState(state);
  const alternateInfo = evalExpr(path.get("alternate"), alternateState, ctx);

  replaceState(state, joinState(consequentState, alternateState));
  return joinInfo(testInfo, joinInfo(consequentInfo, alternateInfo));
}

/** 逻辑表达式右侧短路时可能不执行：按“可能执行”合并两侧状态。 */
function evalLogical(
  path: NodePath<t.LogicalExpression>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const leftInfo = evalExpr(path.get("left"), state, ctx);
  const skippedState = cloneState(state);
  const evaluatedState = cloneState(state);
  const rightInfo = evalExpr(path.get("right"), evaluatedState, ctx);

  replaceState(state, joinState(skippedState, evaluatedState));
  return joinInfo(leftInfo, rightInfo);
}

function evalObject(
  path: NodePath<t.ObjectExpression>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  let info = emptyInfo();

  for (const property of path.get("properties")) {
    if (!property?.node) {
      continue;
    }

    if (t.isSpreadElement(property.node)) {
      info = joinInfo(info, evalExpr(property.get("argument"), state, ctx));
    } else {
      if (property.node.computed) {
        evalExpr(property.get("key"), state, ctx);
      }

      if (t.isObjectProperty(property.node)) {
        info = joinInfo(info, evalExpr(property.get("value"), state, ctx));
      }
    }
  }
  return info;
}

function evalCall(
  path: EvalCallPath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const callee = calleeIdentity(path, ctx.table);
  // JS 先求值 callee（含成员 receiver 与计算键），再求值实参；callee 中的
  // 赋值等副作用必须写回状态，否则后续读取会漏掉污点。
  const receiver = evaluateCallee(path.get("callee"), state, ctx);
  const skipped =
    path.node.type === "OptionalCallExpression" ? cloneState(state) : null;
  const argumentPaths = path.get("arguments");
  const argumentInfos = argumentPaths.map((argument) => {
    // SAFETY: an argument path with a node resolves to an evaluable AST node.
    const target = (
      argument.node.type === "SpreadElement"
        ? argument.get("argument")
        : argument
    ) as NodePath<t.Node>;
    return evalExpr(target, state, ctx);
  });

  if (skipped) {
    replaceState(state, joinState(skipped, state));
  }
  const policy = taintPolicyOf(callee, ctx.spec);
  ctx.observer?.onCall?.({
    path,
    policy,
    arguments: argumentInfos,
    nodeId: ctx.currentNodeId,
    loc: path.node.loc ?? ctx.currentLoc ?? null,
  });

  if (policy.sanitized) {
    const sanitized: TaintInfo = {
      sources: new Set(),
      provenance: [],
      unknown: false,
      sanitized: true,
    };
    return sanitized;
  }
  let result = policy.source
    ? makeSource(policy.source, policy.sourceLabel, path.node.loc, ctx)
    : emptyInfo();
  const argumentTaint = argumentInfos.reduce<TaintInfo>(
    (accumulated, info) =>
      joinInfo(
        accumulated,
        markPropagated(
          info,
          ctx.currentNodeId,
          callee.accessPath ?? callee.name ?? "<call>"
        )
      ),
    emptyInfo()
  );

  result = joinInfo(result, argumentTaint);

  // 方法调用可能把 receiver 上的污点带到返回值：`cookie.trim()`、`arr.join()`。
  if (receiver.sources.size > 0 || receiver.unknown) {
    result = joinInfo(
      result,
      markPropagated(receiver, ctx.currentNodeId, "<receiver>")
    );
  }
  const override = ctx.callOverrides?.get(
    overrideKey(ctx.cfg, ctx.currentNodeId)
  );

  if (override) {
    result = joinInfo(
      result,
      markPropagated(override, ctx.currentNodeId, "<return>")
    );
  }

  if (!policy.source && (result.sources.size > 0 || result.unknown)) {
    result = { ...result, unknown: true, sanitized: false };
  }
  return result;
}

function evaluateCallee(
  calleePath: NodePath<t.Node | null> | null | undefined,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const node = calleePath?.node;

  if (!calleePath || !node) {
    return emptyInfo();
  }

  if (
    node.type === "MemberExpression" ||
    node.type === "OptionalMemberExpression"
  ) {
    const receiver = evalExpr(calleePath.get("object"), state, ctx);

    if (node.computed) {
      evalMaybeSkipped(
        calleePath.get("property"),
        state,
        ctx,
        node.type === "OptionalMemberExpression"
      );
    }
    return receiver;
  }

  // 非成员 callee（序列表达式 / 嵌套调用等）可能带赋值等副作用。
  evalExpr(calleePath, state, ctx);
  return emptyInfo();
}

/** 静态访问路径只读取绑定表，但仍需执行对象链中计算键的副作用。 */
function evaluateMemberChainSideEffects(
  path: NodePath<t.Node | null> | null | undefined,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  let current: NodePath<t.Node | null> | null | undefined = path;
  const computedKeys: [NodePath<t.Node | null>, boolean][] = [];

  while (
    current?.node &&
    (current.node.type === "MemberExpression" ||
      current.node.type === "OptionalMemberExpression")
  ) {
    if (current.node.computed) {
      computedKeys.push([
        current.get("property"),
        current.node.type === "OptionalMemberExpression",
      ]);
    }

    current = current.get("object");
  }

  // 对象链由内向外求值：内层计算键先于外层。
  for (let index = computedKeys.length - 1; index >= 0; index -= 1) {
    const entry = computedKeys[index];

    if (entry) {
      evalMaybeSkipped(entry[0], state, ctx, entry[1]);
    }
  }
}

/** 可选链可能短路：被跳过的子表达式副作用按“可能执行”合并状态。 */
function evalMaybeSkipped(
  path: NodePath<t.Node | null> | null | undefined,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext,
  skipped: boolean
) {
  if (!skipped) {
    return evalExpr(path, state, ctx);
  }
  const before = cloneState(state);
  const info = evalExpr(path, state, ctx);
  replaceState(state, joinState(before, state));
  return info;
}

const LOGICAL_ASSIGNMENT_OPERATORS = new Set(["&&=", "||=", "??="]);
const THROWN_KEY = "\u0000thrown";

function evalAssignment(
  path: NodePath<t.AssignmentExpression>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const { node } = path;
  const leftPath = path.get("left");
  const directMember =
    leftPath.node?.type === "MemberExpression" ||
    leftPath.node?.type === "OptionalMemberExpression";
  const accessPath = accessPathOf(leftPath, ctx.table);

  // 简单成员赋值先求值 LHS 引用（对象 / 计算键），再求值 RHS。
  if (directMember) {
    evaluateTargetEffects(leftPath, state, ctx);
  }

  // 复合赋值在 RHS 求值前读取左值旧值。
  const previous =
    node.operator === "=" ? null : lookupRead(accessPath, null, state, ctx);
  const skipped = LOGICAL_ASSIGNMENT_OPERATORS.has(node.operator)
    ? cloneState(state)
    : null;
  const rightInfo = evalExpr(path.get("right"), state, ctx);
  const info = previous ? joinInfo(previous, rightInfo) : rightInfo;
  const sourcePath = directMember
    ? null
    : accessPathOf(path.get("right"), ctx.table);

  writeTarget(leftPath, cloneInfo(info), state, ctx, !directMember, sourcePath);

  if (skipped) {
    replaceState(state, joinState(skipped, state));
  }
  return info;
}

function evalUpdate(
  path: NodePath<t.UpdateExpression>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const argumentPath = path.get("argument");
  const accessPath = accessPathOf(argumentPath, ctx.table);

  evaluateTargetEffects(argumentPath, state, ctx);
  const name = t.isIdentifier(argumentPath.node)
    ? argumentPath.node.name
    : null;
  const info = lookupRead(accessPath, name, state, ctx);

  writePath(state, accessPath, info);
  return info;
}

/** 求值赋值目标成员表达式的对象 / 计算键（副作用写回状态）。 */
function evaluateTargetEffects(
  path: NodePath<t.Node | null> | null | undefined,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const node = path?.node;

  if (
    !path ||
    !node ||
    (node.type !== "MemberExpression" &&
      node.type !== "OptionalMemberExpression")
  ) {
    return;
  }
  const objectPath = path.get("object");

  if (
    objectPath?.node &&
    objectPath.node.type !== "Identifier" &&
    objectPath.node.type !== "ThisExpression"
  ) {
    evalExpr(objectPath, state, ctx);
  }

  if (node.computed) {
    evalExpr(path.get("property"), state, ctx);
  }
}

function writeTarget(
  path: NodePath<t.Node | null> | null | undefined,
  info: TaintInfo,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext,
  evaluateMemberEffects = true,
  sourcePath: string | null = null
) {
  const node = path?.node;

  if (!node) {
    return;
  }

  switch (node.type) {
    case "Identifier":
    case "MemberExpression":
    case "OptionalMemberExpression": {
      if (
        node.type === "MemberExpression" ||
        node.type === "OptionalMemberExpression"
      ) {
        if (evaluateMemberEffects) {
          evaluateTargetEffects(path, state, ctx);
        }
        const accessPath = accessPathOf(path, ctx.table);
        const name = staticName(node);

        writePath(state, accessPath, info);
        ctx.observer?.onWrite?.({
          path: node,
          accessPath: accessPath ?? (name ? `[*].${name}` : null),
          name,
          info,
          nodeId: ctx.currentNodeId,
          loc: node.loc ?? ctx.currentLoc ?? null,
        });
        return;
      }

      writePath(state, accessPathOf(path, ctx.table), info);
      return;
    }

    case "ParenthesizedExpression": {
      writeTarget(
        path.get("expression"),
        info,
        state,
        ctx,
        evaluateMemberEffects,
        sourcePath
      );
      return;
    }

    case "AssignmentPattern": {
      // SAFETY: the switch discriminant establishes an assignment pattern.
      const patternPath = path as NodePath<t.AssignmentPattern>;
      const leftPath = patternPath.get("left");
      const leftMember = leftPath.node?.type === "MemberExpression";

      if (leftMember) {
        evaluateTargetEffects(leftPath, state, ctx);
      }
      const rightPath = patternPath.get("right");
      const defaultInfo = rightPath?.node
        ? evalMaybeSkipped(rightPath, state, ctx, true)
        : emptyInfo();
      const boundInfo = joinInfo(info, defaultInfo);
      writeTarget(leftPath, boundInfo, state, ctx, !leftMember, sourcePath);
      return;
    }

    case "RestElement": {
      // SAFETY: the switch discriminant establishes a rest element.
      const restPath = path as NodePath<t.RestElement>;
      writeTarget(restPath.get("argument"), info, state, ctx, true, sourcePath);
      return;
    }

    case "ArrayPattern": {
      // SAFETY: the switch discriminant establishes an array pattern.
      const arrayPath = path as NodePath<t.ArrayPattern>;

      for (const element of pathArray(arrayPath.get("elements"))) {
        if (element?.node) {
          writeTarget(element, info, state, ctx);
        }
      }
      return;
    }

    case "ObjectPattern": {
      // SAFETY: the switch discriminant establishes an object pattern.
      const objectPath = path as NodePath<t.ObjectPattern>;

      for (const property of pathArray(objectPath.get("properties"))) {
        if (!property?.node) {
          continue;
        }
        if (property.node.type === "RestElement") {
          writeTarget(property.get("argument"), info, state, ctx);
        } else {
          if (
            property.node.type === "ObjectProperty" &&
            property.node.computed
          ) {
            evalExpr(property.get("key"), state, ctx);
          }
          const key =
            property.node.type === "ObjectProperty"
              ? staticName(property.node)
              : null;
          const nextPath =
            sourcePath && key != null ? `${sourcePath}.${key}` : null;
          const childInfo =
            nextPath && info.sources.size === 0
              ? joinInfo(info, lookupRead(nextPath, key, state, ctx))
              : info;
          writeTarget(
            property.get("value"),
            childInfo,
            state,
            ctx,
            true,
            nextPath
          );
        }
      }
      return;
    }

    case "VariableDeclaration": {
      // SAFETY: the switch discriminant establishes a variable declaration.
      const declarationPath = path as NodePath<t.VariableDeclaration>;

      for (const declarator of pathArray(declarationPath.get("declarations"))) {
        if (declarator?.node) {
          writeTarget(declarator.get("id"), info, state, ctx, true, sourcePath);
        }
      }
      return;
    }

    default: {
      return;
    }
  }
}

/* CFG 迁移与不动点 */

function transferNode(
  node: TaintCFGNode,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const { path } = node;

  if (!path?.node) {
    return state;
  }

  ctx.currentNodeId = node.id;
  ctx.currentLoc = node.loc;
  const ast = node.node;

  switch (node.kind) {
    case "declaration": {
      evalDeclaration(path, state, ctx);
      return state;
    }

    case "iteration": {
      evalIteration(path, state, ctx);
      return state;
    }

    case "update":
    case "test": {
      evalExpr(path, state, ctx);
      return state;
    }

    case "catch": {
      const param = path.get("param");
      const thrown = lookupPath(THROWN_KEY, state);
      state.delete(THROWN_KEY);

      if (param?.node) {
        writeTarget(
          param,
          joinInfo(
            {
              sources: new Set(),
              provenance: [],
              unknown: true,
              sanitized: false,
            },
            thrown
          ),
          state,
          ctx
        );
      }
      return state;
    }

    case "return":
    case "throw": {
      const statement =
        path.node.type === "ReturnStatement" ||
        path.node.type === "ThrowStatement";
      const target = statement ? path.get("argument") : path;
      const info = target?.node ? evalExpr(target, state, ctx) : emptyInfo();

      if (path.node.type === "ThrowStatement") {
        state.set(THROWN_KEY, info);
      }
      return state;
    }

    case "exit": {
      state.delete(THROWN_KEY);
      return state;
    }

    case "statement": {
      if (isFunctionNode(ast)) {
        return state;
      }

      if (isClassNode(ast)) {
        evalClass(path, state, ctx);
        return state;
      }

      if (ast?.type === "ExpressionStatement") {
        evalExpr(path.get("expression"), state, ctx);
      } else if (
        ast?.type === "ExportNamedDeclaration" ||
        ast?.type === "ExportDefaultDeclaration"
      ) {
        const declaration = path.get("declaration");

        if (declaration?.node && isClassNode(declaration.node)) {
          evalClass(declaration, state, ctx);
        } else if (declaration?.node?.type === "VariableDeclaration") {
          evalDeclaration(declaration, state, ctx);
        } else if (
          declaration?.node &&
          isExpressionType(declaration.node.type)
        ) {
          evalExpr(declaration, state, ctx);
        }
      } else if (isExpressionType(ast?.type)) {
        evalExpr(path, state, ctx);
      }
      return state;
    }

    default: {
      return state;
    }
  }
}

function evalClass(
  path: NodePath<t.Node | null>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const node = path.node;

  if (!node || !isClassNode(node)) {
    return;
  }
  const superPath = path.get("superClass");

  if (!Array.isArray(superPath) && superPath?.node) {
    evalExpr(superPath, state, ctx);
  }
  const bodyPath = path.get("body");
  const body =
    bodyPath && !Array.isArray(bodyPath) && bodyPath.node
      ? bodyPath.get("body")
      : [];

  if (!Array.isArray(body)) {
    return;
  }
  const elements = pathArray(body);

  for (const elementPath of elements) {
    const element = elementPath?.node;

    if (element && Reflect.get(element, "computed") === true) {
      const keyPath = elementPath.get("key");

      if (!Array.isArray(keyPath) && keyPath?.node) {
        evalExpr(keyPath, state, ctx);
      }
    }
  }

  for (const elementPath of elements) {
    const element = elementPath?.node;

    if (!element) {
      continue;
    }

    if (t.isStaticBlock(element)) {
      for (const statement of pathArray(elementPath.get("body"))) {
        evalStatementSideEffects(statement, state, ctx);
      }

      continue;
    }

    if (Reflect.get(element, "static") === true) {
      const valuePath = elementPath.get("value");

      if (
        !Array.isArray(valuePath) &&
        valuePath?.node &&
        t.isNode(valuePath.node)
      ) {
        evalExpr(valuePath, state, ctx);
      }
    }
  }
}

/** 静态块 / 类静态字段中的语句副作用（不执行方法体与实例初始化器）。 */
/** Narrow a single-valued Babel child path lookup. */
function evalStatementSideEffects(
  path: NodePath<t.Node | null> | null | undefined,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const node = path?.node;

  if (!path || !node) {
    return;
  }

  if (t.isClassDeclaration(node)) {
    evalClass(path, state, ctx);
    return;
  }

  if (t.isExpressionStatement(node)) {
    evalExpr(path.get("expression"), state, ctx);
    return;
  }

  if (t.isVariableDeclaration(node)) {
    evalDeclaration(path, state, ctx);
    return;
  }

  if (t.isBlockStatement(node) || t.isStaticBlock(node)) {
    evalBlockStatements(path, state, ctx);
    return;
  }

  if (t.isIfStatement(node)) {
    evalIfStatement(path, state, ctx);
    return;
  }

  if (t.isLabeledStatement(node)) {
    evalStatementSideEffects(asStatementPath(path.get("body")), state, ctx);
    return;
  }

  if (t.isTryStatement(node)) {
    evalTryStatement(path, state, ctx);
    return;
  }

  if (t.isReturnStatement(node) || t.isThrowStatement(node)) {
    evalOptionalArgument(path, state, ctx);
    return;
  }

  if (t.isForStatement(node)) {
    evalForStatement(path, state, ctx);
    return;
  }

  if (t.isWhileStatement(node)) {
    evalExpr(path.get("test"), state, ctx);
    const before = cloneState(state);
    evalStatementSideEffects(asStatementPath(path.get("body")), state, ctx);
    replaceState(state, joinState(before, state));
    return;
  }

  if (t.isDoWhileStatement(node)) {
    evalStatementSideEffects(asStatementPath(path.get("body")), state, ctx);
    evalExpr(path.get("test"), state, ctx);
    return;
  }

  if (t.isForInStatement(node) || t.isForOfStatement(node)) {
    const right = asStatementPath(path.get("right"));
    const info = right?.node ? evalExpr(right, state, ctx) : emptyInfo();
    const afterRight = cloneState(state);
    const left = asStatementPath(path.get("left"));
    if (left?.node) {
      writeTarget(left, info, state, ctx, true, accessPathOf(right, ctx.table));
    }
    evalStatementSideEffects(asStatementPath(path.get("body")), state, ctx);
    replaceState(state, joinState(afterRight, state));
    return;
  }

  if (t.isSwitchStatement(node)) {
    evalSwitchStatement(path, state, ctx);
    return;
  }

  if (t.isWithStatement(node)) {
    evalExpr(path.get("object"), state, ctx);
    evalStatementSideEffects(asStatementPath(path.get("body")), state, ctx);
  }
}

function evalBlockStatements(
  path: NodePath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  for (const statement of pathArray(path.get("body"))) {
    evalStatementSideEffects(statement, state, ctx);
  }
}

function evalIfStatement(
  path: NodePath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  evalExpr(path.get("test"), state, ctx);
  const base = cloneState(state);
  const consequent = cloneState(base);
  evalStatementSideEffects(
    asStatementPath(path.get("consequent")),
    consequent,
    ctx
  );
  const alternate = cloneState(base);
  evalStatementSideEffects(
    asStatementPath(path.get("alternate")),
    alternate,
    ctx
  );
  replaceState(state, joinState(consequent, alternate));
}

function evalTryStatement(
  path: NodePath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const before = cloneState(state);
  evalStatementSideEffects(asStatementPath(path.get("block")), state, ctx);
  // try 可能在完成前抛出：保留入口状态，catch 可能不执行。
  replaceState(state, joinState(before, state));
  const handler = asStatementPath(path.get("handler"));
  if (handler?.node) {
    const catchState = cloneState(state);
    evalStatementSideEffects(
      asStatementPath(handler.get("body")),
      catchState,
      ctx
    );
    replaceState(state, joinState(state, catchState));
  }
  evalStatementSideEffects(asStatementPath(path.get("finalizer")), state, ctx);
}

function evalOptionalArgument(
  path: NodePath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const argument = path.get("argument");

  if (argument && !Array.isArray(argument) && argument.node) {
    evalExpr(argument, state, ctx);
  }
}

function evalForStatement(
  path: NodePath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const init = asStatementPath(path.get("init"));
  if (init?.node) {
    if (t.isVariableDeclaration(init.node)) {
      evalDeclaration(init, state, ctx);
    } else {
      evalExpr(init, state, ctx);
    }
  }
  const test = asStatementPath(path.get("test"));
  if (test?.node) {
    evalExpr(test, state, ctx);
  }
  const before = cloneState(state);
  evalStatementSideEffects(asStatementPath(path.get("body")), state, ctx);
  const update = asStatementPath(path.get("update"));
  if (update?.node) {
    evalExpr(update, state, ctx);
  }
  replaceState(state, joinState(before, state));
}

function evalSwitchPath(
  cases: readonly NodePath[],
  start: number,
  testEnd: number,
  base: ReadonlyMap<string, TaintInfo>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  replaceState(state, cloneState(base));
  for (let index = 0; index <= testEnd && index < cases.length; index += 1) {
    const test = asStatementPath(cases[index]?.get("test"));
    if (test?.node) {
      evalMaybeSkipped(test, state, ctx, true);
    }
  }
  for (let index = start; index < cases.length; index += 1) {
    for (const statement of pathArray(cases[index]?.get("consequent"))) {
      if (statement?.node && t.isBreakStatement(statement.node)) {
        return;
      }
      evalStatementSideEffects(statement, state, ctx);
    }
  }
}

function evalSwitchStatement(
  path: NodePath,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  evalExpr(path.get("discriminant"), state, ctx);
  const base = cloneState(state);
  // SAFETY: switch-case child paths stay in the Babel path tree.
  const cases = pathArray(path.get("cases")) as NodePath[];
  const result = new Map<string, TaintInfo>();
  const merge = (start: number, testEnd: number) => {
    const branch = new Map<string, TaintInfo>();
    evalSwitchPath(cases, start, testEnd, base, branch, ctx);
    replaceState(result, joinState(result, branch));
  };
  for (let index = 0; index < cases.length; index += 1) {
    const node = cases[index]?.node;
    if (!node || !t.isSwitchCase(node)) {
      continue;
    }
    merge(index, node.test ? index : cases.length - 1);
  }
  merge(cases.length, cases.length - 1);
  replaceState(state, result);
}

function evalDeclaration(
  path: NodePath<t.Node | null>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  if (!path.node || path.node.type !== "VariableDeclaration") {
    return;
  }

  // SAFETY: evalDeclaration() is only called after checking VariableDeclaration.
  const declarationPath = path as NodePath<t.VariableDeclaration>;

  for (const declarator of declarationPath.get("declarations")) {
    if (!declarator?.node?.init) {
      continue;
    }
    const info = evalExpr(declarator.get("init"), state, ctx);
    writeTarget(
      declarator.get("id"),
      info,
      state,
      ctx,
      true,
      accessPathOf(declarator.get("init"), ctx.table)
    );
  }
}

function evalIteration(
  path: NodePath<t.Node>,
  state: Map<string, TaintInfo>,
  ctx: TaintEvaluationContext
) {
  const right = path.get("right");
  const info = right?.node ? evalExpr(right, state, ctx) : emptyInfo();
  const left = path.get("left");

  if (left?.node) {
    writeTarget(left, info, state, ctx, true, accessPathOf(right, ctx.table));
  }
}

/** 按 CFG 实际求值顺序重放每个可达节点，供 finding 收集与过程间实参读取。 */
export function observeEvaluation(
  cfg: TaintFunctionCFG,
  ctx: TaintEvaluationContext,
  inStates: ReadonlyMap<number, ReadonlyMap<string, TaintInfo>>,
  reachable: ReadonlySet<number>,
  observer: NonNullable<TaintEvaluationContext["observer"]>
) {
  for (const node of cfg.nodes) {
    if (!reachable.has(node.id)) {
      continue;
    }
    const inState = inStates.get(node.id);

    if (!inState) {
      continue;
    }
    const simCtx: TaintEvaluationContext = {
      ...ctx,
      currentNodeId: node.id,
      currentLoc: node.loc,
      observer,
    };

    transferNode(node, cloneState(inState), simCtx);
  }
}

/** 求解单张 CFG 的污点不动点，并返回最终 in/out 状态。 */
export function runAnalysis(
  cfg: TaintFunctionCFG,
  refs: TaintReferenceIndex,
  shared: TaintSharedContext,
  entryState: Map<string, TaintInfo>,
  limits: { readonly maxIterations?: number }
) {
  const ctx = {
    ...shared,
    table: refs.table,
    refs,
    cfg,
    currentNodeId: -1,
    currentLoc: null,
  };
  const solved = solveCfg(cfg, ctx, entryState, limits.maxIterations);
  return {
    cfg,
    refs,
    ctx,
    inStates: solved.inStates,
    outStates: solved.outStates,
    iterations: solved.iterations,
    converged: solved.converged,
  };
}

function solveCfg(
  cfg: TaintFunctionCFG,
  ctx: TaintAnalysisContext,
  entryState: Map<string, TaintInfo>,
  maxIterations: number | undefined
) {
  const empty = new Map<string, TaintInfo>();
  const nodeIds = cfg.nodes.map((node) => node.id);
  const inStates = new Map<number, Map<string, TaintInfo>>();
  const outStates = new Map<number, Map<string, TaintInfo>>();

  for (const id of nodeIds) {
    const initial = id === cfg.entry ? entryState : empty;
    inStates.set(id, initial);
    outStates.set(id, initial);
  }
  const worklist = [...nodeIds].sort((left, right) => left - right);
  const queued = new Set<number>(worklist);
  const limit = positiveInteger(maxIterations, nodeIds.length * 20 + 100);
  // 读指针代替 `shift()`，避免大 CFG 上的 O(n²) 队列搬移。
  let head = 0;
  let iterations = 0;
  let converged = false;

  while (head < worklist.length && iterations < limit) {
    const id = worklist[head];

    if (id === undefined) {
      break;
    }

    head += 1;
    queued.delete(id);
    iterations += 1;
    const predecessors = cfg.predecessors.get(id) ?? [];
    let incoming;

    if (id === cfg.entry || predecessors.length === 0) {
      incoming = id === cfg.entry ? entryState : empty;
    } else {
      incoming = empty;

      for (const edge of predecessors) {
        incoming = joinState(incoming, outStates.get(edge.from) ?? empty);
      }
    }

    if (!stateEqual(inStates.get(id), incoming)) {
      inStates.set(id, incoming);
    }
    const node = cfg.nodeById.get(id);
    const next = node
      ? transferNode(node, cloneState(incoming), ctx)
      : incoming;

    if (!stateEqual(outStates.get(id), next)) {
      outStates.set(id, next);

      for (const edge of cfg.successors.get(id) ?? []) {
        if (queued.has(edge.to)) {
          continue;
        }

        queued.add(edge.to);
        worklist.push(edge.to);
      }
    }
  }

  if (head >= worklist.length) {
    converged = true;
  }
  return { inStates, outStates, iterations, converged };
}
