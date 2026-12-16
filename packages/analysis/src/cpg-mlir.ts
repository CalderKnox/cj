/**
 * CPG 的 MLIR 形状文本投影：把 `buildCPG()` 的节点 / 边渲染成确定性的
 * MLIR-like 文本，便于审计、diff 与下游工具消费。
 *
 * 这不是原生 MLIR：不依赖 LLVM/MLIR 运行时，不实现 SSA / Region /
 * lowering；它只采用 MLIR 的 surface 契约（module、op、ssa value、type、
 * attribute），与 CJIR 的 `Op` / `Dialect` / `Verifier` 形状保持一致。
 *
 * 边界：只读、确定、有界；节点 / 边按输入顺序输出，属性按固定键顺序输出。
 * 端点被预算截断时仍保留边引用，并以 `!cpg.unknown` 标注，不静默丢边。
 */

import { positiveInteger } from "@cj/core/shared/budgets.js";

const DEFAULT_MAX_NODES = 10_000;
const DEFAULT_MAX_EDGES = 20_000;

const OP_NAMES: Readonly<Record<string, string>> = Object.freeze({
  Function: "cpg.function",
  CfgNode: "cpg.cfg_node",
  Binding: "cpg.binding",
  Definition: "cpg.definition",
  Use: "cpg.use",
  Call: "cpg.call",
});

const ATTR_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  Function: ["cfgId", "name", "kind", "entry", "exit", "bindingKey"],
  CfgNode: ["cfgId", "nodeId", "cfgKind", "astType"],
  Binding: ["key", "name", "global", "kind"],
  Definition: [
    "cfgId",
    "nodeId",
    "defId",
    "name",
    "bindingKey",
    "accessPath",
    "defKind",
    "field",
  ],
  Use: ["cfgId", "nodeId", "name", "bindingKey", "accessPath", "field"],
  Call: [
    "cfgId",
    "nodeId",
    "opId",
    "opName",
    "name",
    "accessPath",
    "bindingKey",
    "resolution",
    "reason",
    "computed",
    "optional",
    "effects",
  ],
});

/** MLIR 文本投影的版本。 */
export const CPG_MLIR_VERSION = 1;

interface CpgNode {
  readonly id: string;
  readonly type: string;
  readonly loc?: {
    readonly start?: { readonly line: number; readonly column: number };
  } | null;
}

interface CpgEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly labels?: readonly AttributeValue[];
}

/** 可渲染为 MLIR-like 属性的值。 */
type AttributeValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly AttributeValue[]
  | { readonly [key: string]: AttributeValue };

interface CpgGraph {
  readonly nodes: readonly CpgNode[];
  readonly edges: readonly CpgEdge[];
  readonly schemaVersion?: number;
  readonly complete?: boolean;
}

interface RenderOptions {
  readonly maxNodes?: number;
  readonly maxEdges?: number;
}

/**
 * 渲染 CPG 的 MLIR-like 文本。
 *
 */
export function renderCPG(
  cpg: CpgGraph | null | undefined,
  options: RenderOptions = {}
) {
  if (!cpg || !Array.isArray(cpg.nodes) || !Array.isArray(cpg.edges)) {
    throw new TypeError("renderCPG() expects a buildCPG() result");
  }

  const maxNodes = positiveInteger(options.maxNodes, DEFAULT_MAX_NODES);
  const maxEdges = positiveInteger(options.maxEdges, DEFAULT_MAX_EDGES);
  const nodes = cpg.nodes.slice(0, maxNodes);
  const edges = cpg.edges.slice(0, maxEdges);
  const rendererTruncated =
    nodes.length < cpg.nodes.length || edges.length < cpg.edges.length;
  const typeById = new Map(nodes.map((node) => [node.id, node.type]));
  const lines = [
    `// CJ CPG MLIR-shaped projection (schema ${cpg.schemaVersion ?? 1}, version ${CPG_MLIR_VERSION})`,
    `// nodes: ${cpg.nodes.length}, edges: ${cpg.edges.length}, complete: ${cpg.complete === true && !rendererTruncated}`,
  ];

  if (rendererTruncated) {
    lines.push(
      `// renderer budget: ${nodes.length}/${cpg.nodes.length} nodes, ${edges.length}/${cpg.edges.length} edges`
    );
  }

  lines.push(`module @"cj.cpg" {`);

  for (const node of nodes) {
    lines.push(
      `  ${ssa(node.id)} = ${opName(node.type)} ${nodeAttributes(node)} : ${typeName(node.type)}`
    );
  }

  for (const edge of edges) {
    lines.push(
      `  cpg.edge ${edgeAttributes(edge)} ${ssa(edge.from)}, ${ssa(edge.to)} : ${typeName(typeById.get(edge.from))}, ${typeName(typeById.get(edge.to))}`
    );
  }

  lines.push("}");
  lines.push("");

  return lines.join("\n");
}

/** 渲染节点属性块；属性按 `ATTR_KEYS` 顺序输出。 */
function nodeAttributes(node: CpgNode) {
  const keys =
    typeof node.type === "string" ? (ownEntry(ATTR_KEYS, node.type) ?? []) : [];
  const entries: string[] = [];

  for (const key of keys) {
    const value: AttributeValue = Reflect.get(node, key);

    if (value === undefined) {
      continue;
    }

    entries.push(`${key} = ${formatAttribute(value)}`);
  }

  const start = node.loc?.start;

  if (start) {
    entries.push(`line = ${String(start.line)}`);
    entries.push(`column = ${String(start.column)}`);
  }

  return `{${entries.join(", ")}}`;
}

/** 渲染边属性块；键按固定顺序输出。 */
function edgeAttributes(edge: CpgEdge) {
  const entries = [`kind = ${formatAttribute(edge.kind)}`];

  for (const key of ["label", "role", "bindingKey", "resolution", "may"]) {
    const value: AttributeValue = Reflect.get(edge, key);

    if (value !== undefined) {
      entries.push(`${key} = ${formatAttribute(value)}`);
    }
  }

  if (Array.isArray(edge.labels) && edge.labels.length > 0) {
    entries.push(`labels = ${formatAttribute(edge.labels)}`);
  }

  return `{${entries.join(", ")}}`;
}

/** 把属性值格式化为稳定的 MLIR-like 字面量。 */
const formatAttribute: (value: AttributeValue) => string = (value) => {
  if (value === null) {
    return "none";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "boolean") {
    return String(value);
  }

  if (typeof value === "number") {
    return Number.isFinite(value)
      ? String(value)
      : JSON.stringify(String(value));
  }

  if (Array.isArray(value)) {
    return `[${value.map(formatAttribute).join(", ")}]`;
  }

  return JSON.stringify(value) ?? String(value);
};

/** 原型安全的自有属性读取。 */
function ownEntry<Value>(record: Readonly<Record<string, Value>>, key: string) {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** 把 CPG 节点类型映射为 op 名。 */
function opName(type: string) {
  const name = ownEntry(OP_NAMES, type);

  return typeof name === "string" ? name : "cpg.unknown";
}

/** 把 CPG 节点类型映射为 MLIR-like 类型名。 */
function typeName(type: string | undefined) {
  if (typeof type !== "string" || type.length === 0) {
    return "!cpg.unknown";
  }

  return `!cpg.${type.replaceAll(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()}`;
}

/** 把节点 id 规范化为 SSA 值名。 */
function ssa(id: string) {
  return `%${String(id).replaceAll(/[^A-Za-z0-9_]/g, "_")}`;
}
