import type { DataflowResult } from "./dataflow.js";

/**
 * CPG 构建的共享原语：节点 / 边分配、预算、稳定 id 与排序键。
 *
 * 这里不包含任何分析语义，只保证所有图构建路径使用同一套有界、确定、
 * JSON 安全的分配规则。`cpg.js`（装配）、`dug.ts`（定义 / 使用 / 流边）
 * 共享本模块，避免各自实现一套 id 或排序。
 */

/** 节点类型，顺序即报告中的文档顺序。 */
export const CPG_NODE_TYPES: readonly string[] = Object.freeze([
  "Function",
  "CfgNode",
  "Binding",
  "Definition",
  "Use",
  "Call",
]);

/** 边类型，顺序即排序优先级（也是预算耗尽时的保留优先级）。 */
export const CPG_EDGE_KINDS: readonly string[] = Object.freeze([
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

/** Babel 位置投影。 */
export interface CpgPosition {
  readonly line: number;
  readonly column: number;
  readonly index?: number | null;
}

/** 可归一化为 CPG source location 的输入投影。 */
export interface CpgLocationInput {
  readonly start?: {
    readonly line?: number;
    readonly column?: number;
    readonly index?: number | null;
  } | null;
  readonly end?: {
    readonly line?: number;
    readonly column?: number;
    readonly index?: number | null;
  } | null;
  readonly filename?: string | null;
  readonly identifierName?: string | null;
}

/** CPG 可持久化的 Babel source location。 */
export interface CpgSourceLocation {
  readonly start: CpgPosition;
  readonly end: CpgPosition;
  readonly filename: string | null;
  readonly identifierName: string | null;
}

/** CPG 字段允许的 JSON 安全值。 */
export type CpgValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | CpgSourceLocation
  | readonly CpgValue[]
  | { readonly [key: string]: CpgValue };

/** CPG 附加字段。 */
export type CpgFields = Readonly<{ [key: string]: CpgValue }>;

/** CPG 节点。 */
export interface CpgNode {
  readonly id: string;
  readonly type: string;
  readonly [key: string]: CpgValue;
}

/** CPG 边。 */
export interface CpgEdge {
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  readonly [key: string]: CpgValue;
}

/** 延迟发射的 REF 边候选。 */
export interface RefCandidate {
  readonly from: CpgNode;
  readonly to: CpgNode;
  readonly role: "def" | "use" | "call";
}

/** 单次 CPG 构建的共享可变状态。 */
export interface GraphState {
  readonly nodes: CpgNode[];
  readonly edges: CpgEdge[];
  readonly edgeKeys: Set<string>;
  readonly nodeById: Map<string, CpgNode>;
  nextNodeId: number;
  readonly maxEdges: number;
  truncated: boolean;
  readonly limitations: Set<string>;
  readonly functionNodeByCfgId: Map<number, CpgNode>;
  readonly functionNodeByFunctionId: Map<string, CpgNode>;
  readonly cfgNodeByKey: Map<string, CpgNode>;
  readonly bindingNodeByKey: Map<string, CpgNode>;
  readonly definitionNodeByKey: Map<string, CpgNode>;
  readonly useNodeByKey: Map<string, CpgNode>;
  readonly callNodeByOpId: Map<number, CpgNode>;
  readonly definitionsByCfgNode: Map<string, CpgNode[]>;
  readonly usesByCfgNode: Map<string, CpgNode[]>;
  readonly refCandidates: RefCandidate[];
  readonly dataflowByCfgId: ReadonlyMap<number, DataflowResult>;
}

/** CPG 各类产物的预算。 */
export interface GraphBudgets {
  readonly maxNodes: number;
  readonly maxEdges: number;
  readonly maxCdgEdges: number;
  readonly maxCdgNodes: number;
}

/** 可由调用方覆盖的预算字段。 */
export interface GraphBudgetOptions {
  readonly maxNodes?: number;
  readonly maxEdges?: number;
  readonly maxCdgEdges?: number;
  readonly maxCdgNodes?: number;
}

interface SourceLocation {
  readonly start?: { readonly line?: number; readonly column?: number } | null;
}

interface ReadRecord {
  readonly nodeId: number;
  readonly name: string;
  readonly bindingKey: string;
  readonly accessPath: string;
  readonly loc?: SourceLocation | null;
}

interface ProgramCFGLike {
  readonly id: number;
}

/** 将 Babel / reference 位置投影归一化为纯 JSON source location。 */
export function toCpgSourceLocation(loc: CpgLocationInput | null | undefined) {
  const line = loc?.start?.line;
  const column = loc?.start?.column;

  if (
    typeof line !== "number" ||
    typeof column !== "number" ||
    !Number.isFinite(line) ||
    !Number.isFinite(column)
  ) {
    return null;
  }

  const endLine = loc?.end?.line;
  const endColumn = loc?.end?.column;
  const result: CpgSourceLocation = {
    start: {
      line,
      column,
      index: loc?.start?.index ?? null,
    },
    end: {
      line:
        typeof endLine === "number" && Number.isFinite(endLine)
          ? endLine
          : line,
      column:
        typeof endColumn === "number" && Number.isFinite(endColumn)
          ? endColumn
          : column,
      index: loc?.end?.index ?? loc?.start?.index ?? null,
    },
    filename: loc?.filename ?? null,
    identifierName: loc?.identifierName ?? null,
  };

  return result;
}

/** 建立一次 CPG 构建的空状态。 */
export function createGraphState(options: {
  readonly dataflowByCfgId?: ReadonlyMap<number, DataflowResult>;
  readonly maxEdges: number;
}) {
  const state: GraphState = {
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

  return state;
}

/** 在节点预算内分配并登记一个稳定节点。 */
export function addNode(
  state: GraphState,
  budgets: Pick<GraphBudgets, "maxNodes">,
  type: string,
  fields: CpgFields
) {
  if (state.nodes.length >= budgets.maxNodes) {
    state.truncated = true;
    state.limitations.add("cpg-node-budget");

    return null;
  }

  const node: CpgNode = { id: `n${state.nextNodeId++}`, type };
  assignFields(node, fields, ["id", "type"]);

  state.nodes.push(node);
  state.nodeById.set(node.id, node);

  return node;
}

/** 在边预算内分配一条稳定、去重的边。 */
export function addEdge(
  state: GraphState,
  kind: string,
  from: CpgNode,
  to: CpgNode,
  fields: CpgFields = {}
) {
  const key = JSON.stringify([
    kind,
    from.id,
    to.id,
    fields.label ?? null,
    fields.labels ?? null,
    fields.role ?? null,
    fields.resolution ?? null,
    fields.bindingKey ?? null,
    fields.may ?? null,
  ]);

  if (state.edgeKeys.has(key)) {
    return true;
  }

  if (state.edges.length >= state.maxEdges) {
    state.truncated = true;
    state.limitations.add("cpg-edge-budget");

    return false;
  }

  state.edgeKeys.add(key);
  const edge: CpgEdge = { kind, from: from.id, to: to.id };
  assignFields(edge, fields, ["id", "kind", "from", "to"]);
  state.edges.push(edge);

  return true;
}

/** 原型安全地复制附加字段，并保护节点 / 边的保留身份字段不被覆盖。 */
function assignFields<T extends object>(
  target: T,
  fields: CpgFields,
  reserved: readonly string[]
) {
  for (const key of Object.keys(fields)) {
    if (reserved.includes(key)) {
      continue;
    }

    Object.defineProperty(target, key, {
      value: fields[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

/** 向以稳定 key 分组的桶追加记录。 */
export function addToBucket<T>(
  buckets: Map<string, T[]>,
  key: string,
  value: T
) {
  const list = buckets.get(key);

  if (list) {
    list.push(value);
  } else {
    buckets.set(key, [value]);
  }
}

/** 生成 CFG 节点与 AST 节点的稳定复合键。 */
export function cfgKey(cfgId: number, nodeId: number | string) {
  return `${cfgId}:${nodeId}`;
}

/**
 * 读取点的稳定身份：同一语句内同一名字的不同出现用行列区分。
 */
export function useKey(cfgId: number, record: ReadRecord) {
  const line = record.loc?.start?.line ?? "";
  const column = record.loc?.start?.column ?? "";

  return `${cfgId}:${record.nodeId}:${record.name}:${record.bindingKey}:${record.accessPath}:${line}:${column}`;
}

/** 按程序点、访问路径、名字与位置稳定排序读取点。 */
export function sortedReads(reads: readonly ReadRecord[]) {
  return [...reads].sort(
    (left, right) =>
      left.nodeId - right.nodeId ||
      compareText(left.accessPath, right.accessPath) ||
      compareText(left.name, right.name) ||
      (left.loc?.start?.line ?? 0) - (right.loc?.start?.line ?? 0) ||
      (left.loc?.start?.column ?? 0) - (right.loc?.start?.column ?? 0)
  );
}

/** 归一化所有 CPG 预算；缺省字段使用模块默认值。 */
export function normalizeBudgets(options: GraphBudgetOptions) {
  const result: GraphBudgets = {
    maxNodes: budgetInteger(options.maxNodes, CPG_BUDGETS.maxNodes),
    maxEdges: budgetInteger(options.maxEdges, CPG_BUDGETS.maxEdges),
    maxCdgEdges: budgetInteger(options.maxCdgEdges, 100_000),
    maxCdgNodes: budgetInteger(options.maxCdgNodes, 2_000),
  };

  return result;
}

/**
 * 预算覆盖允许 0（明确禁用某一类产物），负数与非整数才回退默认值。
 */
export function budgetInteger(value: number | undefined, fallback: number) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : fallback;
}

/** 从 binding key 派生可读名字。 */
export function deriveName(key: string) {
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
 */
export function orderedCfgs(
  programCFG:
    | {
        readonly program?: ProgramCFGLike;
        readonly functions?: ProgramCFGLike[];
      }
    | null
    | undefined
) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    return [];
  }

  const result: ProgramCFGLike[] = [];
  const seen = new Set<number>();

  for (const cfg of [programCFG.program, ...programCFG.functions]) {
    if (!cfg || seen.has(cfg.id)) {
      continue;
    }

    seen.add(cfg.id);
    result.push(cfg);
  }

  return result.sort((left, right) => left.id - right.id);
}

/** 与区域设置无关的字符串比较。 */
export function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** 比较 `n<number>` 形式的稳定节点 id；非数值 id 回退到确定性的文本序。 */
export function compareNodeIds(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  const difference = Number(left.slice(1)) - Number(right.slice(1));

  if (Number.isFinite(difference) && difference !== 0) {
    return difference;
  }

  return compareText(left, right);
}
