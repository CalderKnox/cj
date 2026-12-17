import { dependencyCycles } from "@cj/core/shared/graph-traversal.js";

import { CPG_EDGE_KINDS, CPG_NODE_TYPES, compareText } from "./cpg-graph.js";
import type { CpgEdge, CpgNode, CpgValue } from "./cpg-graph.js";

/**
 * CPG 结构校验器：只检查图自身的完整性与作用域，不重新推导任何分析事实。
 *
 * 失败关闭：返回诊断而不是抛异常；调用方把诊断 code 并入 `limitations`
 * 并把 `complete` 置为 `false`，但不会丢弃整张图。
 *
 */

/** 单条 CPG 结构诊断。 */
export interface CpgDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly nodeId?: string | null;
  readonly edgeId?: string | null;
}

interface VerifierNode extends CpgNode {
  readonly type: string;
  readonly cfgId?: number;
  readonly bindingKey?: string;
  readonly key?: string;
}

interface VerifierEdge extends CpgEdge {
  readonly id: string;
  readonly label?: string;
  readonly bindingKey?: string;
}

interface VerifierGraph {
  readonly nodes?: readonly VerifierNode[];
  readonly edges?: readonly VerifierEdge[];
}

/** 稳定的诊断 code 集合。 */
export const CPG_VERIFIER_CODES = Object.freeze([
  "cpg/node-id",
  "cpg/node-type",
  "cpg/node-order",
  "cpg/edge-id",
  "cpg/edge-kind",
  "cpg/edge-endpoint",
  "cpg/edge-duplicate",
  "cpg/edge-scope",
  "cpg/reaching-def-binding",
  "cpg/ref-binding",
  "cpg/call-target",
  "cpg/contains-cycle",
  "cpg/serializable",
]);

const NODE_TYPES = new Set(CPG_NODE_TYPES);
const EDGE_KINDS = new Set(CPG_EDGE_KINDS);
const SITE_TYPES = new Set(["Definition", "Use", "Call"]);

/** 校验 CPG 节点、边与结构不变量。 */
export function verifyCPG(graph: VerifierGraph | null | undefined) {
  const diagnostics: CpgDiagnostic[] = [];
  const add = (
    code: string,
    message: string,
    extra: Pick<CpgDiagnostic, "nodeId" | "edgeId"> = {}
  ) => diagnostics.push({ code, message, ...extra });

  const rawNodes: unknown =
    graph && typeof graph === "object" && !Array.isArray(graph)
      ? Reflect.get(graph, "nodes")
      : undefined;
  const rawEdges: unknown =
    graph && typeof graph === "object" && !Array.isArray(graph)
      ? Reflect.get(graph, "edges")
      : undefined;

  if (!Array.isArray(rawNodes)) {
    add("cpg/node-id", "CPG 节点集合缺失或不是数组");
  }

  if (!Array.isArray(rawEdges)) {
    add("cpg/edge-id", "CPG 边集合缺失或不是数组");
  }

  // SAFETY: Array.isArray() above proves the collection shape; each entry is
  // re-validated at runtime before it is exposed or indexed.
  const nodes: readonly VerifierNode[] = Array.isArray(rawNodes)
    ? (rawNodes as readonly VerifierNode[])
    : [];
  // SAFETY: Array.isArray() above proves the collection shape; each edge entry
  // is re-validated at runtime before it is used.
  const edges: readonly VerifierEdge[] = Array.isArray(rawEdges)
    ? (rawEdges as readonly VerifierEdge[])
    : [];
  const byId = new Map<string, VerifierNode>();

  for (const node of nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      add("cpg/node-id", "节点不是对象");
      continue;
    }

    const nodeId: unknown = Reflect.get(node, "id");

    if (typeof nodeId !== "string" || byId.has(nodeId)) {
      add("cpg/node-id", "节点 id 缺失或重复", {
        nodeId: typeof nodeId === "string" ? nodeId : null,
      });
      continue;
    }

    byId.set(nodeId, node);

    if (!NODE_TYPES.has(node.type)) {
      add("cpg/node-type", `未知节点类型: ${String(node.type)}`, {
        nodeId,
      });
    }

    if (!isJsonSafe(node)) {
      add("cpg/serializable", "节点不是纯 JSON 结构", { nodeId });
    }
  }

  const edgeIds = new Set();
  const edgeKeys = new Set();

  for (const edge of edges) {
    if (!edge || typeof edge !== "object" || Array.isArray(edge)) {
      add("cpg/edge-id", "边不是对象");
      continue;
    }

    const edgeId: unknown = Reflect.get(edge, "id");

    if (typeof edgeId !== "string" || edgeIds.has(edgeId)) {
      add("cpg/edge-id", "边 id 缺失或重复", {
        edgeId: typeof edgeId === "string" ? edgeId : null,
      });
      continue;
    }

    edgeIds.add(edgeId);

    if (!EDGE_KINDS.has(edge.kind)) {
      add("cpg/edge-kind", `未知边类型: ${String(edge.kind)}`, {
        edgeId,
      });
    }

    const from = byId.get(edge.from) ?? null;
    const to = byId.get(edge.to) ?? null;

    if (!from || !to) {
      add("cpg/edge-endpoint", "边端点不存在", { edgeId });
      continue;
    }

    const key = [
      edge.kind,
      edge.from,
      edge.to,
      edge.label,
      Reflect.get(edge, "labels"),
      Reflect.get(edge, "role"),
      Reflect.get(edge, "resolution"),
      edge.bindingKey,
    ]
      .map(keyPart)
      .join("\u0000");

    if (edgeKeys.has(key)) {
      add("cpg/edge-duplicate", "重复边", { edgeId });
    }

    edgeKeys.add(key);

    if (!isJsonSafe(edge)) {
      add("cpg/serializable", "边不是纯 JSON 结构", { edgeId });
    }

    checkScope(edge, from, to, add);
  }

  if (hasContainsCycle(nodes, edges)) {
    add("cpg/contains-cycle", "CONTAINS 存在环");
  }

  const sorted = diagnostics.sort(
    (left, right) =>
      compareText(left.code, right.code) ||
      compareText(left.nodeId ?? "", right.nodeId ?? "") ||
      compareText(left.edgeId ?? "", right.edgeId ?? "")
  );

  return { diagnostics: sorted, complete: sorted.length === 0 };
}

/** 安全生成去重键片段：病态 / 循环字段不得让校验器抛异常。 */
function keyPart(value: CpgValue) {
  if (value === null || value === undefined) {
    return "";
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return `${typeof value}:${String(value)}`;
  }

  try {
    return `json:${JSON.stringify(value)}`;
  } catch {
    return `unprintable:${String(value)}`;
  }
}

/** 校验一条边端点与语义类别的作用域约束。 */
function checkScope(
  edge: VerifierEdge,
  from: VerifierNode,
  to: VerifierNode,
  add: (
    code: string,
    message: string,
    extra?: Pick<CpgDiagnostic, "nodeId" | "edgeId">
  ) => void
) {
  if (edge.kind === "CONTAINS") {
    const validFrom = from.type === "Function" || from.type === "CfgNode";
    const validTo =
      to.type === "Function" ||
      to.type === "CfgNode" ||
      SITE_TYPES.has(to.type);

    if (!validFrom || !validTo) {
      add("cpg/edge-scope", "CONTAINS 端点类型不合法", { edgeId: edge.id });
    }

    return;
  }

  if (edge.kind === "CFG" || edge.kind === "CDG") {
    if (
      from.type !== "CfgNode" ||
      to.type !== "CfgNode" ||
      from.cfgId !== to.cfgId
    ) {
      add("cpg/edge-scope", `${edge.kind} 必须连接同一 CFG 的节点`, {
        edgeId: edge.id,
      });
    }

    return;
  }

  if (edge.kind === "REACHING_DEF" || edge.kind === "FLOWS_TO") {
    const expectedFrom = edge.kind === "REACHING_DEF" ? "Definition" : "Use";
    const expectedTo = edge.kind === "REACHING_DEF" ? "Use" : "Definition";

    if (
      from.type !== expectedFrom ||
      to.type !== expectedTo ||
      from.cfgId !== to.cfgId
    ) {
      add("cpg/edge-scope", `${edge.kind} 方向或作用域不合法`, {
        edgeId: edge.id,
      });
    }

    if (
      edge.kind === "REACHING_DEF" &&
      typeof edge.bindingKey === "string" &&
      from.bindingKey !== edge.bindingKey
    ) {
      add("cpg/reaching-def-binding", "REACHING_DEF 绑定不一致", {
        edgeId: edge.id,
      });
    }

    return;
  }

  if (edge.kind === "REF") {
    const validFrom = SITE_TYPES.has(from.type);

    if (!validFrom || to.type !== "Binding") {
      add("cpg/edge-scope", "REF 端点类型不合法", { edgeId: edge.id });
      return;
    }

    if (typeof from.bindingKey === "string" && from.bindingKey !== to.key) {
      add("cpg/ref-binding", "REF 绑定不一致", { edgeId: edge.id });
    }

    return;
  }

  if (
    edge.kind === "CALL" &&
    (from.type !== "Call" || to.type !== "Function")
  ) {
    add("cpg/call-target", "CALL 必须指向 Function", { edgeId: edge.id });
  }
}

/** 检查 CONTAINS 子图是否存在环。 */
function hasContainsCycle(
  nodes: readonly VerifierNode[],
  edges: readonly VerifierEdge[]
) {
  const adjacency = new Map<string, string[]>();

  for (const node of nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      continue;
    }

    const id: unknown = Reflect.get(node, "id");

    if (typeof id === "string" && !adjacency.has(id)) {
      adjacency.set(id, []);
    }
  }

  for (const edge of edges) {
    if (
      !edge ||
      typeof edge !== "object" ||
      Array.isArray(edge) ||
      edge.kind !== "CONTAINS"
    ) {
      continue;
    }

    const from: unknown = Reflect.get(edge, "from");
    const to: unknown = Reflect.get(edge, "to");

    if (typeof from === "string" && typeof to === "string") {
      adjacency.get(from)?.push(to);
    }
  }

  return !dependencyCycles(adjacency).next().done;
}

/** 待 JSON 安全检查的 CPG 节点、边或可递归包含的值。 */
type JsonSafeCandidate = VerifierNode | VerifierEdge | CpgValue;

/**
 * 纯 JSON 结构的最大嵌套深度。超过上限按失败关闭处理，避免病态深层
 * 手工载荷触发栈溢出或不可控的遍历开销。
 */
const MAX_JSON_DEPTH = 128;

function isJsonSafe(
  value: JsonSafeCandidate,
  seen: Set<object> = new Set<object>(),
  depth = 0
): boolean {
  if (value == null) {
    return true;
  }

  if (typeof value !== "object") {
    return typeof value !== "number" || Number.isFinite(value);
  }

  if (depth > MAX_JSON_DEPTH) {
    return false;
  }

  if (value instanceof Map || value instanceof Set) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  if (
    (Array.isArray(value) && prototype !== Array.prototype) ||
    (!Array.isArray(value) &&
      prototype !== Object.prototype &&
      prototype !== null)
  ) {
    return false;
  }

  if (seen.has(value)) {
    return false;
  }

  seen.add(value);

  if (
    typeof Reflect.get(value, "isProgram") === "function" ||
    typeof Reflect.get(value, "isFunction") === "function" ||
    Reflect.get(value, "isNodePath") === true
  ) {
    return false;
  }

  const node = Reflect.get(value, "node");

  if (node && typeof node === "object") {
    if (typeof Reflect.get(node, "type") === "string") {
      return false;
    }
  }

  for (const key of Object.keys(value)) {
    const child = Reflect.get(value, key);

    if (child == null) {
      continue;
    }

    const childType = typeof child;

    if (
      childType === "function" ||
      childType === "symbol" ||
      childType === "bigint"
    ) {
      return false;
    }

    if (childType === "number" && !Number.isFinite(child)) {
      return false;
    }

    if (
      childType === "object" &&
      (child instanceof Map || child instanceof Set)
    ) {
      return false;
    }

    if (childType === "object" && !isJsonSafe(child, seen, depth + 1)) {
      return false;
    }
  }

  seen.delete(value);

  return true;
}
