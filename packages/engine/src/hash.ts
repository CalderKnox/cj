import { createHash } from "node:crypto";
import { types } from "node:util";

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

/**
 * 稳定 JSON 序列化：递归排序对象 key，并丢弃对象中的 undefined。
 *
 * 注意：与 `JSON.stringify` 一致，此函数会调用 `toJSON` 并读取普通属性
 * getter。不可信数据必须使用 `hashUntrustedJson` / `stableStringifyUntrusted`。
 */
export function stableStringify(value: JsonSerializable) {
  const serialized = JSON.stringify(sortDeep(value, "", new Set()));

  if (serialized === undefined) {
    throw new TypeError("value is not JSON-serializable");
  }

  return serialized;
}

/** 不可信数据哈希的显式资源预算。 */
export interface UntrustedHashLimits {
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxEntries: number;
  readonly maxStringLength: number;
}

/** 不可信数据哈希默认预算：有界且对普通证据足够。 */
export const DEFAULT_UNTRUSTED_HASH_LIMITS: Readonly<UntrustedHashLimits> =
  Object.freeze({
    maxDepth: 32,
    maxNodes: 100_000,
    maxEntries: 10_000,
    maxStringLength: 1_000_000,
  });

/** 不可信哈希失败原因码。 */
export type UntrustedHashErrorCode =
  | "accessor"
  | "callable"
  | "proxy"
  | "unsupported"
  | "cycle"
  | "depth"
  | "nodes"
  | "entries"
  | "string-length"
  | "key-length";

/** 不可信哈希失败的机器可读描述。 */
export interface UntrustedHashIssue {
  readonly code: UntrustedHashErrorCode;
  readonly message: string;
  readonly path: string;
}

/** 不可信哈希结果：成功返回序列化文本与 SHA-256，失败返回结构化错误。 */
export type UntrustedHashResult =
  | { readonly ok: true; readonly serialized: string; readonly hash: string }
  | { readonly ok: false; readonly error: UntrustedHashIssue };

/** 不可信哈希失败时由 `stableStringifyUntrusted` 抛出的错误。 */
export class UntrustedHashError extends Error {
  readonly code: UntrustedHashErrorCode;
  readonly path: string;

  /** 从结构化 issue 构造错误。 */
  constructor(issue: UntrustedHashIssue) {
    super(`${issue.message} at ${issue.path}`);
    this.name = "UntrustedHashError";
    this.code = issue.code;
    this.path = issue.path;
  }
}

interface UntrustedNormalizedObject {
  [key: string]: UntrustedNormalized;
}

const OMIT_UNTRUSTED = Symbol("cj.untrustedOmit");

type UntrustedNormalized =
  | string
  | number
  | boolean
  | null
  | UntrustedNormalized[]
  | UntrustedNormalizedObject
  | typeof OMIT_UNTRUSTED;

interface UntrustedState {
  readonly limits: UntrustedHashLimits;
  readonly stack: Set<object>;
  nodes: number;
  entries: number;
}

const UNTRUSTED_LIMIT_KEYS = Object.freeze([
  "maxDepth",
  "maxNodes",
  "maxEntries",
  "maxStringLength",
] as const);

const MAX_ERROR_PATH_LENGTH = 256;

function normalizeUntrustedLimits(input: Partial<UntrustedHashLimits> = {}) {
  for (const key of UNTRUSTED_LIMIT_KEYS) {
    const value = input[key];

    if (value === undefined) {
      continue;
    }

    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < 1 ||
      !Number.isSafeInteger(value)
    ) {
      throw new TypeError(`limits.${key} must be a positive safe integer`);
    }
  }

  return {
    maxDepth: input.maxDepth ?? DEFAULT_UNTRUSTED_HASH_LIMITS.maxDepth,
    maxNodes: input.maxNodes ?? DEFAULT_UNTRUSTED_HASH_LIMITS.maxNodes,
    maxEntries: input.maxEntries ?? DEFAULT_UNTRUSTED_HASH_LIMITS.maxEntries,
    maxStringLength:
      input.maxStringLength ?? DEFAULT_UNTRUSTED_HASH_LIMITS.maxStringLength,
  };
}

function untrustedFailure(
  code: UntrustedHashErrorCode,
  message: string,
  path: string
): never {
  throw new UntrustedHashError({ code, message, path });
}

function boundedPath(parent: string, segment: string) {
  const next = `${parent}${segment}`;

  return next.length > MAX_ERROR_PATH_LENGTH
    ? `${next.slice(0, MAX_ERROR_PATH_LENGTH - 1)}…`
    : next;
}

function propertyPath(parent: string, key: string) {
  const short = key.length > 64 ? `${key.slice(0, 64)}…` : key;

  return boundedPath(
    parent,
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(short)
      ? `.${short}`
      : `[${JSON.stringify(short)}]`
  );
}

function consumeUntrustedNode(state: UntrustedState, path: string) {
  state.nodes += 1;

  if (state.nodes > state.limits.maxNodes) {
    untrustedFailure("nodes", "untrusted hash node budget exceeded", path);
  }
}

function consumeUntrustedEntry(state: UntrustedState, path: string) {
  state.entries += 1;

  if (
    state.entries > state.limits.maxNodes ||
    state.entries > state.limits.maxEntries * Math.max(1, state.limits.maxDepth)
  ) {
    untrustedFailure("entries", "untrusted hash entry budget exceeded", path);
  }
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- called only with objects already narrowed by the untrusted walker
function readOwnDataDescriptor(target: object, key: string, path: string) {
  let descriptor: PropertyDescriptor | undefined;

  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    untrustedFailure("unsupported", "unable to read property descriptor", path);
  }

  if (descriptor && !("value" in descriptor)) {
    untrustedFailure("accessor", "accessor properties are not hashable", path);
  }

  return descriptor;
}

type UntrustedNormalizer = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted values are walked by their runtime types
  value: unknown,
  path: string,
  depth: number,
  state: UntrustedState
) => UntrustedNormalized;

// oxlint-disable-next-line sonarjs/no-inconsistent-returns -- all branches return a value or throw; Proxy/accessor checks follow the primitive switch
const normalizeUntrusted: UntrustedNormalizer = (value, path, depth, state) => {
  consumeUntrustedNode(state, path);

  if (depth > state.limits.maxDepth) {
    untrustedFailure("depth", "untrusted hash depth exceeded", path);
  }

  if (value === null) {
    return null;
  }

  switch (typeof value) {
    case "string": {
      if (value.length > state.limits.maxStringLength) {
        untrustedFailure(
          "string-length",
          "untrusted hash string length exceeded",
          path
        );
      }

      return value;
    }

    case "number": {
      if (!Number.isFinite(value)) {
        untrustedFailure(
          "unsupported",
          "untrusted hash only accepts finite numbers",
          path
        );
      }

      return Object.is(value, -0) ? 0 : value;
    }

    case "boolean": {
      return value;
    }

    case "undefined": {
      return OMIT_UNTRUSTED;
    }

    case "function": {
      return untrustedFailure(
        "callable",
        "callable values are not hashable as untrusted data",
        path
      );
    }

    case "symbol":
    case "bigint": {
      return untrustedFailure(
        "unsupported",
        `unsupported untrusted value type: ${typeof value}`,
        path
      );
    }

    default: {
      break;
    }
  }

  if (types.isProxy(value)) {
    untrustedFailure("proxy", "Proxy values are not hashable", path);
  }

  // SAFETY: primitives were handled by the switch above.
  const container = value as object;

  if (state.stack.has(container)) {
    untrustedFailure("cycle", "untrusted hash detected a cycle", path);
  }

  if (Array.isArray(container)) {
    return normalizeUntrustedArray(container, path, depth, state);
  }

  return normalizeUntrustedObject(container, path, depth, state);
};

function normalizeUntrustedArray(
  // oxlint-disable-next-line anti-slop/no-object-parameters -- narrowed to arrays by the untrusted walker
  value: unknown[],
  path: string,
  depth: number,
  state: UntrustedState
) {
  const prototype = Object.getPrototypeOf(value);

  if (prototype !== Array.prototype && prototype !== null) {
    untrustedFailure(
      "unsupported",
      "only plain arrays are hashable as untrusted data",
      path
    );
  }

  const lengthDescriptor = readOwnDataDescriptor(value, "length", path);
  const rawLength = lengthDescriptor?.value;

  if (
    typeof rawLength !== "number" ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0
  ) {
    untrustedFailure("unsupported", "array length is not a safe integer", path);
  }

  if (rawLength > state.limits.maxEntries) {
    untrustedFailure(
      "entries",
      "untrusted hash array entry limit exceeded",
      path
    );
  }

  state.stack.add(value);

  try {
    const result: UntrustedNormalized[] = [];

    for (let index = 0; index < rawLength; index++) {
      const entryPath = boundedPath(path, `[${index}]`);
      consumeUntrustedEntry(state, entryPath);
      const descriptor = readOwnDataDescriptor(value, String(index), entryPath);

      if (!descriptor) {
        result.push(null);
        continue;
      }

      if (typeof descriptor.value === "function") {
        untrustedFailure(
          "callable",
          "callable array entries are not hashable as untrusted data",
          entryPath
        );
      }

      const normalized = normalizeUntrusted(
        descriptor.value,
        entryPath,
        depth + 1,
        state
      );

      result.push(normalized === OMIT_UNTRUSTED ? null : normalized);
    }

    return result;
  } finally {
    state.stack.delete(value);
  }
}

function compareCodeUnits(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeUntrustedObject(
  // oxlint-disable-next-line anti-slop/no-object-parameters -- narrowed to objects by the untrusted walker
  value: object,
  path: string,
  depth: number,
  state: UntrustedState
) {
  const prototype = Object.getPrototypeOf(value);

  if (prototype !== Object.prototype && prototype !== null) {
    untrustedFailure(
      "unsupported",
      "only plain objects are hashable as untrusted data",
      path
    );
  }

  let names: string[];

  try {
    // JS 没有可提前截断的 own-property 枚举原语；先拿数组（不可避免分配），
    // 但先检查 maxEntries 再排序，避免对超限的大对象做 O(n log n) 排序。
    names = Object.getOwnPropertyNames(value);
  } catch {
    untrustedFailure("unsupported", "unable to enumerate object keys", path);
  }

  if (names.length > state.limits.maxEntries) {
    untrustedFailure(
      "entries",
      "untrusted hash object entry limit exceeded",
      path
    );
  }

  names.sort(compareCodeUnits);

  state.stack.add(value);

  try {
    const entries: [string, UntrustedNormalized][] = [];

    for (const key of names) {
      if (key.length > state.limits.maxStringLength) {
        untrustedFailure(
          "key-length",
          "untrusted hash key length exceeded",
          propertyPath(path, key)
        );
      }

      const entryPath = propertyPath(path, key);
      consumeUntrustedEntry(state, entryPath);
      const descriptor = readOwnDataDescriptor(value, key, entryPath);

      if (!descriptor) {
        continue;
      }

      if (typeof descriptor.value === "function") {
        untrustedFailure(
          "callable",
          "callable properties are not hashable as untrusted data",
          entryPath
        );
      }

      if (descriptor.enumerable !== true) {
        continue;
      }

      const normalized = normalizeUntrusted(
        descriptor.value,
        entryPath,
        depth + 1,
        state
      );

      if (normalized === OMIT_UNTRUSTED) {
        continue;
      }

      entries.push([key, normalized]);
    }

    return Object.fromEntries(entries);
  } finally {
    state.stack.delete(value);
  }
}

/**
 * 对不可信数据做确定性 JSON 序列化：不调用 `toJSON`、getter 或 Proxy
 * 陷阱，只读取自有数据描述符，并执行深度 / 节点 / 条目 / 字符串预算。
 * 任何违规都抛出带 `code` 与 `path` 的 `UntrustedHashError`。
 */
export function stableStringifyUntrusted(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted data is validated at this boundary
  value: unknown,
  limits: Partial<UntrustedHashLimits> = {}
) {
  const resolved = normalizeUntrustedLimits(limits);
  const state: UntrustedState = {
    limits: resolved,
    stack: new Set(),
    nodes: 0,
    entries: 0,
  };
  const normalized = normalizeUntrusted(value, "$", 0, state);

  if (normalized === OMIT_UNTRUSTED) {
    untrustedFailure("unsupported", "value is not JSON-serializable", "$");
  }

  const serialized = JSON.stringify(normalized);

  if (serialized === undefined) {
    untrustedFailure("unsupported", "value is not JSON-serializable", "$");
  }

  return serialized;
}

/**
 * 对不可信数据计算确定性 SHA-256；超限或遇到 getter / Proxy / 可调用
 * 行为时返回结构化失败而不是抛出。
 */
export function hashUntrustedJson(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- untrusted data is validated at this boundary
  value: unknown,
  limits: Partial<UntrustedHashLimits> = {}
) {
  try {
    const serialized = stableStringifyUntrusted(value, limits);

    return {
      ok: true as const,
      serialized,
      hash: sha256(serialized),
    };
  } catch (error) {
    if (error instanceof UntrustedHashError) {
      return {
        ok: false as const,
        error: { code: error.code, message: error.message, path: error.path },
      };
    }

    throw error;
  }
}

/** 计算 UTF-8 文本的 SHA-256。 */
export function sha256(text: string) {
  return createHash("sha256").update(String(text), "utf-8").digest("hex");
}

/** 计算 JSON-safe 数据的规范化 SHA-256（可信输入；不可信数据用 `hashUntrustedJson`）。 */
export function hashJson(value: JsonSerializable) {
  return sha256(stableStringify(value));
}
