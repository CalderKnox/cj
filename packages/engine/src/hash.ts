import { createHash } from "node:crypto";

/** Plain JSON object accepted by deterministic evidence hashes. */
export interface JsonObject {
  [key: string]: JsonSerializable | undefined;
}

/** JSON value accepted by deterministic evidence hashes. */
export type JsonSerializable =
  | string
  | number
  | boolean
  | null
  | readonly JsonSerializable[]
  | JsonObject;

type SortDeep = (value: JsonSerializable) => JsonSerializable;

const sortDeep: SortDeep = (value) => {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }

  if (value && typeof value === "object") {
    const result: Record<string, JsonSerializable> = {};
    const entries = Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );

    for (const [key, entry] of entries) {
      if (entry === undefined) {
        continue;
      }

      Object.defineProperty(result, key, {
        value: sortDeep(entry),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    return result;
  }

  return value;
};

/** 稳定 JSON 序列化：递归排序对象 key，并丢弃对象中的 undefined。 */
export function stableStringify(value: JsonSerializable) {
  const serialized = JSON.stringify(sortDeep(value));

  if (serialized === undefined) {
    throw new TypeError("value is not JSON-serializable");
  }

  return serialized;
}

/** 计算 UTF-8 文本的 SHA-256。 */
export function sha256(text: string) {
  return createHash("sha256").update(String(text), "utf-8").digest("hex");
}

/** 计算 JSON-safe 数据的规范化 SHA-256。 */
export function hashJson(value: JsonSerializable) {
  return sha256(stableStringify(value));
}
