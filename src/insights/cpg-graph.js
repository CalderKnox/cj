/**
 * CPG 构建的共享原语：节点 / 边分配、预算、稳定 id 与排序键。
 *
 * 这里不包含任何分析语义，只保证所有图构建路径使用同一套有界、确定、
 * JSON 安全的分配规则。`cpg.js`（装配）、`dug.js`（定义 / 使用 / 流边）
 * 共享本模块，避免各自实现一套 id 或排序。
 */

/** 节点类型，顺序即报告中的文档顺序。 */
export const CPG_NODE_TYPES = Object.freeze([
  "Function",
  "CfgNode",
  "Binding",
  "Definition",
  "Use",
  "Call",
]);

/** 边类型，顺序即排序优先级（也是预算耗尽时的保留优先级）。 */
export const CPG_EDGE_KINDS = Object.freeze([
  "CONTAINS",
  "CFG",
  "CALL",
  "REF",
  "CDG",
  "FLOWS_TO",
  "REACHING_DEF",
]);

/** 默认预算；可通过 `buildCPG(..., { maxNodes, maxEdges })` 覆盖。 */
export const CPG_BUDGETS = Object.freeze({
  maxNodes: 100_000,
  maxEdges: 500_000,
});

/**
 * @param {{ dataflowByCfgId?: Map<number, object>, maxEdges: number }} options
 * @returns {object}
 */
export function createGraphState(options) {
  return {
    nodes: [],
    edges: [],
    edgeKeys: new Set(),
    nodeById: new Map(),
    nextNodeId: 0,
    maxEdges: options.maxEdges,
    truncated: false,
    limitations: new Set(),
    functionNodeByCfgId: new Map(),
    functionNodeByFunctionId: new Map(),
    cfgNodeByKey: new Map(),
    bindingNodeByKey: new Map(),
    definitionNodeByKey: new Map(),
    useNodeByKey: new Map(),
    callNodeByOpId: new Map(),
    definitionsByCfgNode: new Map(),
    usesByCfgNode: new Map(),
    refCandidates: [],
    dataflowByCfgId: options.dataflowByCfgId ?? new Map(),
  };
}

/**
 * @param {object} state
 * @param {{ maxNodes: number }} budgets
 * @param {string} type
 * @param {object} fields
 * @returns {object | null}
 */
export function addNode(state, budgets, type, fields) {
  if (state.nodes.length >= budgets.maxNodes) {
    state.truncated = true;
    state.limitations.add("cpg-node-budget");

    return null;
  }

  const node = { id: `n${state.nextNodeId++}`, type, ...fields };

  state.nodes.push(node);
  state.nodeById.set(node.id, node);

  return node;
}

/**
 * @param {object} state
 * @param {string} kind
 * @param {object} from
 * @param {object} to
 * @param {object} [fields]
 * @returns {boolean} 边是否已存在或被成功写入；预算耗尽时为 false。
 */
export function addEdge(state, kind, from, to, fields = {}) {
  const key = `${kind}|${from.id}|${to.id}|${fields.label ?? ""}|${fields.role ?? ""}|${fields.resolution ?? ""}|${fields.bindingKey ?? ""}`;

  if (state.edgeKeys.has(key)) {
    return true;
  }

  if (state.edges.length >= state.maxEdges) {
    state.truncated = true;
    state.limitations.add("cpg-edge-budget");

    return false;
  }

  state.edgeKeys.add(key);
  state.edges.push({ kind, from: from.id, to: to.id, ...fields });

  return true;
}

/**
 * @param {Map<string, object[]>} buckets
 * @param {string} key
 * @param {object} value
 */
export function addToBucket(buckets, key, value) {
  const list = buckets.get(key);

  if (list) {
    list.push(value);
  } else {
    buckets.set(key, [value]);
  }
}

/**
 * @param {number} cfgId
 * @param {number} nodeId
 * @returns {string}
 */
export function cfgKey(cfgId, nodeId) {
  return `${cfgId}:${nodeId}`;
}

/**
 * 读取点的稳定身份：同一语句内同一名字的不同出现用行列区分。
 *
 * @param {number} cfgId
 * @param {object} record
 * @returns {string}
 */
export function useKey(cfgId, record) {
  const line = record.loc?.start?.line ?? "";
  const column = record.loc?.start?.column ?? "";

  return `${cfgId}:${record.nodeId}:${record.name}:${record.bindingKey}:${record.accessPath}:${line}:${column}`;
}

/**
 * @param {object[]} reads
 * @returns {object[]}
 */
export function sortedReads(reads) {
  return [...reads].sort(
    (left, right) =>
      left.nodeId - right.nodeId ||
      compareText(left.accessPath, right.accessPath) ||
      compareText(left.name, right.name) ||
      (left.loc?.start?.line ?? 0) - (right.loc?.start?.line ?? 0) ||
      (left.loc?.start?.column ?? 0) - (right.loc?.start?.column ?? 0)
  );
}

/**
 * @param {object} options
 * @returns {{
 *   maxNodes: number,
 *   maxEdges: number,
 *   maxCdgEdges: number,
 *   maxCdgNodes: number,
 * }}
 */
export function normalizeBudgets(options) {
  return {
    maxNodes: budgetInteger(options.maxNodes, CPG_BUDGETS.maxNodes),
    maxEdges: budgetInteger(options.maxEdges, CPG_BUDGETS.maxEdges),
    maxCdgEdges: budgetInteger(options.maxCdgEdges, 100_000),
    maxCdgNodes: budgetInteger(options.maxCdgNodes, 2_000),
  };
}

/**
 * 预算覆盖允许 0（明确禁用某一类产物），负数与非整数才回退默认值。
 *
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function budgetInteger(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * @param {string} key
 * @returns {string}
 */
export function deriveName(key) {
  if (key.startsWith("global:")) {
    return key.slice("global:".length);
  }

  return key;
}

/**
 * 按 id 去除重复并保证 Program 在最前；结果按 cfg id 升序。
 *
 * 洞察内核（CFA / 约束 / 类型 / 探针计划）共用这一个顺序，避免各自维护
 * 一份会漂移的“所有 CFG”遍历。
 *
 * @param {object | undefined} programCFG `buildProgramCFG()` 的结果
 * @returns {object[]}
 */
export function orderedCfgs(programCFG) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    return [];
  }

  const result = [];
  const seen = new Set();

  for (const cfg of [programCFG.program, ...programCFG.functions]) {
    if (!cfg || seen.has(cfg.id)) {
      continue;
    }

    seen.add(cfg.id);
    result.push(cfg);
  }

  return result.sort((left, right) => left.id - right.id);
}

/**
 * 与区域设置无关的字符串比较。
 *
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareText(left, right) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareNodeIds(left, right) {
  return Number(left.slice(1)) - Number(right.slice(1));
}
