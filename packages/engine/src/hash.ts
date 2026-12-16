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

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- JSON normalization accepts arbitrary evidence values
type SortDeep = (value: unknown, key: string, stack: Set<object>) => Normalized;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON normalization accepts arbitrary evidence values
type ResolveJsonValue = (value: unknown, key: string) => Normalized;

const resolveJsonValue: ResolveJsonValue = (value, key) => {
  let current: unknown = value;
  const canCarryToJSON =
    typeof current === "bigint" ||
    typeof current === "function" ||
    (typeof current === "object" && current !== null);

  if (canCarryToJSON) {
    const holder: object =
      typeof current === "object" && current !== null
        ? current
        : // oxlint-disable-next-line unicorn/new-for-builtins -- boxing a primitive is required for JSON toJSON semantics
          new Object(current);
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
      // 伪造 Symbol.toStringTag 的对象按普通对象继续序列化。
    }
  }

  // SAFETY: every remaining value is a primitive, function or symbol that
  // JSON.stringify drops or stringifies; only object/array shapes recurse.
  return current as Normalized;
};

function circularError() {
  return new TypeError("Converting circular structure to JSON");
}

const sortDeep: SortDeep = (value, key, stack) => {
  const resolved = resolveJsonValue(value, key);

  if (Array.isArray(resolved)) {
    if (stack.has(resolved)) {
      throw circularError();
    }

    stack.add(resolved);

    try {
      return resolved.map((entry, index) =>
        sortDeep(entry, String(index), stack)
      );
    } finally {
      stack.delete(resolved);
    }
  }

  if (resolved && typeof resolved === "object") {
    if (stack.has(resolved)) {
      throw circularError();
    }

    stack.add(resolved);

    try {
      const result: { [key: string]: Normalized } = {};
      const entries = Object.keys(resolved).sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0
      );

      for (const property of entries) {
        const normalized = sortDeep(
          Reflect.get(resolved, property),
          property,
          stack
        );

        if (normalized === undefined) {
          continue;
        }

        Object.defineProperty(result, property, {
          value: normalized,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }

      return result;
    } finally {
      stack.delete(resolved);
    }
  }

  return resolved;
};

/** 稳定 JSON 序列化：递归排序对象 key，并丢弃对象中的 undefined。 */
export function stableStringify(value: JsonSerializable) {
  const serialized = JSON.stringify(sortDeep(value, "", new Set()));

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
