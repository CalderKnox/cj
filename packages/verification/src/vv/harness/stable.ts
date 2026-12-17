import { createHash } from "node:crypto";
import { types } from "node:util";

interface DetailOptions {
  maxDepth?: number;
  maxEntries?: number;
}

interface WalkState {
  maxDepth: number;
  maxEntries: number;
  seen: Set<unknown>;
  truncated: boolean;
}

/** `stableStringify` 的规范化输出形态；JSON 会忽略 symbol / function。 */
type Normalized =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | CallableFunction
  | Normalized[]
  | { [key: string]: Normalized };

/**
 * V&V 证据的规范化序列化。
 *
 * 产物既要写入磁盘，也要用于 payload / 链式哈希，因此这里的语义必须与
 * JSON 往返保持一致：对象 key 排序、丢弃 undefined 属性、非有限数字
 * 变成 null。任何写入证据目录的对象都应先经过该规范化。
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- evidence payloads are intentionally open JSON-like values
export function stableStringify(value: unknown) {
  let normalized: Normalized;

  try {
    normalized = sortDeep(value);
  } catch (error) {
    if (error instanceof TypeError) {
      throw error;
    }

    throw new TypeError(
      `stableStringify cannot serialize value: ${errorMessage(error)}`,
      { cause: error }
    );
  }

  if (
    normalized === undefined ||
    typeof normalized === "function" ||
    typeof normalized === "symbol"
  ) {
    throw new TypeError(
      "stableStringify cannot serialize a non-JSON root value"
    );
  }

  const serialized = JSON.stringify(normalized);

  if (serialized === undefined) {
    throw new TypeError(
      "stableStringify cannot serialize a non-JSON root value"
    );
  }

  return serialized;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  if (typeof error === "object" && error !== null) {
    try {
      if ("message" in error) {
        const message: unknown = Reflect.get(error, "message");

        if (message !== undefined && message !== null) {
          return String(message);
        }
      }
    } catch {
      return "unprintable error";
    }
  }

  try {
    return String(error);
  } catch {
    return "unprintable error";
  }
}

/** 计算 UTF-8 文本的 SHA-256。 */
export function sha256(text: string) {
  return createHash("sha256").update(String(text), "utf-8").digest("hex");
}

/** 计算原始字节的 SHA-256（工作树内容哈希用，避免文本解码改写二进制）。 */
export function sha256Bytes(buffer: string | NodeJS.ArrayBufferView) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** 计算任意 JSON-safe 数据的规范化 SHA-256。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- evidence payloads are intentionally open JSON-like values
export function hashJson(value: unknown) {
  return sha256(stableStringify(value));
}

/**
 * 与宿主 locale 无关的字符串排序（UTF-16 code unit 顺序）。
 *
 * 证据排序、语料哈希与抽样顺序都必须跨平台 / 跨 locale 一致，不能使用
 * `String.prototype.localeCompare`（结果取决于 ICU 默认 collation）。
 */
export function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

function sortDeep(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- recursive normalization of arbitrary evidence values
  value: unknown,
  key = "",
  stack = new Set<object>()
): Normalized {
  const resolved = resolveJsonValue(value, key);

  if (typeof resolved === "bigint") {
    throw new TypeError("stableStringify cannot serialize bigint values");
  }

  if (Array.isArray(resolved)) {
    if (stack.has(resolved)) {
      throw circularError();
    }

    stack.add(resolved);

    try {
      // JSON 按初始长度读取索引，不调用数组自带的 map 或迭代器。
      const length = Math.trunc(resolved.length);
      if (length > 0xff_ff_ff_ff) {
        throw new TypeError("Invalid JSON array length");
      }
      const items: Normalized[] = [];

      for (let index = 0; index < length; index++) {
        items.push(sortDeep(resolved[index], String(index), stack));
      }

      return items;
    } finally {
      stack.delete(resolved);
    }
  }

  if (typeof resolved === "object" && resolved !== null) {
    if (stack.has(resolved)) {
      throw circularError();
    }

    stack.add(resolved);

    try {
      const entries: [string, Normalized][] = [];

      for (const property of Object.keys(resolved).sort()) {
        const normalized = sortDeep(
          Reflect.get(resolved, property),
          property,
          stack
        );

        if (normalized === undefined) {
          continue;
        }

        entries.push([property, normalized]);
      }

      // Object.fromEntries 用 [[DefineOwnProperty]] 写入自有属性；直接赋值
      // `result["__proto__"] = ...` 会改写原型并丢掉该字段。
      return Object.fromEntries(entries);
    } finally {
      stack.delete(resolved);
    }
  }

  // SAFETY: every remaining value is a primitive or a function/symbol that
  // JSON.stringify drops; the recursive normalization only adds structure.
  return resolved as Normalized;
}

function circularError() {
  return new TypeError("Converting circular structure to JSON");
}

/**
 * 应用 JSON.stringify 的 `toJSON` 与装箱原始值拆箱语义。
 *
 * Date 与自定义 `toJSON` 对象必须产出与 JSON 往返一致的值，而不是被
 * 当作无自有键的普通对象序列化成 `{}`；否则不同证据值会得到相同指纹。
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON-normalizes arbitrary evidence values
function resolveJsonValue(value: unknown, key: string) {
  let current = value;
  const canCarryToJSON =
    typeof current === "bigint" ||
    typeof current === "function" ||
    (typeof current === "object" && current !== null);

  if (canCarryToJSON) {
    const holder: object =
      typeof current === "object" && current !== null
        ? current
        : new Object(current);
    const toJSON = Reflect.get(holder, "toJSON");

    if (typeof toJSON === "function") {
      current = toJSON.call(current, key);
    }
  }

  if (typeof current === "object" && current !== null) {
    try {
      switch (Object.prototype.toString.call(current)) {
        case "[object Number]": {
          return Number.prototype.valueOf.call(current);
        }

        case "[object String]": {
          return String.prototype.valueOf.call(current);
        }

        case "[object Boolean]": {
          return Boolean.prototype.valueOf.call(current);
        }

        case "[object BigInt]": {
          return BigInt.prototype.valueOf.call(current);
        }

        default: {
          break;
        }
      }
    } catch {
      // 伪造 Symbol.toStringTag 的普通对象会在这里抛错，按普通对象继续序列化。
    }
  }

  // SAFETY: every remaining value is a primitive or a function/symbol that
  // JSON.stringify drops or stringifies; the recursive normalization only
  // adds structure.
  return current as Normalized;
}

/**
 * 把运行时值转成稳定、可比较的字符串。
 *
 * 与 `stableStringify` 不同，这里面向“执行结果对比”：保留 undefined、
 * NaN、-0、bigint、Map/Set、循环引用等 JSON 无法表达的信息，避免两个
 * 语义不同的值得到相同指纹。
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime observation values are intentionally open
export function describeValue(value: unknown, options: DetailOptions = {}) {
  return describeValueDetailed(value, options).text;
}

/**
 * 与 `describeValue` 相同，但返回是否发生截断。
 *
 * 深度 / 条目上限或循环引用会导致比较不完整。差分验证必须把
 * `truncated: true` 视为“无法证明等价”，而不是静默通过。
 */
export function describeValueDetailed(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime observation values are intentionally open
  value: unknown,
  options: DetailOptions = {}
) {
  const state: WalkState = {
    maxDepth: options.maxDepth ?? 8,
    maxEntries: options.maxEntries ?? 1000,
    seen: new Set(),
    truncated: false,
  };

  return { text: walk(value, 0, state), truncated: state.truncated };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, landmines/no-explicit-return-types -- runtime observation values are intentionally open; recursive walk pins its return contract
function walk(current: unknown, depth: number, state: WalkState): string {
  if (current === null) {
    return "null";
  }

  switch (typeof current) {
    case "undefined": {
      return "undefined";
    }

    case "boolean": {
      return current ? "true" : "false";
    }

    case "number": {
      if (Object.is(current, -0)) {
        return "-0";
      }
      return String(current);
    }

    case "bigint": {
      return `${current}n`;
    }

    case "string": {
      return JSON.stringify(current);
    }

    case "symbol": {
      return `Symbol(${current.description ?? ""})`;
    }

    case "function": {
      return `[Function ${current.name || "anonymous"}]`;
    }

    default: {
      break;
    }
  }

  if (depth >= state.maxDepth) {
    state.truncated = true;

    return "[MaxDepth]";
  }

  if (state.seen.has(current)) {
    state.truncated = true;

    return "[Circular]";
  }

  state.seen.add(current);

  try {
    if (Array.isArray(current)) {
      return describeArray(current, depth, state);
    }

    if (types.isDate(current)) {
      return describeDate(current);
    }

    if (types.isRegExp(current)) {
      return describeRegExp(current);
    }

    if (types.isNativeError(current)) {
      return describeErrorValue(current, state);
    }

    if (types.isMap(current)) {
      return describeMap(current, depth, state);
    }

    if (types.isSet(current)) {
      return describeSet(current, depth, state);
    }

    const allKeys = Object.keys(current).sort();

    if (allKeys.length > state.maxEntries) {
      state.truncated = true;
    }

    const keys = allKeys.slice(0, state.maxEntries);

    // SAFETY: walk only reaches this branch for non-null objects; cross-realm
    // objects have no compile-time shape, so properties are read via Reflect.get.
    const record = current as { [key: string]: Normalized };

    const entries = keys.map(
      (key) => `${key}:${readProperty(record, key, depth, state)}`
    );

    return `{${entries.join(",")}}`;
  } catch (error) {
    state.truncated = true;

    return `[Throws ${errorName(error)}]`;
  } finally {
    state.seen.delete(current);
  }
}

function describeArray(value: unknown[], depth: number, state: WalkState) {
  const lengthValue = Reflect.get(value, "length");
  const length =
    typeof lengthValue === "number" && Number.isFinite(lengthValue)
      ? Math.max(0, Math.trunc(lengthValue))
      : 0;
  const count = Math.min(length, state.maxEntries);
  const items: string[] = [];

  for (let index = 0; index < count; index++) {
    if (Reflect.has(value, index)) {
      items.push(walk(Reflect.get(value, index), depth + 1, state));
    } else {
      // Distinguish sparse holes from explicit undefined and from empty arrays.
      items.push("[Hole]");
    }
  }

  if (length > state.maxEntries) {
    state.truncated = true;
    items.push(`[+${length - state.maxEntries}]`);
  }

  return `[${items.join(",")}]`;
}

function describeDate(value: Date) {
  const time = Date.prototype.getTime.call(value);

  return Number.isNaN(time)
    ? "Date(Invalid Date)"
    : `Date(${new Date(time).toISOString()})`;
}

const REGEXP_SOURCE_GETTER = Object.getOwnPropertyDescriptor(
  RegExp.prototype,
  "source"
)?.get;

const REGEXP_FLAG_GETTERS = (
  [
    ["hasIndices", "d"],
    ["global", "g"],
    ["ignoreCase", "i"],
    ["multiline", "m"],
    ["dotAll", "s"],
    ["unicode", "u"],
    ["unicodeSets", "v"],
    ["sticky", "y"],
  ] as const
).flatMap(([property, flag]) => {
  const getter = Object.getOwnPropertyDescriptor(
    RegExp.prototype,
    property
  )?.get;

  return getter ? [[flag, getter] as const] : [];
});

function describeRegExp(value: RegExp) {
  const source = REGEXP_SOURCE_GETTER
    ? String(REGEXP_SOURCE_GETTER.call(value))
    : "?";
  let flags = "";

  for (const [flag, getter] of REGEXP_FLAG_GETTERS) {
    if (getter.call(value)) {
      flags += flag;
    }
  }

  return `RegExp(${source}/${flags})`;
}

function describeErrorValue(error: Error, state: WalkState) {
  const name = safeStringField(error, "name", "Error", state);
  const message = safeStringField(error, "message", "", state);

  return `Error(${name}:${message})`;
}

function safeStringField(
  target: Error,
  key: string,
  fallback: string,
  state: WalkState
) {
  try {
    const value: unknown = Reflect.get(target, key);

    if (value === undefined) {
      return fallback;
    }

    return typeof value === "string" ? value : String(value);
  } catch (error) {
    state.truncated = true;

    return `[Throws ${errorName(error)}]`;
  }
}

function describeMap(
  value: Map<unknown, unknown>,
  depth: number,
  state: WalkState
) {
  const entries: string[] = [];

  for (const [key, entryValue] of Map.prototype.entries.call(value)) {
    if (entries.length >= state.maxEntries) {
      state.truncated = true;
      break;
    }

    entries.push(
      `${walk(key, depth + 1, state)}=>${walk(entryValue, depth + 1, state)}`
    );
  }

  return `Map{${entries.sort().join(",")}}`;
}

function describeSet(value: Set<unknown>, depth: number, state: WalkState) {
  const entries: string[] = [];

  for (const entry of Set.prototype.values.call(value)) {
    if (entries.length >= state.maxEntries) {
      state.truncated = true;
      break;
    }

    entries.push(walk(entry, depth + 1, state));
  }

  return `Set{${entries.sort().join(",")}}`;
}

function readProperty(
  object: { [key: string]: Normalized },
  key: string,
  depth: number,
  state: WalkState
) {
  try {
    return walk(Reflect.get(object, key), depth + 1, state);
  } catch (error) {
    state.truncated = true;

    return `[Throws ${errorName(error)}]`;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorName(error: unknown) {
  if (typeof error === "object" && error !== null) {
    try {
      if ("name" in error) {
        const name: unknown = Reflect.get(error, "name");

        if (typeof name === "string") {
          return name;
        }
      }
    } catch {
      return "Error";
    }
  }

  return "Error";
}

/** 截断过长的字符串，避免把完整 bundle 写进证据 / 终端。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- truncation accepts any evidence value
export function truncate(value: unknown, limit = 4000) {
  let text: string;

  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = String(value);
    } catch {
      text = "[unprintable]";
    }
  }

  if (text.length <= limit) {
    return text;
  }

  return `${text.slice(0, limit)}…[+${text.length - limit} chars]`;
}
