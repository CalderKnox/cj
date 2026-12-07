/**
 * guest → host 序列化树的宿主侧解码。
 *
 * guest 内的 `__cj_serialize` 只输出 JSON-safe 的标签树，绝不把 guest
 * 对象直接交给宿主；这里把标签树还原成普通的宿主值。还原过程不调用任何
 * guest 代码，因此不存在 getter / Proxy 陷阱的执行风险。
 */

/**
 * 解码 `__cj_serialize` 产生的标签树。
 *
 * 无法在宿主侧忠实表示的类型（guest 函数、accessor、被截断的节点）会
 * 退化成带 `$type` 的普通对象，保证调用方永远拿不到可执行引用。
 *
 * `__proto__` / `constructor` / `prototype` 等键通过
 * `defineDataProperty()` 还原为**自有数据属性**，既不会被原型污染，
 * 也不会在行为比较中被静默丢弃。
 *
 * @param {unknown} node
 * @returns {unknown}
 */
export function decodeValue(node) {
  if (!isRecord(node) || typeof node.type !== "string") {
    return;
  }

  switch (node.type) {
    case "undefined": {
      return;
    }

    case "null": {
      return null;
    }

    case "boolean": {
      return Boolean(node.value);
    }

    case "number": {
      return decodeNumber(node.value);
    }

    case "bigint": {
      return decodeBigInt(node.value);
    }

    case "string": {
      return String(node.value ?? "");
    }

    case "symbol": {
      return Symbol(String(node.description ?? ""));
    }

    case "function": {
      return {
        $type: "function",
        name: node.name ?? "",
        length: node.length ?? 0,
      };
    }

    case "array": {
      return decodeArray(node);
    }

    case "object": {
      return decodeObject(node);
    }

    case "date": {
      return new Date(Number(node.value));
    }

    case "regexp": {
      return decodeRegExp(node);
    }

    case "error": {
      return decodeError(node);
    }

    case "map": {
      return decodeMap(node);
    }

    case "set": {
      return decodeSet(node);
    }

    case "typed": {
      return decodeTyped(node);
    }

    case "accessor": {
      return {
        $type: "accessor",
        get: Boolean(node.get),
        set: Boolean(node.set),
      };
    }

    case "opaque": {
      return { $type: "opaque", tag: String(node.tag ?? "Object") };
    }

    case "truncated": {
      return { $type: "truncated", reason: String(node.reason ?? "unknown") };
    }

    default: {
      return { $type: "unknown", tag: node.type };
    }
  }
}

/**
 * 把序列化结果转成稳定的可比较 JSON（用于证据哈希）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function describeValue(value) {
  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "bigint") {
    return `${value}n`;
  }

  if (typeof value === "symbol") {
    return `Symbol(${value.description ?? ""})`;
  }

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }

    if (Object.is(value, -0)) {
      return "-0";
    }

    return String(value);
  }

  if (value instanceof Date) {
    return `Date(${value.toISOString()})`;
  }

  if (value instanceof RegExp) {
    return `RegExp(${value.source}/${value.flags})`;
  }

  if (value instanceof Map) {
    return `Map(${value.size})`;
  }

  if (value instanceof Set) {
    return `Set(${value.size})`;
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function decodeNumber(value) {
  if (value === "NaN") {
    return Number.NaN;
  }

  if (value === "Infinity") {
    return Number.POSITIVE_INFINITY;
  }

  if (value === "-Infinity") {
    return Number.NEGATIVE_INFINITY;
  }

  if (value === "-0") {
    return -0;
  }

  return Number(value);
}

function decodeBigInt(value) {
  try {
    return BigInt(String(value));
  } catch {
    return { $type: "bigint", value: String(value) };
  }
}

function decodeRegExp(node) {
  try {
    return new RegExp(String(node.source ?? ""), String(node.flags ?? ""));
  } catch {
    return {
      $type: "regexp",
      source: String(node.source ?? ""),
      flags: String(node.flags ?? ""),
    };
  }
}

function decodeArray(node) {
  const items = Array.isArray(node.items) ? node.items : [];
  const result = items.map(decodeValue);

  if (node.truncated) {
    result.push({ $type: "truncated", reason: "entries" });
  }

  return result;
}

function decodeObject(node) {
  const entries = Array.isArray(node.entries) ? node.entries : [];
  const result = {};

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }

    const key = String(entry[0]);
    defineDataProperty(result, key, decodeValue(entry[1]));
  }

  if (node.truncated) {
    defineDataProperty(result, "$truncated", true);
  }

  return result;
}

function decodeError(node) {
  const error = {
    $type: "error",
    name: String(node.name ?? "Error"),
    message: String(node.message ?? ""),
  };

  if (typeof node.stack === "string") {
    error.stack = node.stack;
  }

  return error;
}

function decodeMap(node) {
  const entries = Array.isArray(node.entries) ? node.entries : [];
  const result = new Map();

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }

    result.set(decodeValue(entry[0]), decodeValue(entry[1]));
  }

  return result;
}

function decodeSet(node) {
  const items = Array.isArray(node.items) ? node.items : [];

  return new Set(items.map(decodeValue));
}

/**
 * 允许还原的 TypedArray 名称。
 *
 * `node.ctor` 由 guest 序列化器写入（`value.constructor.name`），完全受
 * 不可信代码控制；绝不能把它当作 `globalThis[...]` 的键，否则 guest 可以
 * 让宿主实例化任意全局构造器（例如 BroadcastChannel，会让进程挂住）。
 */
const TYPED_ARRAY_NAMES = new Set([
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
]);

function decodeTyped(node) {
  const ctor = String(node.ctor ?? "Uint8Array");
  const items = Array.isArray(node.items) ? node.items.map(Number) : [];

  if (!TYPED_ARRAY_NAMES.has(ctor)) {
    return { $type: "typed", ctor, items };
  }

  const Constructor = globalThis[ctor];

  if (typeof Constructor !== "function") {
    return { $type: "typed", ctor, items };
  }

  try {
    return new Constructor(items);
  } catch {
    return { $type: "typed", ctor, items };
  }
}

function defineDataProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function isRecord(value) {
  return typeof value === "object" && value !== null;
}
