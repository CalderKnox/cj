import {
  isDecodedArrayRecord,
  isDecodedErrorRecord,
} from "./runtime/serialize.js";
import type { TypedArrayValue } from "./runtime/serialize.js";

type ObservablePrimitive =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined;

type ObservableFunction = (...args: never[]) => void;

/** 可被指纹描述的普通记录。 */
export interface ObservableRecord {
  [key: string]: ObservableValue;
}

/** Any runtime value accepted by the deterministic behavior fingerprint. */
export type ObservableValue =
  | ObservablePrimitive
  | ObservableFunction
  | Date
  | RegExp
  | Error
  | Map<ObservableValue, ObservableValue>
  | Set<ObservableValue>
  | ArrayBuffer
  | DataView
  | TypedArrayValue
  | ObservableRecord
  | ObservableValue[];

type Walk = (value: ObservableValue, seen: Set<ObservableValue>) => string;

type IsTypedArray = (value: ObservableValue) => value is TypedArrayValue;

// SAFETY: ArrayBuffer.isView excludes DataView, leaving only TypedArray views.
const isTypedArray = ((value: ObservableValue) =>
  ArrayBuffer.isView(value) && !(value instanceof DataView)) as IsTypedArray;

const walk: Walk = (value, seen) => {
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
      const entries: string[] = [];

      for (const [key, item] of value) {
        entries.push(`${walk(key, seen)}:${walk(item, seen)}`);
      }

      return `Map([${entries.join(",")}])`;
    }

    if (value instanceof Set) {
      const items: string[] = [];

      for (const item of value) {
        items.push(walk(item, seen));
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

    if (isTypedArray(value)) {
      return `${value.constructor.name}(${[...value].join(",")})`;
    }

    if (Array.isArray(value)) {
      const items: string[] = [];

      for (let index = 0; index < value.length; index++) {
        items.push(index in value ? walk(value[index], seen) : "[hole]");
      }

      return `[${items.join(",")}]`;
    }

    if (isDecodedErrorRecord(value)) {
      return `Error(${String(value.name ?? "Error")}:${String(value.message ?? "")})`;
    }

    const entries = Object.keys(value).map(
      (key) => `${JSON.stringify(key)}:${walk(value[key], seen)}`
    );

    const prefix = isDecodedArrayRecord(value) ? "Array" : "";
    return `${prefix}{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
};

/** 把宿主侧解码后的值转成稳定、可比较的文本。 */
export function describeObservable(value: ObservableValue) {
  return walk(value, new Set());
}

function describeNumber(value: number) {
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
