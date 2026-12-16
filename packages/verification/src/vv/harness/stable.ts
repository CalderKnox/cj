import { createHash } from "node:crypto";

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
  return JSON.stringify(sortDeep(value));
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

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- recursive normalization of arbitrary evidence values
function sortDeep(value: unknown, key = ""): Normalized {
  const resolved = resolveJsonValue(value, key);

  if (Array.isArray(resolved)) {
    return resolved.map((entry, index) => sortDeep(entry, String(index)));
  }

  if (typeof resolved === "object" && resolved !== null) {
    const entries: [string, Normalized][] = [];

    for (const property of Object.keys(resolved).sort()) {
      const normalized = sortDeep(Reflect.get(resolved, property), property);

      if (normalized === undefined) {
        continue;
      }

      entries.push([property, normalized]);
    }

    // Object.fromEntries 用 [[DefineOwnProperty]] 写入自有属性；直接赋值
    // `result["__proto__"] = ...` 会改写原型并丢掉该字段。
    return Object.fromEntries(entries);
  }

  // SAFETY: every remaining value is a primitive or a function/symbol that
  // JSON.stringify drops; the recursive normalization only adds structure.
  return resolved as Normalized;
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

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime observation values are intentionally open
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
      const items = current
        .slice(0, state.maxEntries)
        .map((item) => walk(item, depth + 1, state));

      if (current.length > state.maxEntries) {
        state.truncated = true;
        items.push(`[+${current.length - state.maxEntries}]`);
      }

      return `[${items.join(",")}]`;
    }

    if (current instanceof Date) {
      return `Date(${current.toISOString()})`;
    }

    if (current instanceof RegExp) {
      return `RegExp(${current.source}/${current.flags})`;
    }

    if (current instanceof Error) {
      return `Error(${current.name}:${current.message})`;
    }

    // node:vm 返回的是 cross-realm 对象，instanceof 会失败；用 tag 判断。
    const tag = Object.prototype.toString.call(current);

    if (tag === "[object Date]") {
      // SAFETY: Object.prototype.toString reports Date for cross-realm Dates.
      const date = current as Date;
      return `Date(${date.toISOString()})`;
    }

    if (tag === "[object RegExp]") {
      // SAFETY: Object.prototype.toString reports RegExp for cross-realm RegExps.
      const pattern = current as RegExp;
      return `RegExp(${pattern.source}/${pattern.flags})`;
    }

    if (tag === "[object Error]") {
      // SAFETY: Object.prototype.toString reports Error for cross-realm Errors.
      const error = current as Error;
      return `Error(${error.name}:${error.message})`;
    }

    if (tag === "[object Map]") {
      // SAFETY: Object.prototype.toString reports Map for cross-realm Maps.
      const map = current as Map<unknown, unknown>;
      const entries = [...map.entries()]
        .map(
          ([key, entryValue]) =>
            `${walk(key, depth + 1, state)}=>${walk(entryValue, depth + 1, state)}`
        )
        .sort();

      if (entries.length > state.maxEntries) {
        state.truncated = true;
      }

      return `Map{${entries.slice(0, state.maxEntries).join(",")}}`;
    }

    if (tag === "[object Set]") {
      // SAFETY: Object.prototype.toString reports Set for cross-realm Sets.
      const set = current as Set<unknown>;
      const entries = [...set.values()]
        .map((entry) => walk(entry, depth + 1, state))
        .sort();

      if (entries.length > state.maxEntries) {
        state.truncated = true;
      }

      return `Set{${entries.slice(0, state.maxEntries).join(",")}}`;
    }

    if (current instanceof Map) {
      const entries = [...current.entries()]
        .map(
          ([key, entryValue]) =>
            `${walk(key, depth + 1, state)}=>${walk(entryValue, depth + 1, state)}`
        )
        .sort();

      if (entries.length > state.maxEntries) {
        state.truncated = true;
      }

      return `Map{${entries.slice(0, state.maxEntries).join(",")}}`;
    }

    if (current instanceof Set) {
      const entries = [...current.values()]
        .map((entry) => walk(entry, depth + 1, state))
        .sort();

      if (entries.length > state.maxEntries) {
        state.truncated = true;
      }

      return `Set{${entries.slice(0, state.maxEntries).join(",")}}`;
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
  } finally {
    state.seen.delete(current);
  }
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
  return typeof error === "object" &&
    error !== null &&
    "name" in error &&
    typeof error.name === "string"
    ? error.name
    : "Error";
}

/** 截断过长的字符串，避免把完整 bundle 写进证据 / 终端。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- truncation accepts any evidence value
export function truncate(value: unknown, limit = 4000) {
  const text = typeof value === "string" ? value : String(value);

  if (text.length <= limit) {
    return text;
  }

  return `${text.slice(0, limit)}…[+${text.length - limit} chars]`;
}
