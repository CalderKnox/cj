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
 *
 * @typedef {(
 *   | { kind: "bottom" }
 *   | { kind: "unknown" }
 *   | { kind: "constant", value: unknown }
 *   | { kind: "interval", min: number, max: number }
 *   | { kind: "string", prefix: string }
 *   | { kind: "truthy" }
 *   | { kind: "falsy" }
 *   | { kind: "nullish" }
 *   | { kind: "object", objectKind: string }
 * )} AbstractValue
 */

/** @type {AbstractValue} */
export const BOTTOM = Object.freeze({ kind: "bottom" });

/** @type {AbstractValue} */
export const UNKNOWN = Object.freeze({ kind: "unknown" });

/** @type {AbstractValue} */
export const TRUTHY = Object.freeze({ kind: "truthy" });

/** @type {AbstractValue} */
export const FALSY = Object.freeze({ kind: "falsy" });

/** @type {AbstractValue} */
export const NULLISH = Object.freeze({ kind: "nullish" });

/**
 * @param {unknown} value
 * @returns {AbstractValue}
 */
export function constantValue(value) {
  return { kind: "constant", value };
}

/**
 * @param {number} min
 * @param {number} max
 * @returns {AbstractValue}
 */
export function intervalValue(min, max) {
  return { kind: "interval", min, max };
}

/**
 * @param {string} prefix
 * @returns {AbstractValue}
 */
export function stringPrefixValue(prefix) {
  return { kind: "string", prefix };
}

/**
 * @param {string} objectKind
 * @returns {AbstractValue}
 */
export function objectValue(objectKind = "object") {
  return { kind: "object", objectKind };
}

/** @param {AbstractValue} value */
export function isBottom(value) {
  return value?.kind === "bottom";
}

/** @param {AbstractValue} value */
export function isUnknown(value) {
  return value?.kind === "unknown";
}

/** @param {AbstractValue} value */
export function isFalseyKnown(value) {
  return abstractTruthiness(value) === "false";
}

/**
 * 合并两个抽象值。满足交换律、结合律、幂等律，`bottom` 为单位元。
 *
 * @param {AbstractValue} left
 * @param {AbstractValue} right
 * @returns {AbstractValue}
 */
export function joinValues(left, right) {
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
    return intervalValue(
      Math.min(left.min, right.min),
      Math.max(left.max, right.max)
    );
  }

  if (left.kind === "constant" && typeof left.value === "number") {
    if (right.kind === "interval") {
      return intervalValue(
        Math.min(left.value, right.min),
        Math.max(left.value, right.max)
      );
    }
  }

  if (right.kind === "constant" && typeof right.value === "number") {
    if (left.kind === "interval") {
      return intervalValue(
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

/**
 * 结构相等（用于不动点收敛判定）。
 *
 * @param {AbstractValue} left
 * @param {AbstractValue} right
 */
export function valuesEqual(left, right) {
  if (left === right) {
    return true;
  }

  if (!left || !right || left.kind !== right.kind) {
    return false;
  }

  switch (left.kind) {
    case "constant": {
      return Object.is(left.value, right.value);
    }

    case "interval": {
      return left.min === right.min && left.max === right.max;
    }

    case "string": {
      return left.prefix === right.prefix;
    }

    case "object": {
      return left.objectKind === right.objectKind;
    }

    default: {
      return true;
    }
  }
}

/**
 * 抽象 truthiness：返回 `"true"` / `"false"` / `"unknown"`。
 *
 * @param {AbstractValue} value
 * @returns {"true" | "false" | "unknown"}
 */
export function abstractTruthiness(value) {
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

/**
 * 取常量值的便捷形式。
 *
 * @param {AbstractValue} value
 * @returns {{ ok: true, value: unknown } | { ok: false }}
 */
export function constantOf(value) {
  if (value?.kind === "constant") {
    return { ok: true, value: value.value };
  }

  return { ok: false };
}

/**
 * 数值区间与常量的交集；无交集时返回 `null`（约束不可满足）。
 *
 * @param {AbstractValue} value
 * @param {number} min
 * @param {number} max
 * @returns {AbstractValue | null}
 */
export function intersectRange(value, min, max) {
  if (Number.isNaN(min) || Number.isNaN(max)) {
    return UNKNOWN;
  }

  if (isBottom(value)) {
    return BOTTOM;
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
 *
 * @template State
 * @param {{
 *   nodeIds: number[],
 *   successors: Map<number, Array<{ to: number }>> | ((id: number) => Array<{ to: number }>),
 *   predecessors: Map<number, Array<{ from: number }>> | ((id: number) => Array<{ from: number }>),
 *   direction?: "forward" | "backward",
 *   entryState: State,
 *   transfer: (nodeId: number, state: State) => State,
 *   join: (left: State, right: State) => State,
 *   equal?: (left: State, right: State) => boolean,
 *   maxIterations?: number,
 * }} options
 * @returns {{
 *   inStates: Map<number, State>,
 *   outStates: Map<number, State>,
 *   iterations: number,
 *   converged: boolean,
 * }}
 */
export function solveMonotone(options) {
  const {
    nodeIds,
    successors,
    predecessors,
    direction = "forward",
    entryState,
    transfer,
    join,
    equal = Object.is,
    maxIterations = nodeIds.length * 20 + 100,
  } = options;

  const succ = asLookup(successors);
  const pred = asLookup(predecessors);
  const inStates = new Map();
  const outStates = new Map();

  for (const id of nodeIds) {
    inStates.set(id, entryState);
    outStates.set(id, entryState);
  }

  const worklist = [...nodeIds];
  const queued = new Set(worklist);
  // 前向分析用只增的读指针代替 `Array#shift()`，否则每处理一个节点都要
  // 搬移整个数组，大 CFG 上会退化成 O(n²)。后向仍用 `pop()`（O(1)）。
  let head = 0;
  let iterations = 0;
  let converged = false;

  while (hasPending() && iterations < maxIterations) {
    const id = direction === "forward" ? worklist[head++] : worklist.pop();
    queued.delete(id);
    iterations++;

    const neighbors =
      direction === "forward"
        ? pred(id).map((edge) => edge.from)
        : succ(id).map((edge) => edge.to);

    const isEntry = neighbors.length === 0;

    let incoming;

    if (isEntry) {
      incoming = entryState;
    } else {
      // entryState 只属于入口节点；其它节点从后继/前驱 join 开始，避免把
      // 非单位元的入口状态泄漏进每个 join。
      let accumulated = null;

      for (const neighbor of neighbors) {
        const neighborState =
          direction === "forward"
            ? outStates.get(neighbor)
            : inStates.get(neighbor);

        accumulated =
          accumulated == null
            ? neighborState
            : join(accumulated, neighborState);
      }

      incoming = accumulated ?? entryState;
    }

    if (direction === "forward") {
      inStates.set(id, incoming);
      const next = transfer(id, incoming);

      if (!equal(outStates.get(id), next)) {
        outStates.set(id, next);
        enqueue(direction === "forward" ? succ(id).map((edge) => edge.to) : []);
      }
    } else {
      outStates.set(id, incoming);
      const next = transfer(id, incoming);

      if (!equal(inStates.get(id), next)) {
        inStates.set(id, next);
        enqueue(
          direction === "backward" ? pred(id).map((edge) => edge.from) : []
        );
      }
    }
  }

  if (!hasPending()) {
    converged = true;
  }

  return { inStates, outStates, iterations, converged };

  function hasPending() {
    return direction === "forward"
      ? head < worklist.length
      : worklist.length > 0;
  }

  function enqueue(ids) {
    for (const id of ids) {
      if (queued.has(id)) {
        continue;
      }

      queued.add(id);
      worklist.push(id);
    }
  }
}

function asLookup(source) {
  if (typeof source === "function") {
    return source;
  }

  return (id) => source.get(id) ?? [];
}

function widenConstants(left, right) {
  if (typeof left === "number" && typeof right === "number") {
    return intervalValue(Math.min(left, right), Math.max(left, right));
  }

  if (typeof left === "string" && typeof right === "string") {
    return stringPrefixValue(commonPrefix(left, right));
  }

  return UNKNOWN;
}

function commonPrefix(left, right) {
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

function isSingletonObject(objectKind) {
  return objectKind === "this" || objectKind === "arguments";
}

/**
 * 把抽象值格式化成稳定、可写入审计的字符串。
 *
 * @param {AbstractValue} value
 */
export function describeValue(value) {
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
function describeConstant(value) {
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
