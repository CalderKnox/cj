import * as t from "@babel/types";

import { staticKeyOf } from "./op-ast.js";
import {
  accessPathOf,
  collectClosureAccessKeys,
  createBindingTable,
  extractReferences,
} from "./references.js";
import { reachableIds } from "./taint-findings.js";
import { evalExpr, observeEvaluation } from "./taint-flow.js";
import { emptyInfo, joinInfo, joinState, overrideKey } from "./taint-state.js";
import type {
  TaintAnalysisRecord,
  TaintCallDescriptor,
  TaintCallEdge,
  TaintCallGraphCollection,
  TaintCallGraphEntry,
  TaintCallGraphInput,
  TaintCallGraphResolution,
  TaintCallReference,
  TaintEvaluationContext,
  TaintFunctionCFG,
  TaintInfo,
  TaintReferenceIndex,
} from "./taint-types.js";

/**
 * 过程间传播与动态作用域检测。
 *
 * MECE 定位：本模块宽松消费调用方传入的 `callGraph`（`edges` / `calls` /
 * `functions`），只做“调用点实参 → callee 形参种子”和“return 摘要 → 调用
 * 结果”的桥接。调用图缺失或残缺时不会崩溃，也不自行解析调用目标。
 *
 */

/**
 * 取得某张 CFG 的引用索引；调用方提供了匹配的索引则复用，以共享绑定 key。
 *
 */
export function resolveReferences(
  cfg: TaintFunctionCFG,
  provided: TaintReferenceIndex | null
) {
  if (provided && provided.cfg === cfg && provided.table) {
    return provided;
  }

  const table = createBindingTable();

  // SAFETY: extractReferences() returns the binding table / reference index contract.
  return extractReferences(cfg, table) as TaintReferenceIndex;
}

/**
 * 从调用图中解析可用的 callee CFG，并建立 id → CFG 索引。
 *
 */
export function resolveCallGraph(
  callGraph: TaintCallGraphInput | undefined,
  mainCfg: TaintFunctionCFG
) {
  const cfgs: TaintFunctionCFG[] = [];
  const byKey = new Map<unknown, TaintFunctionCFG>();

  if (!callGraph || typeof callGraph !== "object") {
    return { cfgs, byKey };
  }

  const register = (
    entry: TaintCallGraphEntry,
    cfg: TaintFunctionCFG | null | undefined
  ) => {
    if (!cfg || !Array.isArray(cfg.nodes)) {
      return;
    }

    if (cfg !== mainCfg && !cfgs.includes(cfg)) {
      cfgs.push(cfg);
    }

    for (const key of [entry?.id, entry?.cfgId, cfg.id]) {
      if (key != null && !byKey.has(key)) {
        byKey.set(key, cfg);
      }
    }
  };

  for (const entry of toArray(callGraph.functions)) {
    if (entry?.nodes) {
      // SAFETY: a call-graph entry with nodes is itself a FunctionCFG.
      register(entry, entry as TaintFunctionCFG);
    } else {
      register(entry, entry?.cfg ?? entry?.cfgObject ?? null);
    }
  }

  for (const entry of toArray(callGraph.cfgs)) {
    if (entry?.nodes) {
      // SAFETY: a call-graph entry with nodes is itself a FunctionCFG.
      register(entry, entry as TaintFunctionCFG);
    } else {
      register(entry, entry?.cfg ?? null);
    }
  }

  return { cfgs, byKey };
}

function toArray<T>(value: TaintCallGraphCollection<T> | undefined) {
  if (Array.isArray(value)) {
    return value;
  }

  if (value instanceof Map) {
    return [...value.values()];
  }

  return [];
}

/**
 * 由调用边推导 callee 形参种子与调用结果 override。
 *
 * 返回的 `seeds: Map<cfg, Map<accessPath, TaintInfo>>` 与
 * `overrides: Map<callNodeId, TaintInfo>` 供第二轮分析使用。
 *
 */
type CallArgumentInfos = readonly TaintInfo[] | null;

type ArgumentInfosReader = (
  callerCfg: TaintFunctionCFG,
  caller: TaintAnalysisRecord,
  call: TaintCallReference | null
) => CallArgumentInfos;

interface EdgeProcessingInput {
  readonly edge: TaintCallEdge;
  readonly graph: TaintCallGraphResolution;
  readonly records: ReadonlyMap<TaintFunctionCFG, TaintAnalysisRecord>;
  readonly mainCfg: TaintFunctionCFG;
  readonly callsById: ReadonlyMap<unknown, TaintCallDescriptor>;
  readonly seeds: Map<TaintFunctionCFG, Map<string, TaintInfo>>;
  readonly overrides: Map<string, TaintInfo>;
  readonly argumentInfosAt: ArgumentInfosReader;
}

/** 过程间传播：把调用点实参与 return 摘要桥接到 callee 形参种子。 */
export function computeInterprocedural(
  callGraph: TaintCallGraphInput | undefined,
  graph: TaintCallGraphResolution,
  records: ReadonlyMap<TaintFunctionCFG, TaintAnalysisRecord>,
  mainCfg: TaintFunctionCFG
) {
  const seeds = new Map<TaintFunctionCFG, Map<string, TaintInfo>>();
  const overrides = new Map<string, TaintInfo>();

  if (!callGraph || typeof callGraph !== "object") {
    return { seeds, overrides };
  }

  const callsById = new Map<unknown, TaintCallDescriptor>();

  for (const call of toArray(callGraph.calls)) {
    if (call?.id != null) {
      callsById.set(call.id, call);
    }
  }

  const callArguments = new Map<object, Map<object, readonly TaintInfo[]>>();

  const argumentInfosAt: ArgumentInfosReader = (callerCfg, caller, call) => {
    const callNode = call?.path?.node;

    if (!callNode || typeof callNode !== "object") {
      return null;
    }

    let cached = callArguments.get(callerCfg);

    if (!cached) {
      cached = new Map<object, readonly TaintInfo[]>();
      observeEvaluation(
        callerCfg,
        caller.ctx,
        caller.inStates,
        reachableIds(callerCfg),
        {
          onCall: (site) => {
            if (site.path.node) {
              cached?.set(site.path.node, site.arguments);
            }
          },
        }
      );
      callArguments.set(callerCfg, cached);
    }

    return cached.get(callNode) ?? null;
  };

  for (const record of records.values()) {
    record.returnTaint = computeReturnTaint(record);
  }

  for (const edge of toArray(callGraph.edges)) {
    if (!edge || typeof edge !== "object") {
      continue;
    }

    processCallEdge({
      edge,
      graph,
      records,
      mainCfg,
      callsById,
      seeds,
      overrides,
      argumentInfosAt,
    });
  }

  return { seeds, overrides };
}

/** 处理单条调用边并合并 callee 种子 / override。 */
function processCallEdge(input: EdgeProcessingInput) {
  const {
    edge,
    graph,
    records,
    mainCfg,
    callsById,
    seeds,
    overrides,
    argumentInfosAt,
  } = input;
  const callerCfg =
    graph.byKey.get(edge.caller ?? edge.callerId ?? edge.from) ?? mainCfg;
  const calleeCfg = graph.byKey.get(edge.callee ?? edge.calleeId ?? edge.to);

  if (!callerCfg || !calleeCfg) {
    return;
  }

  const caller = records.get(callerCfg);
  const callee = records.get(calleeCfg);

  if (!caller || !callee) {
    return;
  }

  const callNodeId = resolveCallNodeId(edge, callsById, caller.refs);

  if (callNodeId == null) {
    return;
  }

  const call = findCallReference(
    caller.refs,
    callNodeId,
    callsById.get(edge.callId)?.name
  );
  const params = (callee.refs.entryDefs ?? []).filter(
    (definition) => definition.defKind === "param"
  );

  // return 摘要与形参无关：零形参 callee 仍可能返回 source。必须在 params
  // 早退之前记录 override，否则 `function g(){return document.cookie}` 永不传播。
  if (
    callee.returnTaint &&
    (callee.returnTaint.sources.size > 0 || callee.returnTaint.unknown)
  ) {
    const key = overrideKey(callerCfg, callNodeId);
    overrides.set(key, joinInfo(overrides.get(key), callee.returnTaint));
  }

  if (params.length === 0) {
    return;
  }

  const captured = argumentInfosAt(callerCfg, caller, call);
  let state: Map<string, TaintInfo> | null = null;

  if (!captured) {
    caller.ctx.currentNodeId = callNodeId;
    caller.ctx.currentLoc = call?.loc ?? null;
    state = new Map(caller.inStates.get(callNodeId) ?? []);
  }

  const paramState = new Map<string, TaintInfo>();

  for (const [index, parameter] of params.entries()) {
    const info = parameterArgumentInfo(
      captured,
      state,
      caller.ctx,
      call,
      index
    );

    if (info.sources.size > 0 || info.unknown) {
      paramState.set(parameter.accessPath, info);
    }
  }

  if (paramState.size > 0) {
    seeds.set(calleeCfg, mergeStates(seeds.get(calleeCfg), paramState));
  }
}

/** 解析某个形参对应的实参污点信息。 */
function parameterArgumentInfo(
  captured: CallArgumentInfos,
  state: Map<string, TaintInfo> | null,
  ctx: TaintEvaluationContext,
  call: TaintCallReference | null,
  index: number
) {
  if (captured) {
    return captured[index] ?? emptyInfo();
  }

  if (!state) {
    return emptyInfo();
  }

  const argument = call?.path?.get("arguments")?.[index];

  if (!argument?.node) {
    return emptyInfo();
  }

  // SAFETY: a call argument path with a node resolves to an evaluable AST node.
  const target = (
    argument.node.type === "SpreadElement" ? argument.get("argument") : argument
  ) as typeof argument;

  return evalExpr(target, state, ctx);
}

function mergeStates(
  left: ReadonlyMap<string, TaintInfo> | undefined,
  right: ReadonlyMap<string, TaintInfo> | undefined
) {
  if (!left) {
    return new Map(right);
  }

  return joinState(left, right ?? new Map());
}

function resolveCallNodeId(
  edge: TaintCallEdge,
  callsById: ReadonlyMap<unknown, TaintCallDescriptor>,
  refs: TaintReferenceIndex
) {
  const callId = edge.callId ?? edge.call ?? edge.id;

  if (callId != null) {
    const descriptor = callsById.get(callId);

    if (
      descriptor?.nodeId !== undefined &&
      Number.isInteger(descriptor.nodeId)
    ) {
      return descriptor.nodeId;
    }

    if (typeof callId === "number" && Number.isInteger(callId)) {
      return callId;
    }

    const match = /^c(\d+)$/.exec(String(callId));

    const digits = match?.[1];

    if (digits) {
      return Number(digits);
    }
  }

  if (edge.nodeId !== undefined && Number.isInteger(edge.nodeId)) {
    return edge.nodeId;
  }

  const name = edge.name ?? callsById.get(callId)?.name ?? null;

  if (name != null) {
    const found = refs.calls.find((call) => call.name === name);

    if (found) {
      return found.nodeId;
    }
  }

  return null;
}

function findCallReference(
  refs: TaintReferenceIndex,
  nodeId: number,
  name: string | null | undefined
) {
  const bucket = refs.byNode?.get(nodeId);

  const candidates =
    bucket?.calls ?? refs.calls.filter((call) => call.nodeId === nodeId);

  if (name != null) {
    return (
      candidates.find((call) => call.name === name) ?? candidates[0] ?? null
    );
  }

  return candidates[0] ?? null;
}

/**
 * 计算函数的 return 污点摘要：所有 return 表达式污点的并。
 *
 */
export function computeReturnTaint(record: TaintAnalysisRecord) {
  const { cfg } = record;
  const reachable = reachableIds(cfg);
  let info = emptyInfo();

  for (const node of cfg.nodes) {
    if (node.kind !== "return" || !node.path?.node || !reachable.has(node.id)) {
      continue;
    }

    record.ctx.currentNodeId = node.id;
    record.ctx.currentLoc = node.loc;
    const { path } = node;

    const target =
      path.node.type === "ReturnStatement" ? path.get("argument") : path;

    if (target?.node) {
      info = joinInfo(
        info,
        evalExpr(
          target,
          new Map(record.inStates.get(node.id) ?? []),
          record.ctx
        )
      );
    }
  }

  return info;
}

/**
 * 检测直接 eval / with，用于把 `complete` 置为 false。
 *
 */
export function detectDynamicScope(
  records: ReadonlyMap<TaintFunctionCFG, TaintAnalysisRecord>
) {
  const signal = { directEval: false, withStatement: false };

  for (const cfg of records.keys()) {
    const { path } = cfg;

    if (!path?.traverse) {
      continue;
    }

    try {
      path.traverse({
        WithStatement() {
          signal.withStatement = true;
        },
        CallExpression(callPath) {
          const { callee } = callPath.node;

          if (
            t.isIdentifier(callee, { name: "eval" }) &&
            !callPath.scope.getBinding("eval")
          ) {
            signal.directEval = true;
          }
        },
      });
    } catch {
      // 遍历失败时保持现状；调用方仍按“不可判定”处理。
    }
  }

  return signal;
}

/**
 * 检测间接 eval、Function 构造器与可选 eval，用于把 `complete` 置为 false。
 *
 */
export function detectDynamicCode(
  records: ReadonlyMap<TaintFunctionCFG, TaintAnalysisRecord>
) {
  const signal = { indirectEval: false, functionConstructor: false };

  for (const cfg of records.keys()) {
    const { path } = cfg;

    if (!path?.traverse) {
      continue;
    }

    try {
      path.traverse({
        "CallExpression|OptionalCallExpression|NewExpression"(callPath) {
          const { node } = callPath;
          const callee = node.callee;
          const target = dynamicCalleeName(callee);

          if (target === "eval") {
            const direct =
              node.type === "CallExpression" &&
              t.isIdentifier(callee, { name: "eval" }) &&
              !callPath.scope.getBinding("eval");

            if (!direct) {
              signal.indirectEval = true;
            }

            return;
          }

          if (target === "Function") {
            const shadowed =
              t.isIdentifier(callee, { name: "Function" }) &&
              Boolean(callPath.scope.getBinding("Function"));

            if (!shadowed) {
              signal.functionConstructor = true;
            }
          }
        },
      });
    } catch {
      // 遍历失败时保持现状；调用方仍按“不可判定”处理。
    }
  }

  return signal;
}

/** 提取被调表达式末尾的 eval / Function 目标（支持成员、序列与间接调用）。 */
function dynamicCalleeName(callee: t.Node | null | undefined): string | null {
  if (!callee) {
    return null;
  }

  if (t.isIdentifier(callee)) {
    return callee.name;
  }

  if (t.isSequenceExpression(callee)) {
    const last = callee.expressions.at(-1);

    return dynamicCalleeName(last);
  }

  if (t.isParenthesizedExpression(callee)) {
    return dynamicCalleeName(callee.expression);
  }

  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const property = staticKeyOf(callee.property, callee.computed, "reference");

    if (property === "eval" || property === "Function") {
      return property;
    }

    if (property === "call" || property === "apply") {
      const receiver = dynamicCalleeName(callee.object);

      if (receiver === "eval" || receiver === "Function") {
        return receiver;
      }
    }

    if (property === "constructor") {
      const receiver = dynamicCalleeName(callee.object);

      if (
        receiver === "eval" ||
        receiver === "Function" ||
        isFunctionConstructorRef(callee.object)
      ) {
        return "Function";
      }
    }
  }

  return null;
}

/** Function、Function.prototype(.constructor) 与函数字面量的 constructor。 */
function isFunctionConstructorRef(node: t.Node | null | undefined): boolean {
  if (!node) {
    return false;
  }

  if (t.isIdentifier(node)) {
    return node.name === "Function";
  }

  if (
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node)
  ) {
    return true;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const property = staticKeyOf(node.property, node.computed, "reference");

    if (property === "Function") {
      return true;
    }

    if (property === "prototype" || property === "constructor") {
      return isFunctionConstructorRef(node.object);
    }
  }

  return false;
}

/**
 * 检测 taint 传播不可见的闭包捕获与 `arguments` 使用。
 *
 */
export function detectUnmodeledTaintCaptures(
  records: ReadonlyMap<TaintFunctionCFG, TaintAnalysisRecord>
) {
  const signal = { closureCapture: false, argumentsReference: false };

  for (const record of records.values()) {
    const { cfg, refs } = record;
    const root = cfg.path;

    if (!root?.traverse) {
      continue;
    }

    try {
      const closure = collectClosureAccessKeys(cfg, (path, name) => {
        const table = refs.table;
        return accessPathOf(path, table) ?? `global:${name}`;
      });
      const capturedRead = [...closure.reads].some(
        (key) => !key.startsWith("global:")
      );

      if (closure.writes.size > 0 || capturedRead) {
        signal.closureCapture = true;
      }
    } catch {
      // 无法遍历闭包引用时同样视为不可判定。
      signal.closureCapture = true;
    }

    if (cfg.kind !== "function") {
      continue;
    }

    try {
      root.traverse({
        Function(innerPath) {
          // 嵌套普通函数有自己的 arguments；箭头函数继承外层 arguments。
          if (!innerPath.isArrowFunctionExpression()) {
            innerPath.skip();
          }
        },
        ReferencedIdentifier(identifierPath) {
          if (identifierPath.node.name !== "arguments") {
            return;
          }

          if (identifierPath.scope.getBinding("arguments")) {
            return;
          }

          signal.argumentsReference = true;
        },
      });
    } catch {
      signal.argumentsReference = true;
    }
  }

  return signal;
}
