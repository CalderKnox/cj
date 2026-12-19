import { types } from "node:util";

import {
  DEFAULT_LIMITS,
  normalizeLimitNumber,
  normalizePositiveLimitNumber,
} from "./limits.js";
import {
  BIGINT_BUDGET_MARKER,
  boundText,
  formatBoundedBigInt,
  maxBigIntBitsFor,
} from "./result.js";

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
  readonly itemType?: SerializedTree;
}

/** Limits enforced while decoding a serialized result tree on the host. */
export interface DecodeLimits {
  readonly maxResultDepth: number;
  readonly maxResultEntries: number;
  readonly maxStringLength: number;
  readonly memoryLimitBytes?: number;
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

type DecodeNode = (
  node: Parameters<DecodeValue>[0],
  state: DecodeState,
  depth: number,
  limits: DecodeLimits
) => DecodedValue;

type TypedArrayFactory = (items: number[]) => TypedArrayValue;

interface DecodeState {
  truncated: boolean;
  nodes: number;
  stringChars: number;
  bytes: number;
  readonly maxNodes: number;
  readonly maxStringChars: number;
  readonly maxBytes: number;
}

const DECODED_ERROR_MARKER = Symbol("cj.decodedError");

const MAX_DECODE_NODES = 1_000_000;
const MIN_DECODE_NODES = 64;
const MAX_DECODE_STRING_CHARS = 4_000_000;
const MAX_DECODE_BYTES = 32 * 1024 * 1024;
const DECODE_NODE_BYTES = 16;

function safeAdd(left: number, right: number) {
  return left > Number.MAX_SAFE_INTEGER - right
    ? Number.MAX_SAFE_INTEGER
    : left + right;
}

function safeMultiply(left: number, right: number) {
  if (left === 0 || right === 0) {
    return 0;
  }

  return left > Math.floor(Number.MAX_SAFE_INTEGER / right)
    ? Number.MAX_SAFE_INTEGER
    : left * right;
}

/** 判断对象是否为解码器构造的错误记录（而非同名形状的 guest 普通对象）。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decoded error records are host-side values
export function isDecodedErrorRecord(value: unknown) {
  if (typeof value !== "object" || value === null || types.isProxy(value)) {
    return false;
  }

  const descriptor = Object.getOwnPropertyDescriptor(
    value,
    DECODED_ERROR_MARKER
  );

  return (
    descriptor !== undefined &&
    descriptor.enumerable === false &&
    descriptor.value === true
  );
}

type ReadableContainer = SerializedNode | readonly unknown[];

const ERROR_DESCRIPTOR = "malformed serialized payload";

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
]);

const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const MAX_UINT64 = (1n << 64n) - 1n;
const BIGINT_ELEMENT_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;

const STACK_FORBIDDEN_PATTERNS = [
  /__cj_|cj-engine|quickjs/i,
  /node:|internal\//i,
  /\/(?:Users|home|root|private|tmp|var|opt|workspace|srv|mnt|Volumes)\//i,
  /file:/i,
  /(?:^|\s)[A-Z]:[\\/]/i,
];

/** 解码 `__cj_serialize` 产生的标签树。 */
export const decodeValue: DecodeValue = (node) => {
  try {
    const limits = resolveLimits();
    const state = createDecodeState(limits);

    return decodeNode(node, state, 0, limits);
  } catch {
    return;
  }
};

/**
 * Decode a root serialized node with host-side resource limits.
 *
 * Throws on structurally malformed nodes or accessors so the shared result
 * boundary can fail closed; truncation is reported via the returned flag.
 */
export function decodeSerializedNode(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
  node: unknown,
  limits: Partial<DecodeLimits> = {}
) {
  const resolved = resolveLimits(limits);
  const state = createDecodeState(resolved);
  const value = decodeNode(node, state, 0, resolved);

  return { value, truncated: state.truncated };
}

function resolveLimits(limits: Partial<DecodeLimits> = {}) {
  const maxResultDepth =
    limits.maxResultDepth === undefined
      ? DEFAULT_LIMITS.maxResultDepth
      : normalizePositiveLimitNumber(limits.maxResultDepth, "maxResultDepth");
  const maxResultEntries =
    limits.maxResultEntries === undefined
      ? DEFAULT_LIMITS.maxResultEntries
      : normalizePositiveLimitNumber(
          limits.maxResultEntries,
          "maxResultEntries"
        );
  const maxStringLength =
    limits.maxStringLength === undefined
      ? DEFAULT_LIMITS.maxStringLength
      : normalizePositiveLimitNumber(limits.maxStringLength, "maxStringLength");
  const memoryLimitBytes =
    limits.memoryLimitBytes === undefined
      ? undefined
      : normalizeLimitNumber(limits.memoryLimitBytes, "memoryLimitBytes");
  const derivedNodes = safeMultiply(
    Math.max(1, safeMultiply(maxResultEntries, maxResultDepth + 1)),
    4
  );
  const maxNodes = Math.min(
    MAX_DECODE_NODES,
    Math.max(MIN_DECODE_NODES, derivedNodes)
  );
  const maxStringChars = Math.max(
    maxStringLength,
    Math.min(
      MAX_DECODE_STRING_CHARS,
      safeMultiply(maxStringLength, maxResultEntries)
    )
  );
  const derivedBytes = safeAdd(
    safeMultiply(maxStringChars, 2),
    safeMultiply(maxNodes, DECODE_NODE_BYTES)
  );
  const maxBytes =
    memoryLimitBytes === undefined
      ? Math.min(MAX_DECODE_BYTES, derivedBytes)
      : Math.min(MAX_DECODE_BYTES, derivedBytes, memoryLimitBytes);

  return {
    maxResultDepth,
    maxResultEntries,
    maxStringLength,
    maxNodes,
    maxStringChars,
    maxBytes,
  };
}

function createDecodeState(limits: ReturnType<typeof resolveLimits>) {
  return {
    truncated: false,
    nodes: 0,
    stringChars: 0,
    bytes: 0,
    maxNodes: limits.maxNodes,
    maxStringChars: limits.maxStringChars,
    maxBytes: limits.maxBytes,
  };
}

function malformed() {
  return new Error(ERROR_DESCRIPTOR);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function isSerializedRecord(value: unknown): value is SerializedNode {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !types.isProxy(value)
  );
}

function readField(target: ReadableContainer, key: string | number) {
  if (types.isProxy(target)) {
    throw malformed();
  }

  let descriptor: PropertyDescriptor | undefined;

  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    throw malformed();
  }

  if (!descriptor) {
    return { found: false, value: undefined };
  }

  if (!("value" in descriptor)) {
    throw malformed();
  }

  return { found: true, value: descriptor.value };
}

function consumeDecodedNode(state: DecodeState) {
  state.nodes += 1;
  state.bytes += DECODE_NODE_BYTES;

  if (state.nodes > state.maxNodes || state.bytes > state.maxBytes) {
    throw malformed();
  }
}

function consumeDecodedString(state: DecodeState, length: number) {
  state.stringChars += length;
  state.bytes += length * 2;

  if (
    state.stringChars > state.maxStringChars ||
    state.bytes > state.maxBytes
  ) {
    throw malformed();
  }
}

function boundString(value: string, state: DecodeState, limits: DecodeLimits) {
  let text = value;

  if (value.length > limits.maxStringLength) {
    state.truncated = true;
    text = value.slice(0, limits.maxStringLength);
  }

  consumeDecodedString(state, text.length);

  return text;
}

function readStringField(
  target: SerializedNode,
  key: string,
  fallback: string | null,
  state: DecodeState,
  limits: DecodeLimits
) {
  const result = readStringFieldDetailed(target, key, fallback, state, limits);

  return result.value;
}

function readStringFieldDetailed(
  target: SerializedNode,
  key: string,
  fallback: string | null,
  state: DecodeState,
  limits: DecodeLimits
) {
  const field = readField(target, key);

  if (!field.found) {
    if (fallback === null) {
      throw malformed();
    }

    return { value: fallback, truncated: false };
  }

  if (typeof field.value !== "string") {
    throw malformed();
  }

  const truncated = field.value.length > limits.maxStringLength;

  return {
    value: boundString(field.value, state, limits),
    truncated,
  };
}

function readStructuralString(target: SerializedNode, key: string) {
  const field = readField(target, key);

  if (!field.found || typeof field.value !== "string") {
    throw malformed();
  }

  return field.value;
}

function readBooleanField(
  target: SerializedNode,
  key: string,
  fallback: boolean
) {
  const field = readField(target, key);

  if (!field.found) {
    return fallback;
  }

  if (typeof field.value !== "boolean") {
    throw malformed();
  }

  return field.value;
}

function readNumberField(
  target: SerializedNode,
  key: string,
  fallback: number | null,
  requireFinite: boolean
) {
  const field = readField(target, key);

  if (!field.found) {
    if (fallback === null) {
      throw malformed();
    }

    return fallback;
  }

  if (
    typeof field.value !== "number" ||
    (requireFinite &&
      (!Number.isFinite(field.value) ||
        !Number.isInteger(field.value) ||
        field.value < 0))
  ) {
    throw malformed();
  }

  return field.value;
}

function readTruncationFlag(target: SerializedNode, state: DecodeState) {
  const field = readField(target, "truncated");

  if (!field.found) {
    return false;
  }

  if (typeof field.value !== "boolean") {
    throw malformed();
  }

  if (field.value) {
    state.truncated = true;
  }

  return field.value;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function arrayLength(value: unknown, limits: DecodeLimits) {
  if (!Array.isArray(value) || types.isProxy(value)) {
    throw malformed();
  }

  const lengthField = readField(value, "length");

  if (
    typeof lengthField.value !== "number" ||
    !Number.isInteger(lengthField.value) ||
    lengthField.value < 0
  ) {
    throw malformed();
  }

  if (lengthField.value > limits.maxResultEntries) {
    throw malformed();
  }

  return lengthField.value;
}

function optionalArray(
  target: SerializedNode,
  key: string,
  limits: DecodeLimits
) {
  const field = readField(target, key);

  if (!field.found) {
    throw malformed();
  }

  arrayLength(field.value, limits);

  // SAFETY: arrayLength() established a non-proxy array with a valid length.
  return field.value as readonly unknown[];
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function isHoleNode(node: unknown) {
  if (!isSerializedRecord(node)) {
    return false;
  }

  const field = readField(node, "type");

  return field.found && field.value === "hole";
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function isPropertyNode(node: unknown) {
  if (!isSerializedRecord(node)) {
    return false;
  }

  const field = readField(node, "type");

  return field.found && field.value === "property";
}

const decodeNode: DecodeNode = (node, state, depth, limits) => {
  if (!isSerializedRecord(node) || depth > limits.maxResultDepth) {
    throw malformed();
  }

  consumeDecodedNode(state);

  const type = readStructuralString(node, "type");

  readTruncationFlag(node, state);

  switch (type) {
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
      const field = readField(node, "value");

      if (!field.found || typeof field.value !== "boolean") {
        throw malformed();
      }

      return field.value;
    }

    case "number": {
      return decodeNumber(node, limits);
    }

    case "bigint": {
      return decodeBigInt(node, state, limits);
    }

    case "string": {
      return readStringField(node, "value", null, state, limits);
    }

    case "symbol": {
      const description = readStringField(
        node,
        "description",
        null,
        state,
        limits
      );

      return Symbol(description);
    }

    case "function": {
      const name = readStringField(node, "name", null, state, limits);
      const length = readNumberField(node, "length", null, true);

      return {
        $type: "function",
        name,
        length,
      };
    }

    case "array": {
      return decodeArray(node, state, depth, limits);
    }

    case "object": {
      return decodeObject(node, state, depth, limits);
    }

    case "date": {
      return decodeDate(node, limits);
    }

    case "regexp": {
      return decodeRegExp(node, state, limits);
    }

    case "error": {
      return decodeError(node, state, limits);
    }

    case "map": {
      return decodeMap(node, state, depth, limits);
    }

    case "set": {
      return decodeSet(node, state, depth, limits);
    }

    case "typed": {
      return decodeTyped(node, state, limits);
    }

    case "accessor": {
      return decodeAccessor(node, state, limits);
    }

    case "property": {
      const valueField = readField(node, "value");

      if (valueField.found && isPropertyNode(valueField.value)) {
        // The serializer never nests descriptor wrappers; rejecting them
        // keeps the same-depth unwrap from bypassing the depth bound.
        throw malformed();
      }

      return {
        $type: "property",
        // The wrapper describes the entry value at this same depth; only the
        // value's own children are one level deeper.
        value: valueField.found
          ? decodeNode(valueField.value, state, depth, limits)
          : undefined,
        enumerable: readBooleanField(node, "enumerable", false),
        writable: readBooleanField(node, "writable", false),
        configurable: readBooleanField(node, "configurable", false),
      };
    }

    case "opaque": {
      const tag = readStringField(node, "tag", null, state, limits);

      return { $type: "opaque", tag };
    }

    case "truncated": {
      state.truncated = true;
      const reason = readStringField(node, "reason", null, state, limits);

      return { $type: "truncated", reason };
    }

    default: {
      if (type.length > limits.maxStringLength) {
        throw malformed();
      }

      return { $type: "unknown", tag: type };
    }
  }
};

function decodeNumber(node: SerializedNode, limits: DecodeLimits) {
  const field = readField(node, "value");

  if (!field.found) {
    throw malformed();
  }

  if (typeof field.value === "number") {
    return field.value;
  }

  if (typeof field.value === "string") {
    if (field.value.length > limits.maxStringLength) {
      throw malformed();
    }

    return Number(field.value);
  }

  throw malformed();
}

function bigintSourceFits(raw: string, maxStringLength: number) {
  const maxBits = maxBigIntBitsFor(maxStringLength);

  if (raw.length > maxBits * 2 + 32) {
    return false;
  }

  const compact = raw.trim();

  if (compact.length === 0) {
    return true;
  }

  let index = 0;

  if (compact[0] === "+" || compact[0] === "-") {
    index = 1;
  }

  let radix = 10;
  const prefix = compact.slice(index, index + 2).toLowerCase();

  if (prefix === "0x") {
    radix = 16;
    index += 2;
  } else if (prefix === "0b") {
    radix = 2;
    index += 2;
  } else if (prefix === "0o") {
    radix = 8;
    index += 2;
  }

  const digits = compact.length - index;
  const bitsPerDigit =
    radix === 16 ? 4 : radix === 8 ? 3 : radix === 2 ? 1 : Math.log2(10);

  return Math.ceil(digits * bitsPerDigit) <= maxBits;
}

function decodeBigInt(
  node: SerializedNode,
  state: DecodeState,
  limits: DecodeLimits
) {
  const raw = readStringFieldDetailed(node, "value", null, state, limits);

  if (raw.truncated || !bigintSourceFits(raw.value, limits.maxStringLength)) {
    state.truncated = true;

    return {
      $type: "bigint",
      value: boundString(BIGINT_BUDGET_MARKER, state, limits),
    };
  }

  try {
    return BigInt(raw.value);
  } catch {
    return { $type: "bigint", value: raw.value };
  }
}

function decodeDate(node: SerializedNode, limits: DecodeLimits) {
  const field = readField(node, "value");

  if (!field.found) {
    throw malformed();
  }

  if (typeof field.value === "number") {
    return new Date(field.value);
  }

  if (typeof field.value === "string") {
    if (field.value.length > limits.maxStringLength) {
      throw malformed();
    }

    return new Date(Number(field.value));
  }

  throw malformed();
}

function decodeRegExp(
  node: SerializedNode,
  state: DecodeState,
  limits: DecodeLimits
) {
  const source = readStringField(node, "source", null, state, limits);
  const flags = readStringField(node, "flags", null, state, limits);

  try {
    return new RegExp(source, flags);
  } catch {
    return { $type: "regexp", source, flags };
  }
}

function scrubStackText(stack: string) {
  return stack
    .split(/\r?\n/)
    .filter(
      (line) => !STACK_FORBIDDEN_PATTERNS.some((pattern) => pattern.test(line))
    )
    .join("\n");
}

function decodeError(
  node: SerializedNode,
  state: DecodeState,
  limits: DecodeLimits
) {
  const error: DecodedRecord = {
    $type: "error",
    name: readStringField(node, "name", null, state, limits),
    message: readStringField(node, "message", null, state, limits),
  };
  const stackField = readField(node, "stack");

  if (stackField.found) {
    if (typeof stackField.value !== "string") {
      throw malformed();
    }

    error.stack = scrubStackText(boundString(stackField.value, state, limits));
  }

  Object.defineProperty(error, DECODED_ERROR_MARKER, {
    value: true,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  return error;
}

function decodeArray(
  node: SerializedNode,
  state: DecodeState,
  depth: number,
  limits: DecodeLimits
) {
  const items = optionalArray(node, "items", limits);
  const result: DecodedValue[] = [];
  const length = arrayLength(items, limits);

  for (let index = 0; index < length; index++) {
    const field = readField(items, index);

    if (!field.found) {
      throw malformed();
    }

    if (isHoleNode(field.value)) {
      consumeDecodedNode(state);
      result.length = index + 1;
      continue;
    }

    result[index] = decodeNode(field.value, state, depth + 1, limits);
  }

  if (readTruncationFlag(node, state)) {
    result.push({ $type: "truncated", reason: "entries" });
  }

  return result;
}

/**
 * Escape literal string keys that would otherwise collide with the reserved
 * `@symbol:` namespaces. Any leading backslash run before `@symbol:` grows by
 * one so that decoded symbol keys (which always start with `@symbol:`) stay
 * distinguishable from every literal guest string key.
 */
function encodeDecodedStringKey(key: string) {
  let index = 0;

  while (key.charAt(index) === "\\") {
    index += 1;
  }

  return key.slice(index).startsWith("@symbol:") ? `\\${key}` : key;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function objectEntry(entry: unknown, limits: DecodeLimits, state: DecodeState) {
  if (!Array.isArray(entry) || types.isProxy(entry)) {
    throw malformed();
  }

  const length = arrayLength(entry, limits);

  if (length !== 2 && length !== 3) {
    throw malformed();
  }

  const rawKey = readField(entry, 0);

  if (!rawKey.found || typeof rawKey.value !== "string") {
    throw malformed();
  }

  let isSymbolKey = false;

  if (length > 2) {
    const tag = readField(entry, 2);

    if (!tag.found || tag.value !== "symbol") {
      throw malformed();
    }

    isSymbolKey = true;
  }

  const label = boundString(rawKey.value, state, limits);
  const key = isSymbolKey ? `@symbol:${label}` : encodeDecodedStringKey(label);
  const value = readField(entry, 1);

  if (!value.found) {
    throw malformed();
  }

  return { key, value: value.value };
}

function decodeObject(
  node: SerializedNode,
  state: DecodeState,
  depth: number,
  limits: DecodeLimits
) {
  const entries = optionalArray(node, "entries", limits);
  const result: DecodedRecord = {};
  const length = arrayLength(entries, limits);

  for (let index = 0; index < length; index++) {
    const field = readField(entries, index);

    if (!field.found) {
      throw malformed();
    }

    const entry = objectEntry(field.value, limits, state);

    defineDataProperty(
      result,
      entry.key,
      decodeNode(entry.value, state, depth + 1, limits)
    );
  }

  if (readTruncationFlag(node, state)) {
    defineDataProperty(result, "$truncated", true);
  }

  return result;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function decodeMapEntry(entry: unknown, limits: DecodeLimits) {
  if (!Array.isArray(entry) || types.isProxy(entry)) {
    throw malformed();
  }

  const length = arrayLength(entry, limits);

  if (length !== 2) {
    throw malformed();
  }

  const key = readField(entry, 0);
  const value = readField(entry, 1);

  if (!key.found || !value.found) {
    throw malformed();
  }

  return { key: key.value, value: value.value };
}

function decodeMap(
  node: SerializedNode,
  state: DecodeState,
  depth: number,
  limits: DecodeLimits
) {
  const entries = optionalArray(node, "entries", limits);
  const result = new Map<DecodedValue, DecodedValue>();
  const length = arrayLength(entries, limits);

  for (let index = 0; index < length; index++) {
    const field = readField(entries, index);

    if (!field.found) {
      throw malformed();
    }

    const entry = decodeMapEntry(field.value, limits);

    result.set(
      decodeNode(entry.key, state, depth + 1, limits),
      decodeNode(entry.value, state, depth + 1, limits)
    );
  }

  return result;
}

function decodeSet(
  node: SerializedNode,
  state: DecodeState,
  depth: number,
  limits: DecodeLimits
) {
  const items = optionalArray(node, "items", limits);
  const values: DecodedValue[] = [];
  const length = arrayLength(items, limits);

  for (let index = 0; index < length; index++) {
    const field = readField(items, index);

    if (!field.found) {
      throw malformed();
    }

    values.push(decodeNode(field.value, state, depth + 1, limits));
  }

  return new Set(values);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest protocol data is parsed here
function typedNumber(value: unknown, limits: DecodeLimits) {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    if (value.length > limits.maxStringLength) {
      throw malformed();
    }

    return Number(value);
  }

  throw malformed();
}

function decodeTyped(
  node: SerializedNode,
  state: DecodeState,
  limits: DecodeLimits
) {
  const ctor = readStringField(node, "ctor", null, state, limits);
  const itemTypeField = readField(node, "itemType");
  let itemType: "bigint" | null = null;

  if (itemTypeField.found) {
    if (itemTypeField.value !== "bigint") {
      throw malformed();
    }

    itemType = "bigint";
  }

  const bigintCtor = ctor === "BigInt64Array" || ctor === "BigUint64Array";

  // BigInt typed-array elements must arrive as decimal strings with the
  // explicit marker; numeric items silently lose precision past 2^53.
  if (bigintCtor && itemType !== "bigint") {
    throw malformed();
  }

  if (itemType === "bigint" && TYPED_ARRAY_FACTORIES.has(ctor)) {
    throw malformed();
  }

  const items = optionalArray(node, "items", limits);
  const length = arrayLength(items, limits);

  if (itemType === "bigint") {
    return decodeBigIntTyped(ctor, items, length, state, limits);
  }

  const values: number[] = [];

  for (let index = 0; index < length; index++) {
    const field = readField(items, index);

    if (!field.found) {
      throw malformed();
    }

    consumeDecodedNode(state);
    values.push(typedNumber(field.value, limits));
  }

  const factory = TYPED_ARRAY_FACTORIES.get(ctor);

  if (!factory) {
    return { $type: "typed", ctor, items: values };
  }

  try {
    return factory(values);
  } catch {
    return { $type: "typed", ctor, items: values };
  }
}

function decodeBigIntTyped(
  ctor: string,
  items: readonly unknown[],
  length: number,
  state: DecodeState,
  limits: DecodeLimits
) {
  const values: bigint[] = [];

  for (let index = 0; index < length; index++) {
    const field = readField(items, index);

    if (
      !field.found ||
      typeof field.value !== "string" ||
      field.value.length > limits.maxStringLength ||
      !BIGINT_ELEMENT_PATTERN.test(field.value)
    ) {
      throw malformed();
    }

    consumeDecodedNode(state);

    let parsed: bigint;

    try {
      parsed = BigInt(field.value);
    } catch {
      throw malformed();
    }

    if (
      (ctor === "BigInt64Array" &&
        (parsed < MIN_INT64 || parsed > MAX_INT64)) ||
      (ctor === "BigUint64Array" && (parsed < 0n || parsed > MAX_UINT64))
    ) {
      throw malformed();
    }

    values.push(parsed);
  }

  if (ctor === "BigInt64Array") {
    return new BigInt64Array(values);
  }

  if (ctor === "BigUint64Array") {
    return new BigUint64Array(values);
  }

  return { $type: "typed", ctor, items: values };
}

function decodeAccessor(
  node: SerializedNode,
  state: DecodeState,
  limits: DecodeLimits
) {
  const accessor: DecodedRecord = {
    $type: "accessor",
    get: readBooleanField(node, "get", false),
    set: readBooleanField(node, "set", false),
  };
  const enumerable = readField(node, "enumerable");

  if (enumerable.found) {
    if (typeof enumerable.value !== "boolean") {
      throw malformed();
    }

    accessor.enumerable = enumerable.value;
  }

  const configurable = readField(node, "configurable");

  if (configurable.found) {
    if (typeof configurable.value !== "boolean") {
      throw malformed();
    }

    accessor.configurable = configurable.value;
  }

  const getterName = readField(node, "getterName");

  if (getterName.found) {
    if (typeof getterName.value !== "string") {
      throw malformed();
    }

    accessor.getterName = boundString(getterName.value, state, limits);
    accessor.getterLength = readNumberField(node, "getterLength", null, true);
  }

  const setterName = readField(node, "setterName");

  if (setterName.found) {
    if (typeof setterName.value !== "string") {
      throw malformed();
    }

    accessor.setterName = boundString(setterName.value, state, limits);
    accessor.setterLength = readNumberField(node, "setterLength", null, true);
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

const DESCRIBE_TRUNCATED_MARKER = "<truncated>";

const DESCRIBE_BUDGET_EXCEEDED = Symbol("describeBudgetExceeded");

function createJsonReplacer(
  maxStringLength: number,
  limits: ReturnType<typeof resolveLimits>
) {
  let nodes = 0;
  let stringChars = 0;
  let bytes = 0;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON replacer receives arbitrary decoded values
  return function replaceValue(key: string, item: unknown) {
    stringChars += key.length;
    bytes += key.length * 2;

    if (typeof item === "string") {
      stringChars += item.length;
      bytes += item.length * 2;
    }

    if (typeof item === "bigint") {
      return formatBoundedBigInt(item, maxStringLength, "n");
    }

    if (item !== null && typeof item === "object") {
      nodes += 1;
      bytes += DECODE_NODE_BYTES;
      const width = Array.isArray(item)
        ? item.length
        : Object.keys(item).length;

      if (width > limits.maxResultEntries) {
        throw DESCRIBE_BUDGET_EXCEEDED;
      }
    }

    if (
      nodes > limits.maxNodes ||
      stringChars > limits.maxStringChars ||
      bytes > limits.maxBytes
    ) {
      throw DESCRIBE_BUDGET_EXCEEDED;
    }

    return item;
  };
}

/** 把序列化结果转成稳定的可比较 JSON。 */
export function describeValue(
  value: DecodedValue,
  limits: Partial<DecodeLimits> = {}
) {
  let resolved: ReturnType<typeof resolveLimits>;

  try {
    resolved = resolveLimits(limits);
  } catch {
    return DESCRIBE_TRUNCATED_MARKER;
  }

  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "bigint") {
    return formatBoundedBigInt(value, resolved.maxStringLength, "n");
  }

  if (typeof value === "symbol") {
    return boundText(
      `Symbol(${value.description ?? ""})`,
      resolved.maxStringLength
    ).text;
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
    return Number.isNaN(value.getTime())
      ? "Date(Invalid)"
      : `Date(${value.toISOString()})`;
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
    const serialized = JSON.stringify(
      value,
      createJsonReplacer(resolved.maxStringLength, resolved)
    );

    return serialized ?? safeFallback(value, resolved.maxStringLength);
  } catch (error) {
    return error === DESCRIBE_BUDGET_EXCEEDED
      ? DESCRIBE_TRUNCATED_MARKER
      : safeFallback(value, resolved.maxStringLength);
  }
}

function safeFallback(value: DecodedValue, maxStringLength: number) {
  if (Array.isArray(value)) {
    return `Array(${value.length})`;
  }

  if (value !== null && typeof value === "object") {
    const descriptor = Object.getOwnPropertyDescriptor(value, "$type");
    const tag =
      descriptor && "value" in descriptor ? descriptor.value : undefined;

    return typeof tag === "string" ? `{ $type: "${tag}" }` : "[object Object]";
  }

  if (typeof value === "bigint") {
    return formatBoundedBigInt(value, maxStringLength, "n");
  }

  return boundText(String(value), maxStringLength).text;
}
