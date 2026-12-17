import { positiveInteger } from "@cj/core/shared/budgets.js";

import type { CpgEdge, CpgNode } from "./cpg-graph.js";
import { compareNodeIds, compareText } from "./cpg-graph.js";

/**
 * CPG 的只读查询与切片：图本身已经包含 CFG / CDG / REF / CALL /
 * REACHING_DEF / FLOWS_TO 事实，这里只做邻接遍历，不新增分析语义。
 *
 * 切片是 **may 切片**：`REACHING_DEF` 是 may 边，排除在切片节点外的节点不构成
 * “不会执行”或“值无影响”的证明。任何预算截断或图本身不完整都会让结果的
 * `complete` 为 `false`。
 */

const DATA_KINDS: readonly string[] = Object.freeze([
  "REACHING_DEF",
  "FLOWS_TO",
]);
const CONTROL_KINDS: readonly string[] = Object.freeze(["CDG"]);
const SITE_TYPES: ReadonlySet<string> = new Set(["Definition", "Use", "Call"]);

/** CPG 查询消费的节点投影。 */
export interface CpgQueryNode extends CpgNode {
  readonly cfgId?: number | null;
  readonly nodeId?: number | null;
  readonly cfgKind?: string | null;
  readonly name?: string | null;
}

/** CPG 查询消费的边投影。 */
export interface CpgQueryEdge extends CpgEdge {
  readonly bindingKey?: string | null;
  readonly labels?: readonly string[];
}

/** CPG 查询消费的图投影。 */
export interface CpgQueryGraph {
  readonly nodes?: readonly CpgQueryNode[];
  readonly edges?: readonly CpgQueryEdge[];
  readonly complete?: boolean;
  readonly limitations?: readonly string[];
}

/** 可复用的只读邻接索引。 */
export interface CPGIndex {
  readonly byId: Map<string, CpgQueryNode>;
  readonly outgoing: Map<string, CpgQueryEdge[]>;
  readonly incoming: Map<string, CpgQueryEdge[]>;
  readonly containerOf: Map<string, string>;
  readonly functionByCfgId: Map<number, string>;
}

/** 一次邻接查询结果。 */
export interface CPGNeighbor {
  readonly edge: CpgQueryEdge;
  readonly node: CpgQueryNode;
}

/** 可达节点查询结果。 */
export interface CPGReachability {
  readonly nodes: string[];
  readonly truncated: boolean;
}

/** may 切片结果。 */
export interface CPGSlice {
  readonly schemaVersion: 1;
  readonly direction: "backward" | "forward";
  readonly nodes: string[];
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: string[];
}

/** 调用关系查询结果。 */
export interface CPGCallers {
  readonly calls: string[];
  readonly callers: string[];
}

/** 被调关系查询结果。 */
export interface CPGCallees {
  readonly calls: string[];
  readonly callees: string[];
}

/** 语句级 DFG 边。 */
export interface CPGDataFlowEdge {
  readonly from: string;
  readonly to: string;
  readonly bindingKey: string | null;
}

/** 控制依赖边。 */
export interface CPGControlEdge {
  readonly from: string;
  readonly to: string;
  readonly labels: string[];
}

/** PDG 的 control / data 投影。 */
export interface CPGProgramDependence {
  readonly control: CPGControlEdge[];
  readonly data: CPGDataFlowEdge[];
}

/** 邻接查询选项。 */
export interface CPGNeighborOptions {
  readonly kinds?: readonly string[];
  readonly direction?: "out" | "in";
}

/** 可达性查询选项。 */
export interface CPGReachabilityOptions {
  readonly kinds?: readonly string[];
  readonly direction?: "out" | "in";
  readonly maxNodes?: number;
}

/** may 切片预算与依赖类别选项。 */
export interface CPGSliceOptions {
  readonly maxNodes?: number;
  readonly includeData?: boolean;
  readonly includeControl?: boolean;
}

/**
 * 建立邻接索引。调用方可以在一次查询内复用它；图变化后必须重建。
 */
export function createCPGIndex(cpg: CpgQueryGraph) {
  const byId = new Map<string, CpgQueryNode>();
  const outgoing = new Map<string, CpgQueryEdge[]>();
  const incoming = new Map<string, CpgQueryEdge[]>();
  const containerOf = new Map<string, string>();
  const functionByCfgId = new Map<number, string>();

  for (const node of asList(cpg.nodes)) {
    byId.set(node.id, node);

    if (
      node.type === "Function" &&
      typeof node.cfgId === "number" &&
      Number.isInteger(node.cfgId)
    ) {
      functionByCfgId.set(node.cfgId, node.id);
    }
  }

  for (const edge of asList(cpg.edges)) {
    pushEdge(outgoing, edge.from, edge);
    pushEdge(incoming, edge.to, edge);

    const from = byId.get(edge.from);
    const to = byId.get(edge.to);

    if (
      edge.kind === "CONTAINS" &&
      from?.type === "CfgNode" &&
      to &&
      SITE_TYPES.has(to.type)
    ) {
      containerOf.set(edge.to, edge.from);
    }
  }

  const result: CPGIndex = {
    byId,
    outgoing,
    incoming,
    containerOf,
    functionByCfgId,
  };

  return result;
}

function pushEdge(
  index: Map<string, CpgQueryEdge[]>,
  key: string,
  edge: CpgQueryEdge
) {
  const list = index.get(key);

  if (list) {
    list.push(edge);
  } else {
    index.set(key, [edge]);
  }
}

/** 返回直接邻接边与节点。 */
export function cpgNeighbors(
  cpg: CpgQueryGraph,
  nodeId: string,
  options: CPGNeighborOptions = {}
) {
  const index = createCPGIndex(cpg);
  const direction = options.direction === "in" ? "in" : "out";
  const edges =
    (direction === "in" ? index.incoming : index.outgoing).get(nodeId) ?? [];
  const kinds = options.kinds ? new Set(options.kinds) : null;
  const result: CPGNeighbor[] = [];

  for (const edge of edges) {
    if (kinds && !kinds.has(edge.kind)) {
      continue;
    }

    const node = index.byId.get(direction === "in" ? edge.from : edge.to);

    if (node) {
      result.push({ edge, node });
    }
  }

  return result.sort(
    (left, right) =>
      compareNodeIds(left.node.id, right.node.id) ||
      compareText(left.edge.kind, right.edge.kind) ||
      compareNodeIds(left.edge.from, right.edge.from) ||
      compareNodeIds(left.edge.to, right.edge.to) ||
      compareText(
        JSON.stringify(left.edge.labels ?? []),
        JSON.stringify(right.edge.labels ?? [])
      )
  );
}

/** 返回从起点可达的节点集合。 */
export function cpgReachable(
  cpg: CpgQueryGraph,
  starts: readonly string[] | string,
  options: CPGReachabilityOptions = {}
) {
  const index = createCPGIndex(cpg);
  const kinds = options.kinds ? new Set(options.kinds) : null;
  const direction = options.direction === "in" ? "in" : "out";
  const maxNodes = positiveInteger(options.maxNodes, 10_000);
  const validStarts = parseStarts(starts).ids.filter((id) =>
    index.byId.has(id)
  );
  let truncated = validStarts.length > maxNodes;
  const queue = validStarts.slice(0, maxNodes);
  const seen = new Set<string>(queue);

  for (let indexInQueue = 0; indexInQueue < queue.length; indexInQueue++) {
    const current = queue[indexInQueue];

    if (current == null) {
      continue;
    }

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

  const result: CPGReachability = {
    nodes: [...seen].sort(compareNodeIds),
    truncated,
  };

  return result;
}

/**
 * 后向（backward）may 切片：数据依赖 + 控制依赖 + 容器提升。
 */
export function cpgBackwardSlice(
  cpg: CpgQueryGraph,
  starts: readonly string[] | string,
  options: CPGSliceOptions = {}
) {
  return slice(cpg, starts, "backward", options);
}

/**
 * 前向（forward）may 切片：数据依赖 + 控制依赖 + 容器提升。
 */
export function cpgForwardSlice(
  cpg: CpgQueryGraph,
  starts: readonly string[] | string,
  options: CPGSliceOptions = {}
) {
  return slice(cpg, starts, "forward", options);
}

function slice(
  cpg: CpgQueryGraph,
  starts: readonly string[] | string,
  direction: "backward" | "forward",
  options: CPGSliceOptions
) {
  const index = createCPGIndex(cpg);
  const maxNodes = positiveInteger(options.maxNodes, 10_000);
  const includeData = options.includeData !== false;
  const includeControl = options.includeControl !== false;
  const selected = new Set<string>();
  const dataQueue: string[] = [];
  const controlQueue: string[] = [];
  let truncated = false;

  const select = (id: string) => {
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

  const enqueueData = (id: string) => {
    if (select(id)) {
      dataQueue.push(id);
    }
  };

  const parsedStarts = parseStarts(starts);
  const startsMalformed = parsedStarts.malformed;
  let unknownStart = false;

  for (const id of parsedStarts.ids) {
    if (!index.byId.has(id)) {
      unknownStart = true;
      continue;
    }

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
      const id = dataQueue[dataCursor++];

      if (id != null) {
        processDataNode(id);
      }

      continue;
    }

    if (controlCursor < controlQueue.length) {
      const id = controlQueue[controlCursor++];

      if (id != null) {
        processControlNode(id);
      }

      continue;
    }

    break;
  }

  function processDataNode(id: string) {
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
      if (direction === "backward") {
        addContainedUses(id);
      } else {
        // 前向切片从语句开始时要带上语句产生的定义 / 调用站点，
        // 否则 `let b = 1` 一类无输入读取的语句无法流向后续使用点。
        addContainedSites(index, id, enqueueData);
      }
    }

    for (const edge of edgeSet(index, id, direction, DATA_KINDS)) {
      enqueueData(direction === "backward" ? edge.from : edge.to);
    }
  }

  function processControlNode(id: string) {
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

  function liftToContainer(id: string, node: CpgQueryNode) {
    if (!SITE_TYPES.has(node.type)) {
      return;
    }

    const container = index.containerOf.get(id);

    if (container) {
      enqueueData(container);
    }
  }

  function addContainedUses(id: string) {
    addContainedSites(index, id, enqueueData, "Use");
  }

  const limitations = ["cpg-slice-may"];
  const wellFormed = Array.isArray(cpg.nodes) && Array.isArray(cpg.edges);

  if (!wellFormed || startsMalformed) {
    limitations.push("cpg-slice-malformed");
  }

  if (unknownStart) {
    limitations.push("cpg-slice-start-unknown");
  }

  if (truncated) {
    limitations.push("cpg-slice-truncated");
  }

  for (const limitation of asList(cpg.limitations)) {
    if (typeof limitation === "string") {
      limitations.push(limitation);
    }
  }

  const result: CPGSlice = {
    schemaVersion: 1,
    direction,
    nodes: [...selected].sort(compareNodeIds),
    complete:
      !truncated &&
      wellFormed &&
      !startsMalformed &&
      !unknownStart &&
      cpg.complete === true,
    truncated,
    limitations: [...new Set(limitations)].sort(compareText),
  };

  return result;
}

function edgeSet(
  index: CPGIndex,
  id: string,
  direction: "backward" | "forward",
  kinds: readonly string[]
) {
  const edges =
    (direction === "backward" ? index.incoming : index.outgoing).get(id) ?? [];

  return edges.filter((edge) => kinds.includes(edge.kind));
}

/**
 * 把 CFG 节点（或 Call）的包含站点加入切片。
 */
function addContainedSites(
  index: CPGIndex,
  id: string,
  enqueue: (id: string) => void,
  onlyType?: string
) {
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

/** 返回指向函数节点的调用点及其 caller。 */
export function cpgCallersOf(cpg: CpgQueryGraph, functionNodeId: string) {
  const index = createCPGIndex(cpg);
  const calls = (index.incoming.get(functionNodeId) ?? [])
    .filter((edge) => edge.kind === "CALL")
    .map((edge) => edge.from);
  const callers: string[] = [];

  for (const callId of calls) {
    const cfgId = index.byId.get(callId)?.cfgId;

    if (typeof cfgId !== "number") {
      continue;
    }

    const functionId = index.functionByCfgId.get(cfgId);

    if (functionId) {
      callers.push(functionId);
    }
  }

  const result: CPGCallers = {
    calls: uniqueSortedIds(calls),
    callers: uniqueSortedIds(callers),
  };

  return result;
}

/** 返回函数内调用点及其被调函数。 */
export function cpgCalleesOf(cpg: CpgQueryGraph, functionNodeId: string) {
  const index = createCPGIndex(cpg);
  const functionNode = index.byId.get(functionNodeId);
  const calls: string[] = [];

  // 缺失函数节点、非 Function 节点或缺失 cfgId 的畸形图不能被当作
  // “同一 undefined 作用域”，否则孤儿 Call 节点会被错误归属到未知函数。
  if (
    !functionNode ||
    functionNode.type !== "Function" ||
    typeof functionNode.cfgId !== "number" ||
    !Number.isInteger(functionNode.cfgId)
  ) {
    return { calls: [], callees: [] };
  }

  for (const node of index.byId.values()) {
    if (node.type === "Call" && node.cfgId === functionNode.cfgId) {
      calls.push(node.id);
    }
  }

  const callees: string[] = [];

  for (const callId of calls) {
    for (const edge of index.outgoing.get(callId) ?? []) {
      if (edge.kind === "CALL") {
        callees.push(edge.to);
      }
    }
  }

  const result: CPGCallees = {
    calls: uniqueSortedIds(calls),
    callees: uniqueSortedIds(callees),
  };

  return result;
}

/** 某个定义的直接使用点。 */
export function cpgDefUseChain(cpg: CpgQueryGraph, definitionNodeId: string) {
  const index = createCPGIndex(cpg);

  return uniqueSortedIds(
    (index.outgoing.get(definitionNodeId) ?? [])
      .filter((edge) => edge.kind === "REACHING_DEF")
      .map((edge) => edge.to)
  );
}

/** 某个读取点可能来自的定义。 */
export function cpgDefinitionsOf(cpg: CpgQueryGraph, useNodeId: string) {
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
 */
export function cpgDataFlowEdges(cpg: CpgQueryGraph) {
  const index = createCPGIndex(cpg);
  const seen = new Set<string>();
  const edges: CPGDataFlowEdge[] = [];

  for (const edge of asList(cpg.edges)) {
    if (edge.kind !== "REACHING_DEF") {
      continue;
    }

    const from = index.containerOf.get(edge.from);
    const to = index.containerOf.get(edge.to);

    if (!from || !to || from === to) {
      continue;
    }

    const key = JSON.stringify([from, to, edge.bindingKey ?? null]);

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
 */
export function cpgProgramDependenceEdges(cpg: CpgQueryGraph) {
  const control = asList(cpg.edges)
    .filter((edge) => edge.kind === "CDG")
    .map((edge) => ({
      from: edge.from,
      to: edge.to,
      labels: asList(edge.labels).filter((label) => typeof label === "string"),
    }))
    .sort(
      (left, right) =>
        compareNodeIds(left.from, right.from) ||
        compareNodeIds(left.to, right.to) ||
        compareText(left.labels.join(","), right.labels.join(","))
    );
  const result: CPGProgramDependence = {
    control,
    data: cpgDataFlowEdges(cpg),
  };

  return result;
}

function parseStarts(starts: readonly string[] | string) {
  const values: readonly unknown[] = Array.isArray(starts) ? starts : [starts];
  let malformed = typeof starts !== "string" && !Array.isArray(starts);
  const ids: string[] = [];

  for (const value of values) {
    if (typeof value === "string") {
      ids.push(value);
    } else {
      malformed = true;
    }
  }

  return {
    ids: [...new Set(ids)].sort(compareNodeIds),
    malformed,
  };
}

function asList<Entry>(value: readonly Entry[] | null | undefined) {
  return Array.isArray(value) ? value : [];
}

function uniqueSortedIds(ids: readonly string[]) {
  return [...new Set(ids)].sort(compareNodeIds);
}
