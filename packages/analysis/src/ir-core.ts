/**
 * CJIR v2 的模块级数据结构：Op / Block / Region / Value。
 *
 * 纯 JS 对象，不引入 MLIR 运行时。id 在构造顺序上确定性分配；
 * `structuralDigest()` 提供只读检查用的结构摘要。
 *
 * @module insights/ir-core
 */

import type { CoverageRecord } from "./ir-ops.js";

/** v2 模块 IR 的版本；缓存与诊断键的一部分。 */
export const MODULE_IR_VERSION = 2;

/** Region 种类。 */
export type RegionKind = "stmt" | "stmts" | "expr" | "exprs";

/** CJIR 属性 / trivia 可携带的持久化值。 */
export type IRAttributeValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | object;

/** CJIR 属性字典。 */
export interface IRAttributes {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- key 由 OpLayout 约束，value 是统一 IR 值域
  [key: string]: IRAttributeValue;
}

/** 只读属性字典。 */
export interface IRReadonlyAttributes {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- 只读视图与 attributes 共享同一动态 slot schema
  readonly [key: string]: IRAttributeValue;
}

/** CJIR 注解字典。 */
export interface IRAnnotations {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- annotations 与 attributes 共享统一 IR 值域
  [key: string]: IRAttributeValue;
}

/** CJIR verifier 诊断。 */
export interface IRDiagnostic {
  readonly opId: number;
  readonly code: string;
  readonly message: string;
}

/** op 的结果值。 */
export interface IRValue {
  readonly id: number;
  readonly def: IROp;
}

/** op 的结构字段段。 */
export type IRSegment = IRValue | readonly (IRValue | null)[] | null;

/** 一个 Region 内的线性 op 块。 */
export interface IRBlock {
  readonly region: IRRegion | null;
  readonly ops: IROp[];
}

/** Region 的结构描述。 */
export interface IRRegion {
  readonly parent: IROp;
  readonly field: string;
  readonly kind: RegionKind;
  block: IRBlock | null;
}

/** CJIR v2 op。 */
export interface IROp {
  readonly name: string;
  id: number;
  block: IRBlock | null;
  index: number;
  operands: IRValue[];
  segments: { [key: string]: IRSegment };
  readonly results: IRValue[];
  readonly regions: { [key: string]: IRRegion | undefined };
  attributes: IRAttributes;
  readonly span: unknown;
  readonly trivia: IRReadonlyAttributes;
  readonly annotations: IRAnnotations;
  readonly origin: unknown;
  readonly result: boolean;
  readonly module: ModuleIR;
}

/** 模块级 CJIR。 */
export interface ModuleIR {
  readonly version: number;
  readonly sourceHash: string;
  readonly astVersion: number;
  readonly table: unknown;
  root: IROp | null;
  readonly ops: IROp[];
  readonly values: IRValue[];
  readonly blocks: IRBlock[];
  readonly coverage: readonly CoverageRecord[];
  readonly diagnostics: IRDiagnostic[];
  dynamicScope: boolean;
  readonly origin: unknown;
  nextOpId: number;
  nextValueId: number;
}

interface CreateModuleOptions {
  readonly sourceHash?: string;
  readonly astVersion?: number;
  readonly table?: unknown;
  readonly coverage?: readonly CoverageRecord[];
  readonly origin?: unknown;
}

interface OpFields {
  readonly name: string;
  readonly block?: IRBlock | null;
  readonly operands?: readonly IRValue[];
  readonly segments?: { [key: string]: IRSegment };
  readonly regions?: { [key: string]: IRRegion | undefined };
  readonly attributes?: IRReadonlyAttributes;
  readonly span?: unknown;
  readonly trivia?: IRReadonlyAttributes;
  readonly origin?: unknown;
  readonly result?: boolean;
}

/**
 * 创建一个空的 `ModuleIR`。
 *
 */
export function createModule(options: CreateModuleOptions = {}) {
  const module: ModuleIR = {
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

  return module;
}

/**
 * 创建一个 Block；Region 是块的唯一父。
 *
 */
export function createBlock(module: ModuleIR, region: IRRegion | null) {
  const block: IRBlock = { region, ops: [] };

  module.blocks.push(block);

  return block;
}

/**
 * 创建一个 Region；调用方负责把终结符写入它的块。
 *
 */
export function createRegion(
  module: ModuleIR,
  parent: IROp,
  field: string,
  kind: RegionKind
) {
  const region: IRRegion = { parent, field, kind, block: null };

  region.block = createBlock(module, region);
  parent.regions[field] = region;

  return region;
}

/**
 * 创建一个尚未登记的 op。子节点先登记、父 op 后登记，因此 id 与块内
 * 顺序都是后序。
 *
 */
export function createOp(module: ModuleIR, fields: OpFields) {
  const op: IROp = {
    name: fields.name,
    id: -1,
    block: fields.block ?? null,
    index: 0,
    operands: [...(fields.operands ?? [])],
    segments: fields.segments ?? {},
    results: [],
    regions: fields.regions ?? {},
    attributes: { ...fields.attributes },
    span: fields.span ?? null,
    trivia: { ...fields.trivia },
    annotations: {},
    origin: fields.origin ?? null,
    result: fields.result ?? false,
    module,
  };

  return op;
}

/**
 * 登记一个 op：分配 id、写入块、必要时创建 Value。
 *
 */
export function registerOp(module: ModuleIR, op: IROp) {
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
 */
export function addOp(module: ModuleIR, fields: OpFields) {
  return registerOp(module, createOp(module, fields));
}

/**
 * 按 id 顺序遍历全部 op。
 *
 */
export function walkOps(module: ModuleIR, visit: (op: IROp) => void) {
  for (const op of module.ops) {
    visit(op);
  }
}

/**
 * 计算结构摘要：op 名、操作数、结果、Region 种类与结构属性。
 * 不包含 trivia、注解与 origin，因此可用于只读检查。
 *
 */
export function structuralDigest(module: ModuleIR) {
  const parts: string[] = [];

  for (const op of module.ops) {
    const regions = Object.keys(op.regions)
      .sort()
      .map((field) => `${field}:${op.regions[field]?.kind ?? "missing"}`);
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
 */
// oxlint-disable-next-line anti-slop/no-object-parameters -- IRAttributeValue 是封闭联合，不是开放的外部 object
type StableValue = (value: IRAttributeValue) => string;

const stableValue: StableValue = (value) => {
  if (Array.isArray(value)) {
    return `[${value.map(stableValue).join(",")}]`;
  }

  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${key}:${stableValue(Reflect.get(value, key))}`)
      .join(",")}}`;
  }

  return String(value);
};
