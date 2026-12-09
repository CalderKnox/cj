/**
 * CJIR v2 的模块级数据结构：Op / Block / Region / Value。
 *
 * 纯 JS 对象，不引入 MLIR 运行时。id 在构造顺序上确定性分配；
 * `structuralDigest()` 提供只读检查用的结构摘要。
 *
 * @module insights/ir-core
 */

/** v2 模块 IR 的版本；缓存与诊断键的一部分。 */
export const MODULE_IR_VERSION = 2;

/**
 * 创建一个空的 `ModuleIR`。
 *
 * @param {{ sourceHash?: string, astVersion?: number, table?: object,
 *   coverage?: object[], origin?: object }} [options]
 * @returns {object}
 */
export function createModule(options = {}) {
  return {
    version: MODULE_IR_VERSION,
    sourceHash: options.sourceHash ?? "",
    astVersion: options.astVersion ?? 0,
    table: options.table ?? null,
    root: null,
    ops: [],
    values: [],
    blocks: [],
    coverage: options.coverage ?? [],
    diagnostics: [],
    dynamicScope: false,
    origin: options.origin ?? null,
    nextOpId: 0,
    nextValueId: 0,
  };
}

/**
 * 创建一个 Block；Region 是块的唯一父。
 *
 * @param {object} module
 * @param {object | null} region
 * @returns {{ region: object | null, ops: object[] }}
 */
export function createBlock(module, region) {
  const block = { region, ops: [] };

  module.blocks.push(block);

  return block;
}

/**
 * 创建一个 Region；调用方负责把终结符写入它的块。
 *
 * @param {object} module
 * @param {object} parent 拥有该 Region 的 op
 * @param {string} field 字段名
 * @param {"stmt" | "stmts" | "expr" | "exprs"} kind
 * @returns {{ parent: object, field: string, kind: string, block: object }}
 */
export function createRegion(module, parent, field, kind) {
  const region = { parent, field, kind, block: null };

  region.block = createBlock(module, region);
  parent.regions[field] = region;

  return region;
}

/**
 * 创建一个尚未登记的 op。子节点先登记、父 op 后登记，因此 id 与块内
 * 顺序都是后序。
 *
 * @param {object} module
 * @param {{ name: string, block?: object | null, operands?: object[],
 *   segments?: object, regions?: object, attributes?: object,
 *   span?: object | null, trivia?: object, origin?: object | null,
 *   result?: boolean }} fields
 * @returns {object}
 */
export function createOp(module, fields) {
  return {
    name: fields.name,
    id: -1,
    block: fields.block ?? null,
    index: 0,
    operands: fields.operands ?? [],
    segments: fields.segments ?? {},
    results: [],
    regions: fields.regions ?? {},
    attributes: fields.attributes ?? {},
    span: fields.span ?? null,
    trivia: fields.trivia ?? {},
    annotations: {},
    origin: fields.origin ?? null,
    result: fields.result ?? false,
    module,
  };
}

/**
 * 登记一个 op：分配 id、写入块、必要时创建 Value。
 *
 * @param {object} module
 * @param {object} op
 * @returns {object} 同一个 op
 */
export function registerOp(module, op) {
  op.id = module.nextOpId++;

  if (op.block) {
    op.index = op.block.ops.length;
    op.block.ops.push(op);
  }

  if (op.result) {
    const value = { id: module.nextValueId++, def: op };

    op.results.push(value);
    module.values.push(value);
  }

  module.ops.push(op);

  return op;
}

/**
 * 在模块中新增一个 op（创建 + 立即登记）。
 *
 * @param {object} module
 * @param {object} fields 见 {@link createOp}
 * @returns {object} 新增的 op
 */
export function addOp(module, fields) {
  return registerOp(module, createOp(module, fields));
}

/**
 * 按 id 顺序遍历全部 op。
 *
 * @param {object} module
 * @param {(op: object) => void} visit
 */
export function walkOps(module, visit) {
  for (const op of module.ops) {
    visit(op);
  }
}

/**
 * 计算结构摘要：op 名、操作数、结果、Region 种类与结构属性。
 * 不包含 trivia、注解与 origin，因此可用于只读检查。
 *
 * @param {object} module
 * @returns {string}
 */
export function structuralDigest(module) {
  const parts = [];

  for (const op of module.ops) {
    const regions = Object.keys(op.regions)
      .sort()
      .map((field) => `${field}:${op.regions[field].kind}`);
    const attributes = Object.keys(op.attributes)
      .sort()
      .map((key) => `${key}=${stableValue(op.attributes[key])}`);

    parts.push(
      [
        op.id,
        op.name,
        op.operands.map((value) => value.id).join(","),
        op.results.map((value) => value.id).join(","),
        regions.join(","),
        attributes.join(","),
      ].join("|")
    );
  }

  return parts.join("\n");
}

/**
 * 稳定序列化标量或数组，用于摘要。
 *
 * @param {unknown} value
 * @returns {string}
 */
function stableValue(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableValue).join(",")}]`;
  }

  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${key}:${stableValue(value[key])}`)
      .join(",")}}`;
  }

  return String(value);
}
