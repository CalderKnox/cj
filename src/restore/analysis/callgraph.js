import { collectGlobalTaint } from "../../utils/globals.js";
import { resolveCall } from "./call-resolve.js";
import { calleeIdentityOf } from "./call-shape.js";
import { isFunctionNode } from "./op-ast.js";
import { createBindingTable, extractReferences } from "./references.js";

/**
 * 过程间调用图（MECE：过程间层）。
 *
 * 本模块只回答两个问题：
 * 1. 某个调用点**可能**调用哪些函数体（`calls` / `edges`）；
 * 2. 每个函数体在语法层面有什么摘要（参数、调用、写入、返回、是否显式抛出）。
 *
 * 明确**不**做：数据流传播、污点分析、值求解、路径可行性。调用解析保持保守：
 * 无法静态确定的目标一律进入 `unresolvedCalls`，并在调用记录上写明 `reason`，
 * 绝不会被静默丢弃。出现直接 `eval` / `with` 时动态派发可能改写解析结果，
 * 因此 `complete=false` 并记录 `limitations`。
 *
 * 所有函数 / 调用 id 由遍历顺序决定（函数按 CFG 顺序、调用按 `cfgId + nodeId`），
 * 相同输入得到完全相同的输出，可直接写入审计并哈希。
 *
 * @typedef {{
 *   id: string,
 *   cfgId: number,
 *   name: string | null,
 *   kind: "program" | "function",
 *   bindingKey: string | null,
 *   nodeId: number | null,
 *   loc: object | null,
 * }} CallGraphFunction
 *
 * @typedef {{
 *   id: string,
 *   caller: string,
 *   nodeId: number,
 *   cfgId: number,
 *   name: string | null,
 *   accessPath: string | null,
 *   resolved: string[],
 *   resolution: "direct" | "iife" | "method" | "unresolved" | "dynamic",
 *   reason: string | null,
 *   argumentAccessPaths: Array<string | null>,
 *   loc: object | null,
 * }} CallGraphCall
 *
 * @typedef {{
 *   caller: string,
 *   callee: string | null,
 *   callId: string,
 *   kind: "direct" | "iife" | "method" | "unresolved",
 * }} CallGraphEdge
 *
 * @typedef {{
 *   id: string,
 *   name: string | null,
 *   parameterKeys: string[],
 *   returnExpressions: number,
 *   calls: string[],
 *   writes: string[],
 *   mayThrow: boolean,
 * }} CallGraphSummary
 *
 * @typedef {{
 *   functions: CallGraphFunction[],
 *   calls: CallGraphCall[],
 *   edges: CallGraphEdge[],
 *   unresolvedCalls: CallGraphCall[],
 *   summaries: Map<string, CallGraphSummary>,
 *   limitations: string[],
 *   complete: boolean,
 *   stats: { functions: number, calls: number, edges: number, resolved: number, unresolved: number },
 * }} CallGraph
 */

/**
 * 建立程序调用图。
 *
 * @param {{
 *   program: import("./cfg.js").FunctionCFG,
 *   functions: import("./cfg.js").FunctionCFG[],
 *   functionByNode: WeakMap<object, import("./cfg.js").FunctionCFG>,
 * }} programCFG `buildProgramCFG()` 的返回值。
 * @param {{ maxCalls?: number, table?: object, referencesById?: Map<number, object> }} [options] `maxCalls` 超预算时截断调用并置 `complete=false`。
 * @returns {CallGraph}
 */
export function buildCallGraph(programCFG, options = {}) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildCallGraph() expects a buildProgramCFG() result");
  }

  const { program } = programCFG;
  const functionByNode = programCFG.functionByNode ?? new WeakMap();
  const cfgs = orderedCFGs(program, programCFG.functions);

  const maxCalls = Number.isInteger(options.maxCalls)
    ? Math.max(0, options.maxCalls)
    : Infinity;

  // 关键：整张程序共用一张绑定表，跨 CFG 的绑定 key 才可比较。
  const table = options.table ?? createBindingTable();
  const referencesById = options.referencesById ?? new Map();

  if (!options.referencesById) {
    for (const cfg of cfgs) {
      referencesById.set(cfg.id, extractReferences(cfg, table));
    }
  }

  const functionIdByCfgId = new Map();
  const functionIdByNode = new WeakMap();

  const functions = cfgs.map((cfg, index) => {
    const id = `fn${index}`;
    functionIdByCfgId.set(cfg.id, id);
    functionIdByNode.set(cfg.node, id);

    return {
      id,
      cfgId: cfg.id,
      name: cfg.name ?? null,
      kind: cfg.kind === "program" ? "program" : "function",
      bindingKey: bindingKeyOfFunction(cfg, table),
      nodeId: parentNodeIdOf(cfg, program, functionByNode),
      loc: cfg.node?.loc ?? null,
    };
  });

  // 先收集原始调用，再按 (cfgId, nodeId, 发现顺序) 排序以保证确定性。
  const rawCalls = [];
  let sequence = 0;

  for (const cfg of cfgs) {
    const references = referencesById.get(cfg.id);

    for (const call of references.calls) {
      rawCalls.push({ cfg, call, sequence: sequence++ });
    }
  }

  rawCalls.sort(
    (left, right) =>
      left.cfg.id - right.cfg.id ||
      left.call.nodeId - right.call.nodeId ||
      left.sequence - right.sequence
  );

  const truncated = rawCalls.length > maxCalls;
  const selected = truncated ? rawCalls.slice(0, maxCalls) : rawCalls;

  const context = { functionByNode, functionIdByCfgId };
  const calls = [];
  const edges = [];
  const callsByCaller = new Map();

  for (let index = 0; index < selected.length; index++) {
    const { cfg, call } = selected[index];
    const callId = `c${index}`;
    const caller = functionIdByCfgId.get(cfg.id);
    const callee = calleeIdentityOf(
      call.path?.node ?? null,
      call.path ?? null,
      table
    );
    const outcome = resolveCall(callee, call.path, context);

    const callRecord = {
      id: callId,
      caller,
      nodeId: call.nodeId,
      cfgId: cfg.id,
      name: call.name ?? null,
      accessPath: call.accessPath ?? null,
      resolved: outcome.resolved,
      resolution: outcome.resolution,
      reason: outcome.reason,
      argumentAccessPaths: [...(call.argumentAccessPaths ?? [])],
      loc: call.loc ?? null,
    };

    calls.push(callRecord);

    if (outcome.resolved.length === 0) {
      edges.push({ caller, callee: null, callId, kind: "unresolved" });
    } else {
      for (const callee of outcome.resolved) {
        edges.push({ caller, callee, callId, kind: outcome.resolution });
      }
    }

    let list = callsByCaller.get(caller);

    if (!list) {
      list = [];
      callsByCaller.set(caller, list);
    }

    list.push(callRecord);
  }

  const unresolvedCalls = calls.filter(
    (call) => call.resolution === "unresolved" || call.resolution === "dynamic"
  );

  const summaries = buildSummaries(
    cfgs,
    referencesById,
    functionIdByCfgId,
    callsByCaller
  );

  const limitations = [];
  const taint = collectGlobalTaint(program.path);

  if (taint.hasDirectEval) {
    limitations.push("direct-eval");
  }

  if (taint.hasWith) {
    limitations.push("with-statement");
  }

  if (truncated) {
    limitations.push("call-budget");
  }

  return {
    functions,
    calls,
    edges,
    unresolvedCalls,
    summaries,
    limitations,
    complete: limitations.length === 0,
    stats: {
      functions: functions.length,
      calls: calls.length,
      edges: edges.length,
      resolved: calls.filter((call) => call.resolved.length > 0).length,
      unresolved: unresolvedCalls.length,
    },
  };
}

/**
 * 按 id 去除重复并保证 Program 在最前，其余保持传入顺序。
 *
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {import("./cfg.js").FunctionCFG[]} listed
 * @returns {import("./cfg.js").FunctionCFG[]}
 */
function orderedCFGs(program, listed) {
  const result = [];
  const seen = new Set();

  const push = (cfg) => {
    if (!cfg || seen.has(cfg.id)) {
      return;
    }

    seen.add(cfg.id);
    result.push(cfg);
  };

  push(program);

  for (const cfg of listed) {
    push(cfg);
  }

  return result;
}

/**
 * 计算函数名在共享绑定表中的 key；无法确定时返回 null。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {ReturnType<typeof createBindingTable>} table
 * @returns {string | null}
 */
function bindingKeyOfFunction(cfg, table) {
  if (cfg.kind !== "function" || !cfg.path) {
    return null;
  }

  const parent = cfg.path.parentPath;

  if (parent?.isVariableDeclarator?.() && parent.node.init === cfg.node) {
    const idPath = parent.get("id");

    if (idPath?.isIdentifier?.()) {
      const { name } = idPath.node;
      const binding = idPath.scope.getBinding(name);

      if (binding) {
        return table.keyOf(binding, name);
      }
    }

    return null;
  }

  const name = cfg.node?.id?.name;

  if (!name) {
    return null;
  }

  const binding =
    cfg.path.parentPath?.scope?.getBinding?.(name) ??
    cfg.path.scope?.getBinding?.(name) ??
    null;

  return binding ? table.keyOf(binding, name) : null;
}

/**
 * 取函数在父图（最近的函数 / Program CFG）中对应的节点 id；没有直接节点时为 null。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {WeakMap<object, import("./cfg.js").FunctionCFG>} functionByNode
 * @returns {number | null}
 */
function parentNodeIdOf(cfg, program, functionByNode) {
  if (cfg.kind === "program") {
    return null;
  }

  const parentCfg = parentCFGOf(cfg, program, functionByNode);

  if (!parentCfg) {
    return null;
  }

  const node = parentCfg.nodes.find((candidate) => candidate.node === cfg.node);

  return node ? node.id : null;
}

/**
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {WeakMap<object, import("./cfg.js").FunctionCFG>} functionByNode
 * @returns {import("./cfg.js").FunctionCFG | null}
 */
function parentCFGOf(cfg, program, functionByNode) {
  let path = cfg.path?.parentPath ?? null;

  while (path) {
    if (path.isProgram?.()) {
      return program;
    }

    if (isFunctionNode(path.node)) {
      return functionByNode.get(path.node) ?? null;
    }

    path = path.parentPath;
  }

  return null;
}

/**
 * @param {object[]} cfgs
 * @param {Map<number, object>} referencesById
 * @param {Map<number, string>} functionIdByCfgId
 * @param {Map<string, object[]>} callsByCaller
 * @returns {Map<string, CallGraphSummary>}
 */
function buildSummaries(
  cfgs,
  referencesById,
  functionIdByCfgId,
  callsByCaller
) {
  const summaries = new Map();

  for (const cfg of cfgs) {
    const id = functionIdByCfgId.get(cfg.id);
    const references = referencesById.get(cfg.id);
    const ownCalls = callsByCaller.get(id) ?? [];

    summaries.set(id, {
      id,
      name: cfg.name ?? null,
      parameterKeys: uniqueStrings(
        references.entryDefs
          .filter((def) => def.defKind === "param")
          .map((def) => def.bindingKey)
      ),
      returnExpressions: cfg.nodes.filter((node) => node.kind === "return")
        .length,
      calls: ownCalls.map((call) => call.id),
      writes: uniqueStrings(references.writes.map((write) => write.accessPath)),
      mayThrow: cfg.nodes.some((node) => node.kind === "throw"),
    });
  }

  return summaries;
}

/**
 * @param {Array<string | null>} values
 * @returns {string[]}
 */
function uniqueStrings(values) {
  const result = [];

  for (const value of values) {
    if (value != null && !result.includes(value)) {
      result.push(value);
    }
  }

  return result;
}
