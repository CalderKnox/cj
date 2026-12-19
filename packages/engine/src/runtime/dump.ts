import type { JSValueHandle } from "quickjs-wasi";

import { DEFAULT_LIMITS } from "./limits.js";
import type { RuntimeLimits } from "./limits.js";
import { safeAdd, safeMultiply } from "./serialize-limits.js";

interface DumpLimits {
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxNodes: number;
  readonly maxStringLength: number;
}

interface DumpState {
  readonly seen: Set<number>;
  readonly activeHandles: Set<JSValueHandle>;
  readonly ownKeys: JSValueHandle | null;
  nodes: number;
}

interface DumpRecord {
  [key: string]: DumpValue;
}

type DumpValue =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined
  | DumpRecord
  | DumpValue[];

type DumpHandler = (
  handle: JSValueHandle,
  state: DumpState,
  depth: number,
  limits: DumpLimits
) => DumpValue;

type OwnDescriptor = NonNullable<
  ReturnType<JSValueHandle["getOwnPropertyDescriptor"]>
>;

const MAX_DUMP_NODES_HARD = 16_777_216;
const MAX_DUMP_DEPTH = 512;
const MAX_DUMP_ENTRIES = 1_000_000;
const MIN_PROTOCOL_RECORD_KEYS = 16;

// Engine-owned protocol field names and fixed node literals are structural,
// not guest data. Exempting them keeps QuickJS dumping equivalent to the vm
// decoder when maxStringLength is smaller than a field name or a node kind;
// guest strings are still bounded by the string branch below.
const PROTOCOL_KEYS = new Set([
  "node",
  "truncated",
  "type",
  "value",
  "items",
  "entries",
  "description",
  "name",
  "message",
  "length",
  "reason",
  "tag",
  "get",
  "set",
  "enumerable",
  "configurable",
  "writable",
  "getterName",
  "getterLength",
  "setterName",
  "setterLength",
  "stack",
  "source",
  "flags",
  "ctor",
  "itemType",
  "fired",
  "pending",
  "dropped",
  "level",
  "text",
]);

const PROTOCOL_LITERALS = new Set([
  "undefined",
  "null",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
  "array",
  "object",
  "date",
  "regexp",
  "error",
  "map",
  "set",
  "typed",
  "accessor",
  "property",
  "opaque",
  "truncated",
  "hole",
  "depth",
  "cycle",
  "entries",
  "Throwing",
  "Unreadable",
  "NaN",
  "Infinity",
  "-Infinity",
  "-0",
  "<bigint>",
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "trace",
  "dir",
  "table",
  "group",
]);

function clampDumpLimit(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- limits may cross an untrusted boundary
  value: unknown,
  fallback: number,
  maximum: number
) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }

  if (value <= 0) {
    return 0;
  }

  const floored = Math.floor(value);

  return Number.isSafeInteger(floored) ? Math.min(floored, maximum) : maximum;
}

function dumpLimitsOf(limits: RuntimeLimits) {
  const maxResultDepth = clampDumpLimit(
    limits.maxResultDepth,
    DEFAULT_LIMITS.maxResultDepth,
    Number.MAX_SAFE_INTEGER
  );
  const maxEntries = Math.max(
    clampDumpLimit(
      limits.maxResultEntries,
      DEFAULT_LIMITS.maxResultEntries,
      MAX_DUMP_ENTRIES
    ),
    clampDumpLimit(
      limits.maxLogEntries,
      DEFAULT_LIMITS.maxLogEntries,
      MAX_DUMP_ENTRIES
    ),
    MIN_PROTOCOL_RECORD_KEYS
  );
  const maxStringLength = clampDumpLimit(
    limits.maxStringLength,
    DEFAULT_LIMITS.maxStringLength,
    Number.MAX_SAFE_INTEGER
  );
  const memoryLimit = clampDumpLimit(
    limits.memoryLimitBytes,
    DEFAULT_LIMITS.memoryLimitBytes,
    Number.MAX_SAFE_INTEGER
  );
  // Scale the traversal budget with the caller's explicit host budgets so
  // relaxed limits do not false-truncate a valid large payload, while keeping
  // default limits bounded to their memory/entry-derived allowance.
  const memoryBound = Math.ceil(memoryLimit / 32);
  const depthProduct = safeAdd(safeMultiply(maxResultDepth, 4), 8);
  const derivedDepth = Math.max(1, depthProduct);
  const entryBound = safeMultiply(
    maxEntries,
    safeAdd(Math.min(maxResultDepth, MAX_DUMP_DEPTH), 1)
  );
  const derivedNodes = Math.max(memoryBound, entryBound);
  const maxNodes = Math.max(1, Math.min(derivedNodes, MAX_DUMP_NODES_HARD));

  return {
    // Object entries add an entry tuple and may wrap each value in a property
    // descriptor node, so one guest depth level can add four protocol levels.
    maxDepth: Math.min(MAX_DUMP_DEPTH, derivedDepth),
    // Protocol records (e.g. non-default accessor descriptors) carry up to
    // nine fields even when the caller's entry limit is smaller.
    maxEntries,
    maxNodes,
    maxStringLength,
  };
}

function consumeDumpNode(state: DumpState, limits: DumpLimits) {
  state.nodes += 1;

  if (state.nodes > limits.maxNodes) {
    throw new Error("guest dump too large");
  }
}

function disposeHandle(handle: JSValueHandle | undefined) {
  if (!handle || handle.disposed) {
    return;
  }

  try {
    handle.dispose();
  } catch (error) {
    void error;
  }
}

function disposeDescriptor(descriptor: OwnDescriptor) {
  disposeHandle(descriptor.value);
  disposeHandle(descriptor.get);
  disposeHandle(descriptor.set);
}

function readOwnDescriptor(handle: JSValueHandle, key: string) {
  try {
    return handle.getOwnPropertyDescriptor(key);
  } catch (error) {
    void error;

    return null;
  }
}

function readDumpLength(handle: JSValueHandle, limits: DumpLimits) {
  const descriptor = readOwnDescriptor(handle, "length");

  if (!descriptor) {
    return null;
  }

  let length: number | null = null;

  try {
    const value = descriptor.value;

    if (value && value.isNumber) {
      const candidate = value.toNumber();

      if (
        Number.isSafeInteger(candidate) &&
        candidate >= 0 &&
        candidate <= limits.maxEntries
      ) {
        length = candidate;
      }
    }
  } catch (error) {
    void error;
  }

  disposeDescriptor(descriptor);

  return length;
}

// oxlint-disable-next-line sonarjs/no-inconsistent-returns -- undefined is a valid guest value
const dumpHandle: DumpHandler = (handle, state, depth, limits) => {
  if (handle.disposed) {
    throw new Error("disposed dump handle");
  }

  consumeDumpNode(state, limits);

  if (handle.isUndefined) {
    return;
  }

  if (handle.isNull) {
    return null;
  }

  if (handle.isBool) {
    return handle.toBoolean();
  }

  if (handle.isNumber) {
    return handle.toNumber();
  }

  if (handle.isString) {
    const value = handle.toString();

    if (
      value.length > limits.maxStringLength &&
      !PROTOCOL_LITERALS.has(value)
    ) {
      throw new Error("guest dump string too long");
    }

    return value;
  }

  if (handle.isBigInt) {
    return handle.toBigInt();
  }

  if (
    handle.isProxy ||
    handle.isFunction ||
    handle.isSymbol ||
    !handle.isObject ||
    depth > limits.maxDepth
  ) {
    throw new Error("unsupported guest dump value");
  }

  const identity = handle.identity;
  const hasIdentity =
    typeof identity === "number" &&
    Number.isSafeInteger(identity) &&
    identity !== 0;

  if (hasIdentity && state.seen.has(identity)) {
    throw new Error("cyclic guest dump");
  }

  if (state.activeHandles.has(handle)) {
    throw new Error("cyclic guest dump");
  }

  if (hasIdentity) {
    state.seen.add(identity);
  }

  state.activeHandles.add(handle);

  try {
    if (handle.isArray) {
      return dumpArrayHandle(handle, state, depth, limits);
    }

    if (handle.className !== "Object") {
      throw new Error("unsupported guest dump value");
    }

    return dumpObjectHandle(handle, state, depth, limits);
  } finally {
    if (hasIdentity) {
      state.seen.delete(identity);
    }

    state.activeHandles.delete(handle);
  }
};

function dumpArrayHandle(
  handle: JSValueHandle,
  state: DumpState,
  depth: number,
  limits: DumpLimits
) {
  const length = readDumpLength(handle, limits);

  if (length === null) {
    throw new Error("malformed guest dump array");
  }

  const result: DumpValue[] = [];

  for (let index = 0; index < length; index++) {
    const descriptor = readOwnDescriptor(handle, String(index));

    if (!descriptor) {
      consumeDumpNode(state, limits);
      result.push(undefined);
      continue;
    }

    try {
      if (!descriptor.value) {
        throw new Error("unsafe guest dump array element");
      }

      result.push(dumpHandle(descriptor.value, state, depth + 1, limits));
    } finally {
      disposeDescriptor(descriptor);
    }
  }

  return result;
}

/**
 * Read own string keys through the captured guest enumeration intrinsic.
 *
 * The library's host-side `getOwnPropertyNames()` returns a guest array that
 * it populates with `[[Set]]`; an indexed accessor on `Array.prototype` can
 * therefore suppress entries. The captured guest intrinsic creates a normal
 * own-element array, which we then read with own-descriptor lookups only.
 */
function readGuestOwnKeys(
  target: JSValueHandle,
  ownKeys: JSValueHandle,
  limits: DumpLimits
) {
  if (target.disposed) {
    throw new Error("disposed dump handle");
  }

  const vm = target.vm;
  const keysHandle = vm.callFunction(ownKeys, vm.undefined, target);

  try {
    if (keysHandle.disposed || keysHandle.isProxy || !keysHandle.isArray) {
      throw new Error("malformed guest dump keys");
    }

    const lengthDescriptor = readOwnDescriptor(keysHandle, "length");
    let length = -1;

    if (lengthDescriptor) {
      try {
        const value = lengthDescriptor.value;

        if (value && value.isNumber) {
          length = value.toNumber();
        }
      } finally {
        disposeDescriptor(lengthDescriptor);
      }
    }

    if (!Number.isSafeInteger(length) || length < 0) {
      throw new Error("malformed guest dump keys");
    }

    if (length > limits.maxEntries) {
      throw new Error("guest dump object too wide");
    }

    const keys: string[] = [];

    for (let index = 0; index < length; index++) {
      const descriptor = readOwnDescriptor(keysHandle, String(index));

      if (!descriptor) {
        throw new Error("unsafe guest dump key");
      }

      try {
        const value = descriptor.value;

        if (!value || !value.isString) {
          throw new Error("unsafe guest dump key");
        }

        keys.push(value.toString());
      } finally {
        disposeDescriptor(descriptor);
      }
    }

    return keys;
  } finally {
    disposeHandle(keysHandle);
  }
}

function dumpObjectHandle(
  handle: JSValueHandle,
  state: DumpState,
  depth: number,
  limits: DumpLimits
) {
  let keys: string[];

  try {
    keys = state.ownKeys
      ? readGuestOwnKeys(handle, state.ownKeys, limits)
      : handle.getOwnPropertyNames();
  } catch (error) {
    throw new Error("unreadable guest dump object", { cause: error });
  }

  if (!Array.isArray(keys) || keys.length > limits.maxEntries) {
    throw new Error("guest dump object too wide");
  }

  const result: DumpRecord = {};

  for (const key of keys) {
    if (typeof key !== "string") {
      throw new Error("invalid guest dump key");
    }

    if (key.length > limits.maxStringLength && !PROTOCOL_KEYS.has(key)) {
      throw new Error("guest dump key too long");
    }

    const descriptor = readOwnDescriptor(handle, key);

    if (!descriptor) {
      throw new Error("unsafe guest dump object property");
    }

    try {
      if (!descriptor.value) {
        throw new Error("unsafe guest dump object property");
      }

      const value = dumpHandle(descriptor.value, state, depth + 1, limits);

      Object.defineProperty(result, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } finally {
      disposeDescriptor(descriptor);
    }
  }

  return result;
}

/**
 * Descriptor-safe dump of the guest serialization/bridge protocol tree.
 * Never invokes guest getters, Proxy traps, or prototype lookups; returns null
 * fail-closed on unsupported values or malformed structures.
 */
export function safeDump(
  handle: JSValueHandle,
  limits: RuntimeLimits,
  ownKeys: JSValueHandle | null = null
) {
  try {
    return dumpHandle(
      handle,
      {
        seen: new Set(),
        activeHandles: new Set(),
        ownKeys,
        nodes: 0,
      },
      0,
      dumpLimitsOf(limits)
    );
  } catch (error) {
    void error;

    return null;
  }
}
