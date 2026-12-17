/**
 * CJIR v2 的确定性文本投影：把 `ModuleIR` 渲染成 MLIR-like 文本，
 * 供审计、diff 与测试使用。不是原生 MLIR。
 *
 * @module insights/ir-print
 */

import { LAYOUT_BY_NAME, UNLOWERED } from "./ir-ops.js";

type RenderPrimitive =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined;

type RenderValue =
  | RenderPrimitive
  | readonly RenderValue[]
  | { readonly [key: string]: RenderValue };

interface RenderValueRef {
  readonly id: string | number;
}

interface RenderRegion {
  readonly kind: string;
  readonly block: { readonly ops: readonly RenderOp[] };
}

interface RenderOp {
  readonly name: string;
  readonly operands: readonly RenderValueRef[];
  readonly results: readonly RenderValueRef[];
  readonly attributes: Readonly<Record<string, RenderValue>>;
  readonly regions: Readonly<Record<string, RenderRegion | undefined>>;
}

interface RenderModule {
  readonly version: string | number;
  readonly root: RenderOp;
}

interface LayoutDefinition {
  readonly fields: readonly { readonly field: string }[];
}

const MAX_RENDER_DEPTH = 256;

/**
 * 渲染一个 `ModuleIR`。
 *
 */
export function renderModule(module: RenderModule) {
  if (
    module === null ||
    typeof module !== "object" ||
    Array.isArray(module) ||
    module.root === null ||
    typeof module.root !== "object" ||
    Array.isArray(module.root)
  ) {
    throw new TypeError("renderModule() expects a ModuleIR with a root op");
  }

  const version = module.version;

  if (
    (typeof version !== "string" && typeof version !== "number") ||
    (typeof version === "number" && !Number.isFinite(version))
  ) {
    throw new TypeError("renderModule() expects a finite version");
  }

  const active = new Set<RenderOp>();
  const lines = [
    `module @"cj.ir" (version ${String(version)}) {`,
    ...renderOp(module.root, 1, active, 0),
    "}",
    "",
  ];

  return lines.join("\n");
}

type RenderOpFn = (
  op: RenderOp,
  depth: number,
  active: Set<RenderOp>,
  nesting: number
) => string[];

/**
 * 渲染一个 op 及其全部 Region。
 *
 */
const renderOp: RenderOpFn = (op, depth, active, nesting) => {
  if (op === null || typeof op !== "object" || Array.isArray(op)) {
    throw new TypeError("renderModule() encountered a malformed op");
  }

  if (nesting > MAX_RENDER_DEPTH) {
    throw new RangeError("renderModule() op nesting depth exceeded");
  }

  if (active.has(op)) {
    throw new Error("renderModule() detected a cyclic op graph");
  }

  if (typeof op.name !== "string" || op.name.length === 0) {
    throw new TypeError("renderModule() op name must be a string");
  }

  const layout = LAYOUT_BY_NAME.get(op.name);

  if (!layout) {
    throw new Error(`renderModule() unknown op ${op.name}`);
  }

  const operands = renderValueRefs(op.operands, "operands").join(", ");
  const results = renderValueRefs(op.results, "results");
  const result = results.length > 0 ? `${results.join(", ")} = ` : "";
  const attributes = renderAttributes(op.attributes);
  const indent = "  ".repeat(depth);
  const head = `${indent}${result}"${op.name}"(${operands}) ${attributes}`;
  const lines = [head];

  if (
    op.regions === null ||
    typeof op.regions !== "object" ||
    Array.isArray(op.regions)
  ) {
    throw new TypeError("renderModule() op regions must be an object");
  }

  active.add(op);

  try {
    for (const key of regionKeys(op, layout)) {
      const region = op.regions[key];

      if (
        region === null ||
        region === undefined ||
        typeof region !== "object" ||
        Array.isArray(region)
      ) {
        throw new TypeError(`renderModule() malformed region ${key}`);
      }

      if (typeof region.kind !== "string" || region.kind.length === 0) {
        throw new TypeError(`renderModule() region ${key} needs a kind`);
      }

      const block = region.block;

      if (
        block === null ||
        block === undefined ||
        typeof block !== "object" ||
        Array.isArray(block) ||
        !Array.isArray(block.ops)
      ) {
        throw new TypeError(`renderModule() region ${key} needs a block`);
      }

      lines.push(`${indent}  { // ${key}: ${region.kind}`);

      for (const child of block.ops) {
        if (
          child === null ||
          typeof child !== "object" ||
          Array.isArray(child)
        ) {
          throw new TypeError(
            `renderModule() region ${key} has a malformed child`
          );
        }

        lines.push(...renderOp(child, depth + 2, active, nesting + 1));
      }

      lines.push(`${indent}  }`);
    }
  } finally {
    active.delete(op);
  }

  return lines;
};

function regionKeys(op: RenderOp, layout: LayoutDefinition) {
  const keys: string[] = [];
  const seen = new Set<string>();

  for (const field of layout.fields) {
    if (Object.hasOwn(op.regions, field.field)) {
      keys.push(field.field);
      seen.add(field.field);
    }
  }

  for (const key of Object.keys(op.regions).sort()) {
    if (!seen.has(key)) {
      keys.push(key);
    }
  }

  return keys;
}

function renderValueRefs(values: readonly RenderValueRef[], label: string) {
  if (!Array.isArray(values)) {
    throw new TypeError(`renderModule() ${label} must be an array`);
  }

  return values.map((value) => {
    if (
      value === null ||
      value === undefined ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      throw new TypeError(`renderModule() malformed ${label} value`);
    }

    const id: unknown = Reflect.get(value, "id");

    if (typeof id === "number") {
      if (!Number.isFinite(id)) {
        throw new TypeError(`renderModule() malformed ${label} value id`);
      }

      return `%${id}`;
    }

    if (typeof id === "string" && id.length > 0) {
      return `%${id}`;
    }

    throw new TypeError(`renderModule() malformed ${label} value id`);
  });
}

/**
 * 渲染属性集合；键按字典序，值稳定且类型保真地序列化。
 *
 */
function renderAttributes(attributes: Readonly<Record<string, RenderValue>>) {
  if (
    attributes === null ||
    typeof attributes !== "object" ||
    Array.isArray(attributes)
  ) {
    throw new TypeError("renderModule() op attributes must be an object");
  }

  const keys = Object.keys(attributes).sort();

  if (keys.length === 0) {
    return "";
  }

  const entries = keys.map((key) => {
    const value: RenderValue = Reflect.get(attributes, key);

    return `${key} = ${renderValue(value, new Set(), 0)}`;
  });

  return `<{${entries.join(", ")}}>`;
}

type RenderValueFn = (
  value: RenderValue,
  active: Set<RenderObject>,
  depth: number
) => string;

type RenderObject =
  | readonly RenderValue[]
  | { readonly [key: string]: RenderValue };

/**
 * 稳定序列化属性值；区分 undefined / NaN / ±Infinity / -0 / BigInt / Symbol。
 *
 */
const renderValue: RenderValueFn = (value, active, depth) => {
  if (value === null) {
    return "none";
  }

  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "number") {
    return renderNumber(value);
  }

  if (typeof value === "boolean") {
    return String(value);
  }

  if (typeof value === "bigint") {
    return `${String(value)}n`;
  }

  if (typeof value === "symbol") {
    return `symbol(${JSON.stringify(String(value))})`;
  }

  if (typeof value !== "object") {
    throw new TypeError("renderModule() unsupported attribute value");
  }

  if (depth >= MAX_RENDER_DEPTH) {
    throw new RangeError("renderModule() attribute depth exceeded");
  }

  if (active.has(value)) {
    throw new Error("renderModule() cyclic attribute value");
  }

  active.add(value);

  try {
    if (Array.isArray(value)) {
      const entries: string[] = [];

      for (let index = 0; index < value.length; index++) {
        if (!(index in value)) {
          entries.push("hole");
          continue;
        }

        const child: RenderValue = Reflect.get(value, index);
        entries.push(renderValue(child, active, depth + 1));
      }

      return `[${entries.join(", ")}]`;
    }

    const prototype: unknown = Object.getPrototypeOf(value);

    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("renderModule() unsupported object attribute value");
    }

    return `{${Object.keys(value)
      .sort()
      .map((key) => {
        const child: RenderValue = Reflect.get(value, key);

        return `${key}: ${renderValue(child, active, depth + 1)}`;
      })
      .join(", ")}}`;
  } finally {
    active.delete(value);
  }
};

function renderNumber(value: number) {
  if (Number.isNaN(value)) {
    return "NaN";
  }

  if (Object.is(value, -0)) {
    return "-0";
  }

  if (value === Infinity) {
    return "Infinity";
  }

  if (value === -Infinity) {
    return "-Infinity";
  }

  return String(value);
}

/** 透传 op 的名称；供调用方过滤。 */
export { UNLOWERED };
