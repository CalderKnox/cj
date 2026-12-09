/**
 * CJIR v2 的确定性文本投影：把 `ModuleIR` 渲染成 MLIR-like 文本，
 * 供审计、diff 与测试使用。不是原生 MLIR。
 *
 * @module insights/ir-print
 */

import { LAYOUT_BY_NAME, UNLOWERED } from "./ir-ops.js";

/**
 * 渲染一个 `ModuleIR`。
 *
 * @param {object} module
 * @returns {string}
 */
export function renderModule(module) {
  if (!module?.root) {
    throw new TypeError("renderModule() expects a ModuleIR with a root op");
  }

  const lines = [
    `module @"cj.ir" (version ${module.version}) {`,
    ...renderOp(module.root, 1),
    "}",
    "",
  ];

  return lines.join("\n");
}

/**
 * 渲染一个 op 及其 Region。
 *
 * @param {object} op
 * @param {number} depth
 * @returns {string[]}
 */
function renderOp(op, depth) {
  const indent = "  ".repeat(depth);
  const layout = LAYOUT_BY_NAME.get(op.name);
  const operands = op.operands.map((value) => `%${value.id}`).join(", ");
  const result = op.results.length > 0 ? `%${op.results[0].id} = ` : "";
  const attributes = renderAttributes(op.attributes);
  const head = `${indent}${result}"${op.name}"(${operands}) ${attributes}`;
  const lines = [head];

  for (const field of layout?.fields ?? []) {
    const region = op.regions[field.field];

    if (!region) {
      continue;
    }

    lines.push(`${indent}  { // ${field.field}: ${region.kind}`);

    for (const child of region.block.ops) {
      lines.push(...renderOp(child, depth + 2));
    }

    lines.push(`${indent}  }`);
  }

  return lines;
}

/**
 * 渲染属性集合；键按字典序，值稳定序列化。
 *
 * @param {object} attributes
 * @returns {string}
 */
function renderAttributes(attributes) {
  const keys = Object.keys(attributes).sort();

  if (keys.length === 0) {
    return "";
  }

  const entries = keys.map((key) => `${key} = ${renderValue(attributes[key])}`);

  return `<{${entries.join(", ")}}>`;
}

/**
 * 稳定序列化属性值。
 *
 * @param {unknown} value
 * @returns {string}
 */
function renderValue(value) {
  if (value === null) {
    return "none";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(renderValue).join(", ")}]`;
  }

  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${key}: ${renderValue(value[key])}`)
      .join(", ")}}`;
  }

  return String(value);
}

/** 透传 op 的名称；供调用方过滤。 */
export { UNLOWERED };
