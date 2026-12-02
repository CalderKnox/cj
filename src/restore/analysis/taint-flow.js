import { accessPathOf } from "./references.js";
import {
  CLASS_TYPES,
  FUNCTION_TYPES,
  calleeIdentity,
  firstMatch,
  matchSourcePattern,
} from "./taint-spec.js";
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

/**
 * 表达式求值、CFG 迁移与单调不动点求解。
 *
 * MECE 定位：本模块只把“一个 CFG 节点如何改变污点状态”以及“前向传播到
 * 收敛”实现出来；sink 报告、过程间摘要与配置匹配分别在其他 `taint-*` 模块。
 *
 * @typedef {import("./taint-state.js").TaintInfo} TaintInfo
 */

function isFunctionNode(node) {
  return FUNCTION_TYPES.has(node?.type);
}

function isClassNode(node) {
  return CLASS_TYPES.has(node?.type);
}

function isExpressionType(type) {
  return typeof type === "string" && type.endsWith("Expression");
}

/**
 * 求值一个表达式的污点，并执行其中内嵌赋值的状态副作用。
 *
 * @param {import("@babel/traverse").NodePath | null} path
 * @param {Map<string, TaintInfo>} state
 * @param {object} ctx 含 `spec` / `table` / `sources` / `currentNodeId` 的分析上下文
 * @returns {TaintInfo}
 */
export function evalExpr(path, state, ctx) {
  if (!path?.node) {
    return emptyInfo();
  }

  const { node } = path;

  if (isFunctionNode(node) || isClassNode(node)) {
    return emptyInfo();
  }

  switch (node.type) {
    case "Identifier": {
      return lookupRead(accessPathOf(path, ctx.table), node.name, state, ctx);
    }

    case "ThisExpression": {
      return lookupPath("this", state);
    }

    case "MemberExpression":
    case "OptionalMemberExpression": {
      const accessPath = accessPathOf(path, ctx.table);

      if (accessPath) {
        return lookupRead(accessPath, staticName(node), state, ctx);
      }

      const objectInfo = evalExpr(path.get("object"), state, ctx);

      return joinInfo(objectInfo, { ...emptyInfo(), unknown: true });
    }

    case "CallExpression":
    case "NewExpression":
    case "OptionalCallExpression": {
      return evalCall(path, state, ctx);
    }

    case "AssignmentExpression": {
      return evalAssignment(path, state, ctx);
    }

    case "UpdateExpression": {
      return evalUpdate(path, state, ctx);
    }

    case "LogicalExpression":
    case "BinaryExpression": {
      return joinInfo(
        evalExpr(path.get("left"), state, ctx),
        evalExpr(path.get("right"), state, ctx)
      );
    }

    case "ConditionalExpression": {
      return joinInfo(
        joinInfo(
          evalExpr(path.get("test"), state, ctx),
          evalExpr(path.get("consequent"), state, ctx)
        ),
        evalExpr(path.get("alternate"), state, ctx)
      );
    }

    case "SequenceExpression": {
      return unionPaths(path.get("expressions") ?? [], state, ctx);
    }

    case "UnaryExpression":
    case "AwaitExpression":
    case "YieldExpression":
    case "SpreadElement": {
      return evalExpr(node.argument ? path.get("argument") : null, state, ctx);
    }

    case "TemplateLiteral": {
      return unionPaths(path.get("expressions") ?? [], state, ctx);
    }

    case "TaggedTemplateExpression": {
      const quasi = path.get("quasi");

      return unionPaths(
        quasi?.node?.expressions ? quasi.get("expressions") : [],
        state,
        ctx
      );
    }

    case "ArrayExpression": {
      return unionPaths(path.get("elements") ?? [], state, ctx);
    }

    case "ObjectExpression": {
      return evalObject(path, state, ctx);
    }

    case "AssignmentPattern": {
      return evalExpr(path.get("right"), state, ctx);
    }

    default: {
      return emptyInfo();
    }
  }
}

function staticName(node) {
  const property = node?.property;

  if (!property) {
    return null;
  }

  if (!node.computed) {
    return property?.name ?? property?.value ?? null;
  }

  if (property.type === "StringLiteral" || property.type === "NumericLiteral") {
    return String(property.value);
  }

  return null;
}

function unionPaths(paths, state, ctx) {
  let info = emptyInfo();

  for (const path of paths) {
    if (!path?.node) {
      continue;
    }

    const target =
      path.node.type === "SpreadElement" ? path.get("argument") : path;

    info = joinInfo(info, evalExpr(target, state, ctx));
  }

  return info;
}

function evalObject(path, state, ctx) {
  let info = emptyInfo();

  for (const property of path.get("properties") ?? []) {
    if (!property?.node) {
      continue;
    }

    if (property.node.type === "SpreadElement") {
      info = joinInfo(info, evalExpr(property.get("argument"), state, ctx));
    } else if (property.node.value) {
      info = joinInfo(info, evalExpr(property.get("value"), state, ctx));
    }
  }

  return info;
}

function evalCall(path, state, ctx) {
  const callee = calleeIdentity(path.get("callee"), ctx.table);
  const argumentPaths = path.get("arguments") ?? [];

  const argumentInfos = argumentPaths.map((argument) =>
    evalExpr(
      argument?.node?.type === "SpreadElement"
        ? argument.get("argument")
        : argument,
      state,
      ctx
    )
  );

  if (
    firstMatch(
      ctx.spec.sanitizers,
      callee.accessPath,
      callee.name,
      ctx.spec.patternsArePrefixes
    )
  ) {
    return {
      sources: new Set(),
      provenance: [],
      unknown: false,
      sanitized: true,
    };
  }

  const sourcePattern = matchSourcePattern(
    ctx.spec,
    callee.accessPath,
    callee.name
  );

  let result = sourcePattern
    ? makeSource(
        sourcePattern,
        callee.accessPath ?? callee.name,
        path.node.loc,
        ctx
      )
    : emptyInfo();

  const argumentTaint = argumentInfos.reduce(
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
  const receiver = evalReceiver(path.get("callee"), state, ctx);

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

  if (!sourcePattern && (result.sources.size > 0 || result.unknown)) {
    result = { ...result, unknown: true, sanitized: false };
  }

  return result;
}

function evalReceiver(calleePath, state, ctx) {
  const node = calleePath?.node;

  if (!node) {
    return emptyInfo();
  }

  if (
    node.type === "MemberExpression" ||
    node.type === "OptionalMemberExpression"
  ) {
    return evalExpr(calleePath.get("object"), state, ctx);
  }

  return emptyInfo();
}

function evalAssignment(path, state, ctx) {
  const { node } = path;
  const leftPath = path.get("left");
  const rightInfo = evalExpr(path.get("right"), state, ctx);
  let info = rightInfo;

  if (node.operator !== "=") {
    const accessPath = accessPathOf(leftPath, ctx.table);
    info = joinInfo(lookupPath(accessPath, state), rightInfo);
  }

  writeTarget(leftPath, cloneInfo(info), state, ctx);

  return info;
}

function evalUpdate(path, state, ctx) {
  const argumentPath = path.get("argument");
  const accessPath = accessPathOf(argumentPath, ctx.table);

  const info = lookupRead(
    accessPath,
    argumentPath?.node?.name ?? null,
    state,
    ctx
  );

  writePath(state, accessPath, info);

  return info;
}

function writeTarget(path, info, state, ctx) {
  const node = path?.node;

  if (!node) {
    return;
  }

  switch (node.type) {
    case "Identifier":
    case "MemberExpression":
    case "OptionalMemberExpression": {
      writePath(state, accessPathOf(path, ctx.table), info);

      return;
    }

    case "AssignmentPattern": {
      writeTarget(path.get("left"), info, state, ctx);

      return;
    }

    case "RestElement": {
      writeTarget(path.get("argument"), info, state, ctx);

      return;
    }

    case "ArrayPattern": {
      for (const element of path.get("elements") ?? []) {
        if (element?.node) {
          writeTarget(element, info, state, ctx);
        }
      }

      return;
    }

    case "ObjectPattern": {
      for (const property of path.get("properties") ?? []) {
        if (!property?.node) {
          continue;
        }
        if (property.node.type === "RestElement") {
          writeTarget(property.get("argument"), info, state, ctx);
        } else {
          writeTarget(property.get("value"), info, state, ctx);
        }
      }

      return;
    }

    case "VariableDeclaration": {
      for (const declarator of path.get("declarations") ?? []) {
        if (declarator?.node) {
          writeTarget(declarator.get("id"), info, state, ctx);
        }
      }

      return;
    }

    default: {
      return;
    }
  }
}

/* ------------------------------------------------------------------ */
/* CFG 迁移与不动点                                                    */
/* ------------------------------------------------------------------ */

function transferNode(node, state, ctx) {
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

      if (param?.node) {
        writeTarget(
          param,
          {
            sources: new Set(),
            provenance: [],
            unknown: true,
            sanitized: false,
          },
          state,
          ctx
        );
      }

      return state;
    }

    case "return":
    case "throw": {
      const argument = path.get("argument");

      if (argument?.node) {
        evalExpr(argument, state, ctx);
      }

      return state;
    }

    case "statement": {
      if (isFunctionNode(ast) || isClassNode(ast)) {
        return state;
      }

      if (ast?.type === "ExpressionStatement") {
        evalExpr(path.get("expression"), state, ctx);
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

function evalDeclaration(path, state, ctx) {
  if (path.node.type !== "VariableDeclaration") {
    return;
  }

  for (const declarator of path.get("declarations") ?? []) {
    if (!declarator?.node?.init) {
      continue;
    }

    const info = evalExpr(declarator.get("init"), state, ctx);
    writeTarget(declarator.get("id"), info, state, ctx);
  }
}

function evalIteration(path, state, ctx) {
  const right = path.get("right");
  const info = right?.node ? evalExpr(right, state, ctx) : emptyInfo();
  const left = path.get("left");

  if (left?.node) {
    writeTarget(left, info, state, ctx);
  }
}

/**
 * 求解单张 CFG 的污点不动点，并返回最终 in/out 状态。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {object} refs 引用索引
 * @param {object} shared 共享上下文（spec / sources / callOverrides）
 * @param {Map<string, TaintInfo>} entryState
 * @param {{ maxIterations?: number }} limits
 * @returns {{
 *   cfg: object,
 *   refs: object,
 *   ctx: object,
 *   inStates: Map<number, Map<string, TaintInfo>>,
 *   outStates: Map<number, Map<string, TaintInfo>>,
 *   iterations: number,
 *   converged: boolean,
 * }}
 */
export function runAnalysis(cfg, refs, shared, entryState, limits) {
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

function solveCfg(cfg, ctx, entryState, maxIterations) {
  const empty = new Map();
  const nodeIds = cfg.nodes.map((node) => node.id);
  const inStates = new Map();
  const outStates = new Map();

  for (const id of nodeIds) {
    const initial = id === cfg.entry ? entryState : empty;
    inStates.set(id, initial);
    outStates.set(id, initial);
  }

  const worklist = [...nodeIds].sort((left, right) => left - right);
  const queued = new Set(worklist);
  const limit = maxIterations ?? nodeIds.length * 20 + 100;
  // 读指针代替 `shift()`，避免大 CFG 上的 O(n²) 队列搬移。
  let head = 0;
  let iterations = 0;
  let converged = false;

  while (head < worklist.length && iterations < limit) {
    const id = worklist[head++];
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
