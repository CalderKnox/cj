import * as t from "@babel/types";

import { createBindingTable, extractReferences } from "./references.js";
import { reachableIds } from "./taint-findings.js";
import { evalExpr } from "./taint-flow.js";
import { emptyInfo, joinInfo, joinState, overrideKey } from "./taint-state.js";

/**
 * 过程间传播与动态作用域检测。
 *
 * MECE 定位：本模块宽松消费调用方传入的 `callGraph`（`edges` / `calls` /
 * `functions`），只做“调用点实参 → callee 形参种子”和“return 摘要 → 调用
 * 结果”的桥接。调用图缺失或残缺时不会崩溃，也不自行解析调用目标。
 *
 * @typedef {import("./taint-state.js").TaintInfo} TaintInfo
 */

/**
 * 取得某张 CFG 的引用索引；调用方提供了匹配的索引则复用，以共享绑定 key。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {object | null} provided
 * @returns {object}
 */
export function resolveReferences(cfg, provided) {
  if (provided && provided.cfg === cfg && provided.table) {
    return provided;
  }

  const table = createBindingTable();

  return extractReferences(cfg, table);
}

/**
 * 从调用图中解析可用的 callee CFG，并建立 id → CFG 索引。
 *
 * @param {object | undefined} callGraph
 * @param {import("./cfg.js").FunctionCFG} mainCfg
 * @returns {{ cfgs: object[], byKey: Map<unknown, object> }}
 */
export function resolveCallGraph(callGraph, mainCfg) {
  const cfgs = [];
  const byKey = new Map();

  if (!callGraph || typeof callGraph !== "object") {
    return { cfgs, byKey };
  }

  const register = (entry, cfg) => {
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
      register(entry, entry);
    } else {
      register(entry, entry?.cfg ?? entry?.cfgObject ?? null);
    }
  }

  for (const entry of toArray(callGraph.cfgs)) {
    if (entry?.nodes) {
      register(entry, entry);
    } else {
      register(entry, entry?.cfg ?? null);
    }
  }

  return { cfgs, byKey };
}

function toArray(value) {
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
 * @param {object | undefined} callGraph
 * @param {{ byKey: Map<unknown, object> }} graph
 * @param {Map<object, object>} records
 * @param {import("./cfg.js").FunctionCFG} mainCfg
 * @returns {{ seeds: Map<object, Map<string, TaintInfo>>, overrides: Map<number, TaintInfo> }}
 */
export function computeInterprocedural(callGraph, graph, records, mainCfg) {
  const seeds = new Map();
  const overrides = new Map();

  if (!callGraph || typeof callGraph !== "object") {
    return { seeds, overrides };
  }

  const callsById = new Map();

  for (const call of toArray(callGraph.calls)) {
    if (call?.id != null) {
      callsById.set(call.id, call);
    }
  }

  for (const record of records.values()) {
    record.returnTaint = computeReturnTaint(record);
  }

  for (const edge of toArray(callGraph.edges)) {
    if (!edge || typeof edge !== "object") {
      continue;
    }

    const callerCfg =
      graph.byKey.get(edge.caller ?? edge.callerId ?? edge.from) ?? mainCfg;

    const calleeCfg = graph.byKey.get(edge.callee ?? edge.calleeId ?? edge.to);

    if (!callerCfg || !calleeCfg) {
      continue;
    }

    const caller = records.get(callerCfg);
    const callee = records.get(calleeCfg);

    if (!caller || !callee) {
      continue;
    }

    const callNodeId = resolveCallNodeId(edge, callsById, caller.refs);

    if (callNodeId == null) {
      continue;
    }

    const call = findCallReference(
      caller.refs,
      callNodeId,
      callsById.get(edge.callId)?.name
    );

    const params = callee.refs.entryDefs.filter(
      (definition) => definition.defKind === "param"
    );

    // return 摘要与形参无关：零形参 callee 仍可能返回 source。必须在 params
    // 早退之前记录 override，否则 `function g(){return document.cookie}` 永不传播。
    if (callee.returnTaint && callee.returnTaint.sources.size > 0) {
      const key = overrideKey(callerCfg, callNodeId);
      overrides.set(key, joinInfo(overrides.get(key), callee.returnTaint));
    }

    if (params.length === 0) {
      continue;
    }

    caller.ctx.currentNodeId = callNodeId;
    caller.ctx.currentLoc = call?.loc ?? null;

    const state =
      caller.outStates.get(callNodeId) ??
      caller.inStates.get(callNodeId) ??
      new Map();

    const paramState = new Map();

    for (const [index, parameter] of params.entries()) {
      const argument = call?.path?.get?.("arguments")?.[index];

      const info = argument?.node
        ? evalExpr(
            argument.node.type === "SpreadElement"
              ? argument.get("argument")
              : argument,
            state,
            caller.ctx
          )
        : emptyInfo();

      if (info.sources.size > 0 || info.unknown) {
        paramState.set(parameter.accessPath, info);
      }
    }

    if (paramState.size > 0) {
      seeds.set(calleeCfg, mergeStates(seeds.get(calleeCfg), paramState));
    }
  }

  return { seeds, overrides };
}

function mergeStates(left, right) {
  if (!left) {
    return new Map(right);
  }

  return joinState(left, right ?? new Map());
}

function resolveCallNodeId(edge, callsById, refs) {
  const callId = edge.callId ?? edge.call ?? edge.id;

  if (callId != null) {
    const descriptor = callsById.get(callId);

    if (descriptor && Number.isInteger(descriptor.nodeId)) {
      return descriptor.nodeId;
    }

    if (typeof callId === "number" && Number.isInteger(callId)) {
      return callId;
    }

    const match = /^c(\d+)$/.exec(String(callId));

    if (match) {
      return Number(match[1]);
    }
  }

  if (Number.isInteger(edge.nodeId)) {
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

function findCallReference(refs, nodeId, name) {
  const bucket = refs.byNode.get(nodeId);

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
 * @param {{ cfg: object, ctx: object, inStates: Map<number, object> }} record
 * @returns {TaintInfo}
 */
export function computeReturnTaint(record) {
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
 * @param {Map<object, object>} records
 * @returns {{ directEval: boolean, withStatement: boolean }}
 */
export function detectDynamicScope(records) {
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
