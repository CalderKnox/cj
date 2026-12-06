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

const DEFAULT_MAX_NODES = 10_000;
const DEFAULT_MAX_EDGES = 20_000;

const OP_NAMES = Object.freeze({
  Function: "cpg.function",
  CfgNode: "cpg.cfg_node",
  Binding: "cpg.binding",
  Definition: "cpg.definition",
  Use: "cpg.use",
  Call: "cpg.call",
});

const ATTR_KEYS = Object.freeze({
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

/**
 * 渲染 CPG 的 MLIR-like 文本。
 *
 * @param {object} cpg `buildCPG()` 的结果
 * @param {{ maxNodes?: number, maxEdges?: number }} [options]
 * @returns {string}
 */
export function renderCPG(cpg, options = {}) {
  if (!cpg || !Array.isArray(cpg.nodes) || !Array.isArray(cpg.edges)) {
    throw new TypeError("renderCPG() expects a buildCPG() result");
  }

  const maxNodes = positiveInteger(options.maxNodes, DEFAULT_MAX_NODES);
  const maxEdges = positiveInteger(options.maxEdges, DEFAULT_MAX_EDGES);
  const nodes = cpg.nodes.slice(0, maxNodes);
  const edges = cpg.edges.slice(0, maxEdges);
  const typeById = new Map(nodes.map((node) => [node.id, node.type]));
  const lines = [
    `// CJ CPG MLIR-shaped projection (schema ${cpg.schemaVersion ?? 1}, version ${CPG_MLIR_VERSION})`,
    `// nodes: ${cpg.nodes.length}, edges: ${cpg.edges.length}, complete: ${cpg.complete === true}`,
  ];

  if (nodes.length < cpg.nodes.length || edges.length < cpg.edges.length) {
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

/**
 * @param {object} node
 * @returns {string}
 */
function nodeAttributes(node) {
  const keys = ATTR_KEYS[node.type] ?? [];
  const entries = [];

  for (const key of keys) {
    if (node[key] === undefined) {
      continue;
    }

    entries.push(`${key} = ${formatAttribute(node[key])}`);
  }

  const start = node.loc?.start;

  if (start) {
    entries.push(`line = ${String(start.line)}`);
    entries.push(`column = ${String(start.column)}`);
  }

  return `{${entries.join(", ")}}`;
}

/**
 * @param {object} edge
 * @returns {string}
 */
function edgeAttributes(edge) {
  const entries = [`kind = ${formatAttribute(edge.kind)}`];

  for (const key of ["label", "role", "bindingKey", "resolution", "may"]) {
    if (edge[key] !== undefined) {
      entries.push(`${key} = ${formatAttribute(edge[key])}`);
    }
  }

  if (Array.isArray(edge.labels) && edge.labels.length > 0) {
    entries.push(`labels = ${formatAttribute(edge.labels)}`);
  }

  return `{${entries.join(", ")}}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function formatAttribute(value) {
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

  return JSON.stringify(value);
}

/**
 * @param {string} type
 * @returns {string}
 */
function opName(type) {
  return OP_NAMES[type] ?? "cpg.unknown";
}

/**
 * @param {string | undefined} type
 * @returns {string}
 */
function typeName(type) {
  if (!type) {
    return "!cpg.unknown";
  }

  return `!cpg.${type.replaceAll(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()}`;
}

/**
 * @param {string} id
 * @returns {string}
 */
function ssa(id) {
  return `%${String(id).replaceAll(/[^A-Za-z0-9_]/g, "_")}`;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
