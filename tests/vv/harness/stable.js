import { createHash } from "node:crypto";

/**
 * V&V 证据的规范化序列化。
 *
 * 产物既要写入磁盘，也要用于 payload / 链式哈希，因此这里的语义必须与
 * JSON 往返保持一致：对象 key 排序、丢弃 undefined 属性、非有限数字
 * 变成 null。任何写入证据目录的对象都应先经过该规范化。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value));
}

/** 计算 UTF-8 文本的 SHA-256。 */
export function sha256(text) {
  return createHash("sha256").update(String(text), "utf-8").digest("hex");
}

/** 计算原始字节的 SHA-256（工作树内容哈希用，避免文本解码改写二进制）。 */
export function sha256Bytes(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** 计算任意 JSON-safe 数据的规范化 SHA-256。 */
export function hashJson(value) {
  return sha256(stableStringify(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }

  if (value && typeof value === "object") {
    const result = {};

    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) {
        continue;
      }

      result[key] = sortDeep(value[key]);
    }

    return result;
  }

  return value;
}

/**
 * 把运行时值转成稳定、可比较的字符串。
 *
 * 与 `stableStringify` 不同，这里面向“执行结果对比”：保留 undefined、
 * NaN、-0、bigint、Map/Set、循环引用等 JSON 无法表达的信息，避免两个
 * 语义不同的值得到相同指纹。
 *
 * @param {unknown} value
 * @param {{ maxDepth?: number, maxEntries?: number }} [options]
 * @returns {string}
 */
export function describeValue(value, options = {}) {
  return describeValueDetailed(value, options).text;
}

/**
 * 与 `describeValue` 相同，但返回是否发生截断。
 *
 * 深度 / 条目上限或循环引用会导致比较不完整。差分验证必须把
 * `truncated: true` 视为“无法证明等价”，而不是静默通过。
 *
 * @param {unknown} value
 * @param {{ maxDepth?: number, maxEntries?: number }} [options]
 * @returns {{ text: string, truncated: boolean }}
 */
export function describeValueDetailed(value, options = {}) {
  const state = {
    maxDepth: options.maxDepth ?? 8,
    maxEntries: options.maxEntries ?? 1000,
    seen: new Set(),
    truncated: false,
  };

  return { text: walk(value, 0, state), truncated: state.truncated };
}

function walk(current, depth, state) {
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
      return `Date(${current.toISOString()})`;
    }

    if (tag === "[object RegExp]") {
      return `RegExp(${current.source}/${current.flags})`;
    }

    if (tag === "[object Error]") {
      return `Error(${current.name}:${current.message})`;
    }

    if (tag === "[object Map]") {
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

    if (tag === "[object Set]") {
      const entries = [...current.values()]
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

    const entries = keys.map(
      (key) => `${key}:${readProperty(current, key, depth, state)}`
    );

    return `{${entries.join(",")}}`;
  } finally {
    state.seen.delete(current);
  }
}

function readProperty(object, key, depth, state) {
  try {
    return walk(object[key], depth + 1, state);
  } catch (error) {
    state.truncated = true;

    return `[Throws ${error?.name ?? "Error"}]`;
  }
}

/** 截断过长的字符串，避免把完整 bundle 写进证据 / 终端。 */
export function truncate(value, limit = 4000) {
  const text = typeof value === "string" ? value : String(value);

  if (text.length <= limit) {
    return text;
  }

  return `${text.slice(0, limit)}…[+${text.length - limit} chars]`;
}
