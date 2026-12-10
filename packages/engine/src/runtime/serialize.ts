type SerializedScalar =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined;

type SerializedTree =
  | SerializedScalar
  | SerializedNode
  | readonly SerializedTree[];

/** JSON-safe tagged node emitted by the guest serializer. */
interface SerializedNode {
  readonly type: string;
  readonly value?: SerializedTree;
  readonly description?: SerializedTree;
  readonly name?: SerializedTree;
  readonly message?: SerializedTree;
  readonly length?: SerializedTree;
  readonly items?: readonly SerializedTree[];
  readonly entries?: readonly SerializedTree[];
  readonly truncated?: SerializedTree;
  readonly reason?: SerializedTree;
  readonly tag?: SerializedTree;
  readonly get?: SerializedTree;
  readonly set?: SerializedTree;
  readonly enumerable?: SerializedTree;
  readonly configurable?: SerializedTree;
  readonly writable?: SerializedTree;
  readonly getterName?: SerializedTree;
  readonly getterLength?: SerializedTree;
  readonly setterName?: SerializedTree;
  readonly setterLength?: SerializedTree;
  readonly stack?: SerializedTree;
  readonly source?: SerializedTree;
  readonly flags?: SerializedTree;
  readonly ctor?: SerializedTree;
}

/** Typed arrays reconstructed by the host serializer. */
export type TypedArrayValue =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

/** Decoded plain object with own enumerable data properties. */
export interface DecodedRecord {
  [key: string]: DecodedValue;
}

/** Host-side value that can be reconstructed from the guest protocol tree. */
export type DecodedValue =
  | SerializedScalar
  | Date
  | RegExp
  | Map<DecodedValue, DecodedValue>
  | Set<DecodedValue>
  | TypedArrayValue
  | DecodedRecord
  | DecodedValue[];

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
type DecodeValue = (node: unknown) => DecodedValue;

type TypedArrayFactory = (items: number[]) => TypedArrayValue;

const TYPED_ARRAY_FACTORIES = new Map<string, TypedArrayFactory>([
  ["Int8Array", (items) => new Int8Array(items)],
  ["Uint8Array", (items) => new Uint8Array(items)],
  ["Uint8ClampedArray", (items) => new Uint8ClampedArray(items)],
  ["Int16Array", (items) => new Int16Array(items)],
  ["Uint16Array", (items) => new Uint16Array(items)],
  ["Int32Array", (items) => new Int32Array(items)],
  ["Uint32Array", (items) => new Uint32Array(items)],
  ["Float32Array", (items) => new Float32Array(items)],
  ["Float64Array", (items) => new Float64Array(items)],
  ["BigInt64Array", (items) => new BigInt64Array(items.map(BigInt))],
  ["BigUint64Array", (items) => new BigUint64Array(items.map(BigInt))],
]);

/** 解码 `__cj_serialize` 产生的标签树。 */
export const decodeValue: DecodeValue = (node) => {
  if (!isRecord(node) || typeof node.type !== "string") {
    return;
  }

  switch (node.type) {
    case "undefined": {
      return;
    }

    case "hole": {
      return { $type: "hole" };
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
        name: String(node.name ?? ""),
        length: Number(node.length ?? 0),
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
      return decodeAccessor(node);
    }

    case "property": {
      return {
        $type: "property",
        value: decodeValue(node.value),
        enumerable: Boolean(node.enumerable),
        writable: Boolean(node.writable),
        configurable: Boolean(node.configurable),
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
};

/** 把序列化结果转成稳定的可比较 JSON。 */
export function describeValue(value: DecodedValue) {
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

  const serialized = JSON.stringify(value);

  return serialized ?? String(value);
}

function decodeNumber(value: SerializedTree | undefined) {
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

function decodeBigInt(value: SerializedTree | undefined) {
  try {
    return BigInt(String(value));
  } catch {
    return { $type: "bigint", value: String(value) };
  }
}

function decodeRegExp(node: SerializedNode) {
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

function decodeArray(node: SerializedNode) {
  const items = node.items ?? [];
  const result: DecodedValue[] = [];

  for (let index = 0; index < items.length; index++) {
    if (!(index in items)) {
      result.length = index + 1;
      continue;
    }

    const item = items[index];

    if (isRecord(item) && item.type === "hole") {
      result.length = index + 1;
      continue;
    }

    result[index] = decodeValue(item);
  }

  if (node.truncated) {
    result.push({ $type: "truncated", reason: "entries" });
  }

  return result;
}

function decodeObject(node: SerializedNode) {
  const entries = node.entries ?? [];
  const result: DecodedRecord = {};

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }

    const isSymbolKey = entry.length > 2 && entry[2] === "symbol";
    const key = isSymbolKey ? `@symbol:${String(entry[0])}` : String(entry[0]);
    defineDataProperty(result, key, decodeValue(entry[1]));
  }

  if (node.truncated) {
    defineDataProperty(result, "$truncated", true);
  }

  return result;
}

function decodeError(node: SerializedNode) {
  const error: DecodedRecord = {
    $type: "error",
    name: String(node.name ?? "Error"),
    message: String(node.message ?? ""),
  };

  if (typeof node.stack === "string") {
    error.stack = node.stack;
  }

  return error;
}

function decodeMap(node: SerializedNode) {
  const entries = node.entries ?? [];
  const result = new Map<DecodedValue, DecodedValue>();

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }

    result.set(decodeValue(entry[0]), decodeValue(entry[1]));
  }

  return result;
}

function decodeSet(node: SerializedNode) {
  const items = node.items ?? [];

  return new Set(items.map(decodeValue));
}

function decodeTyped(node: SerializedNode) {
  const ctor = String(node.ctor ?? "Uint8Array");
  const items = node.items?.map(Number) ?? [];
  const factory = TYPED_ARRAY_FACTORIES.get(ctor);

  if (!factory) {
    return { $type: "typed", ctor, items };
  }

  try {
    return factory(items);
  } catch {
    return { $type: "typed", ctor, items };
  }
}

function decodeAccessor(node: SerializedNode) {
  const accessor: DecodedRecord = {
    $type: "accessor",
    get: Boolean(node.get),
    set: Boolean(node.set),
  };

  if (node.enumerable !== undefined) {
    accessor.enumerable = Boolean(node.enumerable);
  }

  if (node.configurable !== undefined) {
    accessor.configurable = Boolean(node.configurable);
  }

  if (typeof node.getterName === "string") {
    accessor.getterName = node.getterName;
    accessor.getterLength = Number(node.getterLength ?? 0);
  }

  if (typeof node.setterName === "string") {
    accessor.setterName = node.setterName;
    accessor.setterLength = Number(node.setterLength ?? 0);
  }

  return accessor;
}

function defineDataProperty(
  target: DecodedRecord,
  key: string,
  value: DecodedValue
) {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function isRecord(value: unknown): value is SerializedNode {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
