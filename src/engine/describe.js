/**
 * 把宿主侧解码后的值转成稳定、可比较的文本。
 *
 * 与 `JSON.stringify` 不同，这里保留：
 * - `undefined` / `NaN` / `Infinity` / `-0` / bigint / symbol；
 * - Map / Set 的**内容与迭代顺序**（JSON 只保留 size 会导致假等价）；
 * - typed array / DataView 内容；
 * - 深度上限（`[depth]`）。
 *
 * 宿主侧包含空洞的数组会保留 `[hole]`；但 guest 序列化当前会把空洞折叠为
 * `undefined`（见 `audit.limitations` 的 `array-holes-not-preserved`）。
 * guest 侧的循环引用会先被序列化器标记为 truncated，最终判定为
 * `inconclusive`，因此这里的 `[Circular]` 只对宿主侧值生效。
 *
 * 明确排除 `Error.stack`：行列号会随源码重排变化，属于
 * `source-text-not-preserved` 的已声明限制，不能进入行为指纹。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function describeObservable(value) {
  return walk(value, 0, new Set());
}

const MAX_DEPTH = 16;

function walk(value, depth, seen) {
  if (depth > MAX_DEPTH) {
    return "[depth]";
  }

  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "undefined": {
      return "undefined";
    }

    case "boolean": {
      return value ? "true" : "false";
    }

    case "number": {
      return describeNumber(value);
    }

    case "bigint": {
      return `${value}n`;
    }

    case "string": {
      return JSON.stringify(value);
    }

    case "symbol": {
      return `Symbol(${value.description ?? ""})`;
    }

    case "function": {
      return `[function ${value.name || "<anonymous>"}/${value.length}]`;
    }

    default: {
      break;
    }
  }

  if (seen.has(value)) {
    return "[Circular]";
  }

  seen.add(value);

  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime())
        ? "Date(Invalid)"
        : `Date(${value.toISOString()})`;
    }

    if (value instanceof RegExp) {
      return `RegExp(${value.source}/${value.flags})`;
    }

    if (value instanceof Error) {
      return `Error(${value.name}:${value.message})`;
    }

    if (value instanceof Map) {
      const entries = [];

      for (const [key, item] of value) {
        entries.push(
          `${walk(key, depth + 1, seen)}:${walk(item, depth + 1, seen)}`
        );
      }

      return `Map([${entries.join(",")}])`;
    }

    if (value instanceof Set) {
      const items = [];

      for (const item of value) {
        items.push(walk(item, depth + 1, seen));
      }

      return `Set([${items.join(",")}])`;
    }

    if (value instanceof ArrayBuffer) {
      return `ArrayBuffer([${[...new Uint8Array(value)].join(",")}])`;
    }

    if (value instanceof DataView) {
      const bytes = new Uint8Array(
        value.buffer,
        value.byteOffset,
        value.byteLength
      );

      return `DataView([${[...bytes].join(",")}])`;
    }

    if (ArrayBuffer.isView(value)) {
      return `${value.constructor.name}(${[...value].join(",")})`;
    }

    if (Array.isArray(value)) {
      const items = [];

      for (let index = 0; index < value.length; index++) {
        items.push(
          index in value ? walk(value[index], depth + 1, seen) : "[hole]"
        );
      }

      return `[${items.join(",")}]`;
    }

    // 引擎对无法忠实表示的值使用 `$type` 标记；错误对象只保留
    // name/message，避免栈行列号进入指纹。
    if (value.$type === "error") {
      return `Error(${String(value.name ?? "Error")}:${String(value.message ?? "")})`;
    }

    const keys = Object.keys(value);

    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${walk(value[key], depth + 1, seen)}`
    );

    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function describeNumber(value) {
  if (Number.isNaN(value)) {
    return "NaN";
  }

  if (Object.is(value, -0)) {
    return "-0";
  }

  if (value === Number.POSITIVE_INFINITY) {
    return "Infinity";
  }

  if (value === Number.NEGATIVE_INFINITY) {
    return "-Infinity";
  }

  return String(value);
}
