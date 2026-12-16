import type { JSValueHandle } from "quickjs-wasi";

import type { RuntimeLimits } from "./limits.js";

interface DumpLimits {
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxNodes: number;
}

interface DumpState {
  readonly seen: Set<number>;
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

const MAX_DUMP_NODES = 1_000_000;
const MIN_PROTOCOL_RECORD_KEYS = 16;

function dumpLimitsOf(limits: RuntimeLimits) {
  const maxEntries = Math.max(
    limits.maxResultEntries,
    limits.maxLogEntries,
    MIN_PROTOCOL_RECORD_KEYS
  );
  // Scale the traversal budget with the caller's explicit host budgets so
  // relaxed limits do not false-truncate a valid large payload, while keeping
  // the fixed floor for default limits.
  const memoryBound = Math.ceil(limits.memoryLimitBytes / 32);
  const entryBound = maxEntries * (limits.maxResultDepth + 1);
  const derivedNodes = Math.max(memoryBound, entryBound);
  const maxNodes = Number.isFinite(derivedNodes)
    ? Math.max(
        MAX_DUMP_NODES,
        Math.min(Math.floor(derivedNodes), Number.MAX_SAFE_INTEGER)
      )
    : MAX_DUMP_NODES;

  return {
    // Object entries add an entry tuple and may wrap each value in a property
    // descriptor node, so one guest depth level can add four protocol levels.
    maxDepth: limits.maxResultDepth * 4 + 8,
    // Protocol records (e.g. non-default accessor descriptors) carry up to
    // nine fields even when the caller's entry limit is smaller.
    maxEntries,
    maxNodes,
  };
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
        Number.isInteger(candidate) &&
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
    return handle.toString();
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

  state.nodes += 1;

  if (state.nodes > limits.maxNodes) {
    throw new Error("guest dump too large");
  }

  const identity = handle.identity;

  if (identity !== 0) {
    if (state.seen.has(identity)) {
      throw new Error("cyclic guest dump");
    }

    state.seen.add(identity);
  }

  try {
    if (handle.isArray) {
      return dumpArrayHandle(handle, state, depth, limits);
    }

    if (handle.className !== "Object") {
      throw new Error("unsupported guest dump value");
    }

    return dumpObjectHandle(handle, state, depth, limits);
  } finally {
    if (identity !== 0) {
      state.seen.delete(identity);
    }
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
      throw new Error("unsafe guest dump array element");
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

function dumpObjectHandle(
  handle: JSValueHandle,
  state: DumpState,
  depth: number,
  limits: DumpLimits
) {
  let keys: string[];

  try {
    keys = handle.getOwnPropertyNames();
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
export function safeDump(handle: JSValueHandle, limits: RuntimeLimits) {
  try {
    return dumpHandle(
      handle,
      { seen: new Set(), nodes: 0 },
      0,
      dumpLimitsOf(limits)
    );
  } catch (error) {
    void error;

    return null;
  }
}
