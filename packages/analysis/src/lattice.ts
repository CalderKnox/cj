import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

/**
 * 抽象值格与单调数据流求解器。
 *
 * MECE 定位：本模块只提供**格运算**与**不动点求解原语**，不包含任何
 * 具体分析。数据流、抽象解释与符号执行分别复用同一套 join / 收敛语义，
 * 避免每个分析各写一份互相漂移的“相等 / 合并”实现。
 *
 * 抽象值（`AbstractValue`）：
 *
 * | kind       | 含义                                     |
 * | ---------- | ---------------------------------------- |
 * | `bottom`   | 不可达（格的最小元）                     |
 * | `unknown`  | 未知（格的顶元）                         |
 * | `constant` | 一个确定的原始值                         |
 * | `interval` | 数值区间，端点可为 ±Infinity             |
 * | `string`   | 已知前缀的字符串（`""` 表示任意字符串） |
 * | `truthy`   | 确定 truthy、具体值未知                 |
 * | `falsy`    | 确定 falsy、具体值未知                  |
 * | `nullish`  | `null` 或 `undefined`                    |
 * | `object`   | 对象 / 数组 / 函数等引用值              |
 *
 * 合并规则：`bottom` 是单位元，`unknown` 是零元；同 kind 精确合并，
 * 不同数值表示退化为 `unknown`。所有函数都是纯函数且可序列化。
 */

/** 不可达值（格底）。 */
export interface BottomValue {
  readonly kind: "bottom";
}

/** 未知值（格顶）。 */
export interface UnknownValue {
  readonly kind: "unknown";
}

/** 确定常量。 */
export interface ConstantValue<Value = PrimitiveConstant> {
  readonly kind: "constant";
  readonly value: Value;
}

/** 数值区间。 */
export interface IntervalValue {
  readonly kind: "interval";
  readonly min: number;
  readonly max: number;
}

/** 已知前缀字符串。 */
export interface StringPrefixValue {
  readonly kind: "string";
  readonly prefix: string;
}

/** 确定 truthy。 */
export interface TruthyValue {
  readonly kind: "truthy";
}

/** 确定 falsy。 */
export interface FalsyValue {
  readonly kind: "falsy";
}

/** null / undefined。 */
export interface NullishValue {
  readonly kind: "nullish";
}

/** 引用值摘要。 */
export interface ObjectAbstractValue {
  readonly kind: "object";
  readonly objectKind: string;
}

/** 抽象值格元素。 */
export type AbstractValue =
  | BottomValue
  | UnknownValue
  | ConstantValue
  | IntervalValue
  | StringPrefixValue
  | TruthyValue
  | FalsyValue
  | NullishValue
  | ObjectAbstractValue;

/** 抽象 truthiness 三态。 */
export type AbstractTruthiness = "true" | "false" | "unknown";

/** 常量投影的成功 / 失败判别联合。 */
export type ConstantLookup =
  | { readonly ok: true; readonly value: ConstantValue["value"] }
  | { readonly ok: false };

interface EdgeFrom {
  readonly from: number;
}

interface EdgeTo {
  readonly to: number;
}

type EdgeLookup<Edge extends object> =
  | ReadonlyMap<number, readonly Edge[]>
  | ((id: number) => readonly Edge[]);

/** 前向 / 后向单调框架求解参数。 */
export interface MonotoneOptions<State> {
  readonly nodeIds: readonly number[];
  readonly successors: EdgeLookup<EdgeTo>;
  readonly predecessors: EdgeLookup<EdgeFrom>;
  readonly direction?: "forward" | "backward";
  readonly entryState: State;
  readonly entryIds?: readonly number[];
  readonly bottom?: State;
  readonly transfer: (nodeId: number, state: State) => State;
  readonly join: (left: State, right: State) => State;
  readonly equal?: (left: State, right: State) => boolean;
  readonly maxIterations?: number;
}

/** 单调框架求解结果。 */
export interface MonotoneResult<State> {
  readonly inStates: Map<number, State>;
  readonly outStates: Map<number, State>;
  readonly iterations: number;
  readonly converged: boolean;
}

export const BOTTOM: AbstractValue = Object.freeze({ kind: "bottom" });
export const UNKNOWN: AbstractValue = Object.freeze({ kind: "unknown" });
export const TRUTHY: TruthyValue = Object.freeze({ kind: "truthy" });
export const FALSY: FalsyValue = Object.freeze({ kind: "falsy" });
export const NULLISH: NullishValue = Object.freeze({ kind: "nullish" });

/** 构造确定常量。 */
export function constantValue(value: PrimitiveConstant) {
  const result: AbstractValue = { kind: "constant", value };

  return result;
}

/** 构造数值区间。 */
export function intervalValue(min: number, max: number) {
  const result: AbstractValue = { kind: "interval", min, max };

  return result;
}

/** 构造已知前缀字符串。 */
export function stringPrefixValue(prefix: string) {
  const result: AbstractValue = { kind: "string", prefix };

  return result;
}

/** 构造引用值摘要。 */
export function objectValue(objectKind = "object") {
  const result: AbstractValue = { kind: "object", objectKind };

  return result;
}

/** 判断格底。 */
export function isBottom(
  value: AbstractValue | null | undefined
): value is BottomValue {
  return value?.kind === "bottom";
}

/** 判断格顶。 */
export function isUnknown(
  value: AbstractValue | null | undefined
): value is UnknownValue {
  return value?.kind === "unknown";
}

/** 抽象值参与强制转换时是否可能调用用户代码（仅可证明原始值才安全）。 */
export function mayRunUserCodeOnCoercion(
  value: AbstractValue | null | undefined
) {
  const kind = value?.kind;

  return !(
    kind === "constant" ||
    kind === "interval" ||
    kind === "string" ||
    kind === "nullish" ||
    kind === "falsy"
  );
}

/**
 * 合并两个抽象值。满足交换律、结合律、幂等律，`bottom` 为单位元。
 */
export function joinValues(left: AbstractValue, right: AbstractValue) {
  if (isBottom(left)) {
    return right;
  }

  if (isBottom(right)) {
    return left;
  }

  if (isUnknown(left) || isUnknown(right)) {
    return UNKNOWN;
  }

  if (left.kind === "constant" && right.kind === "constant") {
    return Object.is(left.value, right.value)
      ? left
      : widenConstants(left.value, right.value);
  }

  if (left.kind === "interval" && right.kind === "interval") {
    return intervalRange(
      Math.min(left.min, right.min),
      Math.max(left.max, right.max)
    );
  }

  if (left.kind === "constant" && typeof left.value === "number") {
    if (right.kind === "interval") {
      return intervalRange(
        Math.min(left.value, right.min),
        Math.max(left.value, right.max)
      );
    }
  }

  if (right.kind === "constant" && typeof right.value === "number") {
    if (left.kind === "interval") {
      return intervalRange(
        Math.min(right.value, left.min),
        Math.max(right.value, left.max)
      );
    }
  }

  if (left.kind === "constant" && typeof left.value === "string") {
    if (right.kind === "string") {
      return stringPrefixValue(commonPrefix(left.value, right.prefix));
    }
  }

  if (right.kind === "constant" && typeof right.value === "string") {
    if (left.kind === "string") {
      return stringPrefixValue(commonPrefix(right.value, left.prefix));
    }
  }

  if (left.kind === "string" && right.kind === "string") {
    return stringPrefixValue(commonPrefix(left.prefix, right.prefix));
  }

  if (left.kind === "object" && right.kind === "object") {
    if (
      left.objectKind === right.objectKind &&
      !isSingletonObject(left.objectKind)
    ) {
      return left;
    }

    return UNKNOWN;
  }

  if (
    left.kind === right.kind &&
    (left.kind === "truthy" || left.kind === "falsy")
  ) {
    return left;
  }

  if (left.kind === right.kind && left.kind === "nullish") {
    return NULLISH;
  }

  return UNKNOWN;
}

/** 结构相等（用于不动点收敛判定）。 */
export function valuesEqual(left: AbstractValue, right: AbstractValue) {
  if (left === right) {
    return true;
  }

  if (left.kind !== right.kind) {
    return false;
  }

  switch (left.kind) {
    case "constant": {
      return right.kind === "constant" && Object.is(left.value, right.value);
    }

    case "interval": {
      return (
        right.kind === "interval" &&
        sameNumber(left.min, right.min) &&
        sameNumber(left.max, right.max)
      );
    }

    case "string": {
      return right.kind === "string" && left.prefix === right.prefix;
    }

    case "object": {
      return right.kind === "object" && left.objectKind === right.objectKind;
    }

    default: {
      return true;
    }
  }
}

/** 抽象 truthiness：返回 `"true"` / `"false"` / `"unknown"`。 */
export function abstractTruthiness(value: AbstractValue | null | undefined) {
  if (!value) {
    return "unknown";
  }

  switch (value.kind) {
    case "bottom":
    case "unknown": {
      return "unknown";
    }

    case "constant": {
      return value.value ? "true" : "false";
    }

    case "interval": {
      if (value.min > 0 || value.max < 0) {
        return "true";
      }
      if (value.min === 0 && value.max === 0) {
        return "false";
      }
      return "unknown";
    }

    case "string": {
      return value.prefix.length > 0 ? "true" : "unknown";
    }

    case "truthy": {
      return "true";
    }

    case "falsy":
    case "nullish": {
      return "false";
    }

    case "object": {
      return "true";
    }

    default: {
      return "unknown";
    }
  }
}

/** 取常量值的便捷形式。 */
export function constantOf(value: AbstractValue | null | undefined) {
  if (value?.kind === "constant") {
    const result: ConstantLookup = { ok: true, value: value.value };

    return result;
  }

  const result: ConstantLookup = { ok: false };

  return result;
}

/**
 * 数值区间与常量的交集；无交集时返回 `null`（约束不可满足）。
 */
export function intersectRange(value: AbstractValue, min: number, max: number) {
  if (Number.isNaN(min) || Number.isNaN(max)) {
    return UNKNOWN;
  }

  if (isBottom(value)) {
    return BOTTOM;
  }

  if (min > max) {
    return null;
  }

  if (isUnknown(value)) {
    return intervalValue(min, max);
  }

  if (value.kind === "constant" && typeof value.value === "number") {
    return value.value >= min && value.value <= max ? value : null;
  }

  if (value.kind === "interval") {
    if (Number.isNaN(value.min) || Number.isNaN(value.max)) {
      return UNKNOWN;
    }

    const nextMin = Math.max(value.min, min);
    const nextMax = Math.min(value.max, max);

    return nextMin <= nextMax ? intervalValue(nextMin, nextMax) : null;
  }

  return UNKNOWN;
}

/**
 * 单调框架求解器：前向 / 后向 worklist，带迭代上限与收敛标志。
 *
 * 语义：
 * - 前向：`in[n] = join(pred out)`，`out[n] = transfer(n, in[n])`；
 * - 后向：`out[n] = join(succ in)`，`in[n] = transfer(n, out[n])`；
 * - `entryState` 只用于没有前驱的入口节点（后向时只用于没有后继的出口）。
 */
export function solveMonotone<State>(options: MonotoneOptions<State>) {
  if (!options || typeof options !== "object") {
    throw new TypeError("solveMonotone() expects an options object");
  }

  const {
    nodeIds,
    successors,
    predecessors,
    direction = "forward",
    entryState,
    transfer,
    join,
    equal = Object.is,
  } = options;
  const maxIterations = options.maxIterations ?? nodeIds?.length * 20 + 100;
  const nodeIdSet = validateMonotoneInputs(
    nodeIds,
    direction,
    transfer,
    join,
    equal,
    maxIterations
  );

  const succOf = createLookup(successors, "to", "successors", nodeIdSet);
  const predOf = createLookup(predecessors, "from", "predecessors", nodeIdSet);
  const succNeighbors = new Map<number, number[]>();
  const predNeighbors = new Map<number, number[]>();

  for (const id of nodeIds) {
    succNeighbors.set(id, []);
    predNeighbors.set(id, []);
  }

  for (const id of nodeIds) {
    for (const edge of succOf(id)) {
      const to = edgeEndpoint(edge, "to", "successors", nodeIdSet);

      addNeighbor(succNeighbors, id, to);
      addNeighbor(predNeighbors, to, id);
    }

    for (const edge of predOf(id)) {
      const from = edgeEndpoint(edge, "from", "predecessors", nodeIdSet);

      addNeighbor(predNeighbors, id, from);
      addNeighbor(succNeighbors, from, id);
    }
  }

  const entries = resolveEntries(
    options.entryIds,
    nodeIds,
    nodeIdSet,
    direction,
    succNeighbors,
    predNeighbors
  );
  const bottom = options.bottom;
  const inStates = new Map<number, State>();
  const outStates = new Map<number, State>();

  if (bottom !== undefined) {
    for (const id of nodeIds) {
      inStates.set(id, bottom);
      outStates.set(id, bottom);
    }
  }

  const worklist: number[] = [];

  for (const id of nodeIds) {
    if (entries.has(id)) {
      worklist.push(id);
    }
  }

  const queued = new Set(worklist);
  // 前向分析用只增的读指针代替 `Array#shift()`，否则每处理一个节点都要
  // 搬移整个数组，大 CFG 上会退化成 O(n²)。后向仍用 `pop()`（O(1)）。
  let head = 0;
  let iterations = 0;
  let converged = false;

  while (hasPending() && iterations < maxIterations) {
    const id = direction === "forward" ? worklist[head++] : worklist.pop();

    if (id == null) {
      break;
    }

    queued.delete(id);
    const neighbors =
      direction === "forward"
        ? (predNeighbors.get(id) ?? [])
        : (succNeighbors.get(id) ?? []);
    const isEntry = entries.has(id);
    let incoming: State | undefined;

    if (isEntry) {
      incoming = entryState;
    } else if (bottom !== undefined) {
      incoming = bottom;
    }

    for (const neighbor of neighbors) {
      const neighborState =
        direction === "forward"
          ? outStates.get(neighbor)
          : inStates.get(neighbor);

      if (neighborState === undefined) {
        continue;
      }

      incoming =
        incoming === undefined ? neighborState : join(incoming, neighborState);
    }

    // 非入口且没有任何已知邻接状态：不可达节点，保持 bottom / 跳过。
    if (incoming === undefined) {
      continue;
    }

    iterations++;

    if (direction === "forward") {
      inStates.set(id, incoming);
      const next = transfer(id, incoming);
      const previous = outStates.get(id);

      if (previous === undefined || !equal(previous, next)) {
        outStates.set(id, next);
        enqueue(succNeighbors.get(id) ?? []);
      }
    } else {
      outStates.set(id, incoming);
      const next = transfer(id, incoming);
      const previous = inStates.get(id);

      if (previous === undefined || !equal(previous, next)) {
        inStates.set(id, next);
        enqueue(predNeighbors.get(id) ?? []);
      }
    }
  }

  if (!hasPending()) {
    converged = true;
  }

  const result: MonotoneResult<State> = {
    inStates,
    outStates,
    iterations,
    converged,
  };

  return result;

  function hasPending() {
    return direction === "forward"
      ? head < worklist.length
      : worklist.length > 0;
  }

  function enqueue(ids: readonly number[]) {
    for (const id of ids) {
      if (queued.has(id)) {
        continue;
      }

      queued.add(id);
      worklist.push(id);
    }
  }
}

function validateMonotoneInputs<State>(
  nodeIds: readonly number[],
  direction: "forward" | "backward",
  transfer: (nodeId: number, state: State) => State,
  join: (left: State, right: State) => State,
  equal: (left: State, right: State) => boolean,
  maxIterations: number
) {
  if (direction !== "forward" && direction !== "backward") {
    throw new TypeError(`unknown monotone direction: ${String(direction)}`);
  }

  if (!Array.isArray(nodeIds)) {
    throw new TypeError("solveMonotone() nodeIds must be an array");
  }

  if (typeof transfer !== "function" || typeof join !== "function") {
    throw new TypeError("solveMonotone() requires transfer and join functions");
  }

  if (typeof equal !== "function") {
    throw new TypeError("solveMonotone() equal must be a function");
  }

  if (
    typeof maxIterations !== "number" ||
    !Number.isSafeInteger(maxIterations) ||
    maxIterations <= 0
  ) {
    throw new RangeError("solveMonotone() maxIterations must be positive");
  }

  const nodeIdSet = new Set<number>();

  for (const id of nodeIds) {
    requireNodeId(id, "nodeIds");

    if (nodeIdSet.has(id)) {
      throw new RangeError(`duplicate node id: ${id}`);
    }

    nodeIdSet.add(id);
  }

  return nodeIdSet;
}

function resolveEntries(
  rawEntryIds: readonly number[] | undefined,
  nodeIds: readonly number[],
  nodeIdSet: ReadonlySet<number>,
  direction: "forward" | "backward",
  succNeighbors: ReadonlyMap<number, number[]>,
  predNeighbors: ReadonlyMap<number, number[]>
) {
  const entries = new Set<number>();

  if (rawEntryIds !== undefined) {
    if (!Array.isArray(rawEntryIds)) {
      throw new TypeError("solveMonotone() entryIds must be an array");
    }

    for (const id of rawEntryIds) {
      requireNodeId(id, "entryIds");

      if (!nodeIdSet.has(id)) {
        throw new RangeError(`entryIds references unknown node ${id}`);
      }

      entries.add(id);
    }

    return entries;
  }

  for (const id of nodeIds) {
    const neighbors =
      direction === "forward"
        ? (predNeighbors.get(id) ?? [])
        : (succNeighbors.get(id) ?? []);

    if (neighbors.length === 0) {
      entries.add(id);
    }
  }

  // 纯环图没有自然入口；保留对全部节点的迭代，以便预算耗尽仍能报告未收敛。
  if (entries.size === 0 && nodeIds.length > 0) {
    for (const id of nodeIds) {
      entries.add(id);
    }
  }

  return entries;
}

function createLookup<Edge extends object>(
  source: EdgeLookup<Edge>,
  endpoint: "from" | "to",
  label: string,
  nodeIds: ReadonlySet<number>
) {
  if (typeof source === "function") {
    return (id: number) => {
      const value = source(id);

      if (!Array.isArray(value)) {
        throw new TypeError(`${label}(${id}) must return an array`);
      }

      validateEdges(value, endpoint, label, nodeIds);

      return value;
    };
  }

  if (!(source instanceof Map)) {
    throw new TypeError(`${label} must be a Map or function`);
  }

  for (const [key, value] of source) {
    if (!Number.isSafeInteger(key)) {
      throw new TypeError(`${label} map key must be an integer node id`);
    }

    if (!nodeIds.has(key)) {
      throw new RangeError(`${label} map references unknown node ${key}`);
    }

    if (!Array.isArray(value)) {
      throw new TypeError(`${label}(${key}) must be an array of edges`);
    }

    validateEdges(value, endpoint, label, nodeIds);
  }

  return (id: number) => source.get(id) ?? [];
}

function validateEdges<Edge extends object>(
  edges: readonly Edge[],
  endpoint: "from" | "to",
  label: string,
  nodeIds: ReadonlySet<number>
) {
  for (const edge of edges) {
    edgeEndpoint(edge, endpoint, label, nodeIds);
  }
}

function edgeEndpoint<Edge extends object>(
  edge: Edge,
  endpoint: "from" | "to",
  label: string,
  nodeIds: ReadonlySet<number>
) {
  if (edge === null || typeof edge !== "object") {
    throw new TypeError(`${label} edge must be an object`);
  }

  const value: unknown = Reflect.get(edge, endpoint);

  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError(`${label} edge ${endpoint} must be an integer node id`);
  }

  if (!nodeIds.has(value)) {
    throw new RangeError(`${label} references unknown node ${value}`);
  }

  return value;
}

function requireNodeId(value: number, label: string) {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`solveMonotone() ${label} must contain integer ids`);
  }
}

function addNeighbor(map: Map<number, number[]>, id: number, neighbor: number) {
  const list = map.get(id);

  if (list && !list.includes(neighbor)) {
    list.push(neighbor);
  }
}

function widenConstants(
  left: ConstantValue["value"],
  right: ConstantValue["value"]
) {
  if (typeof left === "number" && typeof right === "number") {
    return intervalRange(Math.min(left, right), Math.max(left, right));
  }

  if (typeof left === "string" && typeof right === "string") {
    return stringPrefixValue(commonPrefix(left, right));
  }

  return UNKNOWN;
}

function intervalRange(min: number, max: number) {
  if (Number.isNaN(min) || Number.isNaN(max)) {
    return UNKNOWN;
  }

  return intervalValue(min, max);
}

function sameNumber(left: number, right: number) {
  return left === right || (Number.isNaN(left) && Number.isNaN(right));
}

function commonPrefix(left: string, right: string) {
  let index = 0;

  while (
    index < left.length &&
    index < right.length &&
    left[index] === right[index]
  ) {
    index++;
  }

  return left.slice(0, index);
}

function isSingletonObject(objectKind: string) {
  return objectKind === "this" || objectKind === "arguments";
}

/** 把抽象值格式化成稳定、可写入审计的字符串。 */
export function describeValue(value: AbstractValue | undefined) {
  switch (value?.kind) {
    case "bottom": {
      return "⊥";
    }

    case "unknown":
    case undefined: {
      return "⊤";
    }

    case "constant": {
      return describeConstant(value.value);
    }

    case "interval": {
      return `[${value.min}, ${value.max}]`;
    }

    case "string": {
      return `"${value.prefix}…"`;
    }

    case "truthy": {
      return "truthy";
    }

    case "falsy": {
      return "falsy";
    }

    case "nullish": {
      return "nullish";
    }

    case "object": {
      return `object:${value.objectKind}`;
    }

    default: {
      return "⊤";
    }
  }
}

/** 常量格式化：覆盖 BigInt / NaN / ±Infinity / -0 / undefined，绝不因 JSON 抛错。 */
function describeConstant<Value>(value: Value) {
  if (typeof value === "bigint") {
    return `${value}n`;
  }

  if (typeof value === "number") {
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
  }

  if (value === undefined) {
    return "undefined";
  }

  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
