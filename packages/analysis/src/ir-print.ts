/**
 * CJIR v2 的确定性文本投影：把 `ModuleIR` 渲染成 MLIR-like 文本，
 * 供审计、diff 与测试使用。不是原生 MLIR。
 *
 * @module insights/ir-print
 */

/** 可稳定序列化为 JSON 的值。 */
type JsonSerializable =
  | string
  | number
  | boolean
  | null
  | readonly JsonSerializable[]
  | { readonly [key: string]: JsonSerializable | undefined };

import { LAYOUT_BY_NAME, UNLOWERED } from "./ir-ops.js";

interface RenderRegion {
  readonly kind: string;
  readonly block: { readonly ops: readonly RenderOp[] };
}

interface RenderOp {
  readonly name: string;
  readonly operands: readonly { readonly id: string | number }[];
  readonly results: readonly { readonly id: string | number }[];
  readonly attributes: Readonly<Record<string, JsonSerializable | undefined>>;
  readonly regions: Readonly<Record<string, RenderRegion | undefined>>;
}

interface RenderModule {
  readonly version: string | number;
  readonly root: RenderOp;
}

interface LayoutDefinition {
  readonly fields: readonly { readonly field: string }[];
}

/**
 * 渲染一个 `ModuleIR`。
 *
 */
export function renderModule(module: RenderModule) {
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
 */
function renderOp(op: RenderOp, depth: number): string[] {
  const indent = "  ".repeat(depth);
  // SAFETY: ir-ops registers every named layout with this field descriptor shape.
  const layout = LAYOUT_BY_NAME.get(op.name) as LayoutDefinition | undefined;
  const operands = op.operands.map((value) => `%${value.id}`).join(", ");
  const firstResult = op.results[0];
  const result = firstResult ? `%${firstResult.id} = ` : "";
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
 */
function renderAttributes(
  attributes: Readonly<Record<string, JsonSerializable | undefined>>
) {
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
 */
function renderValue(value: JsonSerializable | undefined): string {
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
      .map((key) => `${key}: ${renderValue(Reflect.get(value, key))}`)
      .join(", ")}}`;
  }

  return String(value);
}

/** 透传 op 的名称；供调用方过滤。 */
export { UNLOWERED };
