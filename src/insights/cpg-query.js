import { compareNodeIds, compareText } from "./cpg-graph.js";

/**
 * CPG 的只读查询与切片：图本身已经包含 CFG / CDG / REF / CALL /
 * REACHING_DEF / FLOWS_TO 事实，这里只做邻接遍历，不新增分析语义。
 *
 * 切片是 **may 切片**：`REACHING_DEF` 是 may 边，排除在切片外的节点不构成
 * “不会执行”或“值无影响”的证明。任何预算截断或图本身不完整都会让结果的
 * `complete` 为 `false`。
 */

const DATA_KINDS = Object.freeze(["REACHING_DEF", "FLOWS_TO"]);
const CONTROL_KINDS = Object.freeze(["CDG"]);
const SITE_TYPES = new Set(["Definition", "Use", "Call"]);

/**
 * 建立邻接索引。调用方可以在一次查询内复用它；图变化后必须重建。
 *
 * @param {object} cpg `buildCPG()` 的结果
 * @returns {{
 *   byId: Map<string, object>,
 *   outgoing: Map<string, object[]>,
 *   incoming: Map<string, object[]>,
 *   containerOf: Map<string, string>,
 *   functionByCfgId: Map<number, string>,
 * }}
 */
export function createCPGIndex(cpg) {
  const byId = new Map();
  const outgoing = new Map();
  const incoming = new Map();
  const containerOf = new Map();
  const functionByCfgId = new Map();

  for (const node of cpg.nodes ?? []) {
    byId.set(node.id, node);

    if (node.type === "Function") {
      functionByCfgId.set(node.cfgId, node.id);
    }
  }

  for (const edge of cpg.edges ?? []) {
    pushEdge(outgoing, edge.from, edge);
    pushEdge(incoming, edge.to, edge);

    const from = byId.get(edge.from);
    const to = byId.get(edge.to);

    if (
      edge.kind === "CONTAINS" &&
      from?.type === "CfgNode" &&
      SITE_TYPES.has(to?.type)
    ) {
      containerOf.set(edge.to, edge.from);
    }
  }

  return { byId, outgoing, incoming, containerOf, functionByCfgId };
}

/**
 * @param {Map<string, object[]>} index
 * @param {string} key
 * @param {object} edge
 */
function pushEdge(index, key, edge) {
  const list = index.get(key);

  if (list) {
    list.push(edge);
  } else {
    index.set(key, [edge]);
  }
}

/**
 * @param {object} cpg
 * @param {string} nodeId
 * @param {{ kinds?: string[], direction?: "out" | "in" }} [options]
 * @returns {Array<{ edge: object, node: object }>}
 */
export function cpgNeighbors(cpg, nodeId, options = {}) {
  const index = createCPGIndex(cpg);
  const direction = options.direction === "in" ? "in" : "out";
  const edges =
    (direction === "in" ? index.incoming : index.outgoing).get(nodeId) ?? [];
  const kinds = options.kinds ? new Set(options.kinds) : null;

  return edges
    .filter((edge) => !kinds || kinds.has(edge.kind))
    .map((edge) => ({
      edge,
      node: index.byId.get(direction === "in" ? edge.from : edge.to) ?? null,
    }))
    .filter((entry) => entry.node)
    .sort((left, right) => compareNodeIds(left.node.id, right.node.id));
}

/**
 * @param {object} cpg
 * @param {string[] | string} starts
 * @param {{
 *   kinds?: string[],
 *   direction?: "out" | "in",
 *   maxNodes?: number,
 * }} [options]
 * @returns {{ nodes: string[], truncated: boolean }}
 */
export function cpgReachable(cpg, starts, options = {}) {
  const index = createCPGIndex(cpg);
  const kinds = options.kinds ? new Set(options.kinds) : null;
  const direction = options.direction === "in" ? "in" : "out";
  const maxNodes = positiveInteger(options.maxNodes, 10_000);
  const queue = normalizeStarts(starts).filter((id) => index.byId.has(id));
  const seen = new Set(queue);
  let truncated = false;

  for (let indexInQueue = 0; indexInQueue < queue.length; indexInQueue++) {
    const current = queue[indexInQueue];
    const edges =
      (direction === "in" ? index.incoming : index.outgoing).get(current) ?? [];

    for (const edge of edges) {
      if (kinds && !kinds.has(edge.kind)) {
        continue;
      }

      const next = direction === "in" ? edge.from : edge.to;
      if (seen.has(next)) {
        continue;
      }

      if (seen.size >= maxNodes) {
        truncated = true;
        break;
      }

      seen.add(next);
      queue.push(next);
    }

    if (truncated) {
      break;
    }
  }

  return { nodes: [...seen].sort(compareNodeIds), truncated };
}

/**
 * 后向（backward）may 切片：数据依赖 + 控制依赖 + 容器提升。
 *
 * @param {object} cpg
 * @param {string[] | string} starts
 * @param {{ maxNodes?: number, includeData?: boolean, includeControl?: boolean }} [options]
 * @returns {object}
 */
export function cpgBackwardSlice(cpg, starts, options = {}) {
  return slice(cpg, starts, "backward", options);
}

/**
 * 前向（forward）may 切片：数据依赖 + 控制依赖 + 容器提升。
 *
 * @param {object} cpg
 * @param {string[] | string} starts
 * @param {{ maxNodes?: number, includeData?: boolean, includeControl?: boolean }} [options]
 * @returns {object}
 */
export function cpgForwardSlice(cpg, starts, options = {}) {
  return slice(cpg, starts, "forward", options);
}

/**
 * @param {object} cpg
 * @param {string[] | string} starts
 * @param {"backward" | "forward"} direction
 * @param {{ maxNodes?: number, includeData?: boolean, includeControl?: boolean }} options
 * @returns {object}
 */
function slice(cpg, starts, direction, options) {
  const index = createCPGIndex(cpg);
  const maxNodes = positiveInteger(options.maxNodes, 10_000);
  const includeData = options.includeData !== false;
  const includeControl = options.includeControl !== false;
  const selected = new Set();
  const dataQueue = [];
  const controlQueue = [];
  let truncated = false;

  const select = (id) => {
    if (!index.byId.has(id) || selected.has(id)) {
      return false;
    }

    if (selected.size >= maxNodes) {
      truncated = true;
      return false;
    }

    selected.add(id);

    return true;
  };

  const enqueueData = (id) => {
    if (select(id)) {
      dataQueue.push(id);
    }
  };

  for (const id of normalizeStarts(starts)) {
    enqueueData(id);
  }

  let dataCursor = 0;
  let controlCursor = 0;

  // 控制依赖会引入新的数据节点（谓词的输入），因此两个队列必须交替排空，
  // 不能先跑完数据队列再跑控制队列。
  while (true) {
    if (truncated) {
      break;
    }

    if (dataCursor < dataQueue.length) {
      processDataNode(dataQueue[dataCursor++]);
      continue;
    }

    if (controlCursor < controlQueue.length) {
      processControlNode(controlQueue[controlCursor++]);
      continue;
    }

    break;
  }

  function processDataNode(id) {
    const node = index.byId.get(id);

    if (!node) {
      return;
    }

    liftToContainer(id, node);

    if (includeControl && node.type === "CfgNode") {
      controlQueue.push(id);
    }

    if (!includeData) {
      return;
    }

    if (node.type === "CfgNode" || node.type === "Call") {
      addContainedUses(id);
    }

    for (const edge of edgeSet(index, id, direction, DATA_KINDS)) {
      enqueueData(direction === "backward" ? edge.from : edge.to);
    }
  }

  function processControlNode(id) {
    if (!includeControl) {
      return;
    }

    for (const edge of edgeSet(index, id, direction, CONTROL_KINDS)) {
      const next = direction === "backward" ? edge.from : edge.to;

      if (!select(next)) {
        continue;
      }

      controlQueue.push(next);

      if (direction === "backward") {
        addContainedUses(next);
      } else {
        addContainedSites(index, next, enqueueData);
      }
    }
  }

  function liftToContainer(id, node) {
    if (!SITE_TYPES.has(node.type)) {
      return;
    }

    const container = index.containerOf.get(id);

    if (container) {
      enqueueData(container);
    }
  }

  function addContainedUses(id) {
    addContainedSites(index, id, enqueueData, "Use");
  }

  const limitations = ["cpg-slice-may"];

  if (truncated) {
    limitations.push("cpg-slice-truncated");
  }

  for (const limitation of cpg.limitations ?? []) {
    if (typeof limitation === "string") {
      limitations.push(limitation);
    }
  }

  return {
    schemaVersion: 1,
    direction,
    nodes: [...selected].sort(compareNodeIds),
    complete: !truncated && cpg.complete === true,
    truncated,
    limitations: [...new Set(limitations)].sort(compareText),
  };
}

/**
 * @param {object} index
 * @param {string} id
 * @param {"backward" | "forward"} direction
 * @param {ReadonlyArray<string>} kinds
 * @returns {object[]}
 */
function edgeSet(index, id, direction, kinds) {
  const edges =
    (direction === "backward" ? index.incoming : index.outgoing).get(id) ?? [];

  return edges.filter((edge) => kinds.includes(edge.kind));
}

/**
 * 把 CFG 节点（或 Call）的包含站点加入切片。
 *
 * @param {object} index
 * @param {string} id
 * @param {(id: string) => void} enqueue
 * @param {string} [onlyType]
 */
function addContainedSites(index, id, enqueue, onlyType) {
  for (const edge of index.outgoing.get(id) ?? []) {
    if (edge.kind !== "CONTAINS") {
      continue;
    }

    const node = index.byId.get(edge.to);

    if (node && (!onlyType || node.type === onlyType)) {
      enqueue(edge.to);
    }
  }
}

/**
 * @param {object} cpg
 * @param {string} functionNodeId
 * @returns {{ calls: string[], callers: string[] }}
 */
export function cpgCallersOf(cpg, functionNodeId) {
  const index = createCPGIndex(cpg);
  const calls = (index.incoming.get(functionNodeId) ?? [])
    .filter((edge) => edge.kind === "CALL")
    .map((edge) => edge.from);
  const callers = calls
    .map((callId) => index.byId.get(callId)?.cfgId)
    .map((cfgId) => index.functionByCfgId.get(cfgId) ?? null)
    .filter(Boolean);

  return {
    calls: uniqueSortedIds(calls),
    callers: uniqueSortedIds(callers),
  };
}

/**
 * @param {object} cpg
 * @param {string} functionNodeId
 * @returns {{ calls: string[], callees: string[] }}
 */
export function cpgCalleesOf(cpg, functionNodeId) {
  const index = createCPGIndex(cpg);
  const functionNode = index.byId.get(functionNodeId);
  const calls = [];

  for (const node of cpg.nodes ?? []) {
    if (node.type === "Call" && node.cfgId === functionNode?.cfgId) {
      calls.push(node.id);
    }
  }

  const callees = [];

  for (const callId of calls) {
    for (const edge of index.outgoing.get(callId) ?? []) {
      if (edge.kind === "CALL") {
        callees.push(edge.to);
      }
    }
  }

  return {
    calls: uniqueSortedIds(calls),
    callees: uniqueSortedIds(callees),
  };
}

/**
 * 某个定义的直接使用点。
 *
 * @param {object} cpg
 * @param {string} definitionNodeId
 * @returns {string[]}
 */
export function cpgDefUseChain(cpg, definitionNodeId) {
  const index = createCPGIndex(cpg);

  return uniqueSortedIds(
    (index.outgoing.get(definitionNodeId) ?? [])
      .filter((edge) => edge.kind === "REACHING_DEF")
      .map((edge) => edge.to)
  );
}

/**
 * 某个读取点可能来自的定义。
 *
 * @param {object} cpg
 * @param {string} useNodeId
 * @returns {string[]}
 */
export function cpgDefinitionsOf(cpg, useNodeId) {
  const index = createCPGIndex(cpg);

  return uniqueSortedIds(
    (index.incoming.get(useNodeId) ?? [])
      .filter((edge) => edge.kind === "REACHING_DEF")
      .map((edge) => edge.from)
  );
}

/**
 * DFG 视图：把 `REACHING_DEF` 投影到包含它们的 CFG 节点对。
 * 同一语句内的自环被丢弃；这是派生视图，不新增图存储。
 *
 * @param {object} cpg
 * @returns {Array<{ from: string, to: string, bindingKey: string | null }>}
 */
export function cpgDataFlowEdges(cpg) {
  const index = createCPGIndex(cpg);
  const seen = new Set();
  const edges = [];

  for (const edge of cpg.edges ?? []) {
    if (edge.kind !== "REACHING_DEF") {
      continue;
    }

    const from = index.containerOf.get(edge.from);
    const to = index.containerOf.get(edge.to);

    if (!from || !to || from === to) {
      continue;
    }

    const key = `${from}|${to}|${edge.bindingKey ?? ""}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    edges.push({ from, to, bindingKey: edge.bindingKey ?? null });
  }

  return edges.sort(
    (left, right) =>
      compareNodeIds(left.from, right.from) ||
      compareNodeIds(left.to, right.to) ||
      compareText(left.bindingKey ?? "", right.bindingKey ?? "")
  );
}

/**
 * PDG 视图：`CDG` 边 + 语句级 DFG 边（派生）。
 *
 * @param {object} cpg
 * @returns {{ control: object[], data: object[] }}
 */
export function cpgProgramDependenceEdges(cpg) {
  return {
    control: (cpg.edges ?? [])
      .filter((edge) => edge.kind === "CDG")
      .map((edge) => ({
        from: edge.from,
        to: edge.to,
        labels: [...(edge.labels ?? [])],
      })),
    data: cpgDataFlowEdges(cpg),
  };
}

/**
 * @param {string[] | string} starts
 * @returns {string[]}
 */
function normalizeStarts(starts) {
  const values = Array.isArray(starts) ? starts : [starts];

  return [...new Set(values.filter((value) => typeof value === "string"))].sort(
    compareNodeIds
  );
}

/**
 * @param {string[]} ids
 * @returns {string[]}
 */
function uniqueSortedIds(ids) {
  return [...new Set(ids)].sort(compareNodeIds);
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
