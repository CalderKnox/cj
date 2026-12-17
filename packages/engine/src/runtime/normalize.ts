import { types } from "node:util";

import { DEFAULT_LIMITS } from "./limits.js";
import { decodeSerializedNode } from "./serialize.js";

/** Normalized timer-drain result. */
export interface DrainPayload {
  fired: number;
  truncated: boolean;
  pending: number;
}

/** Optional requested callback budget for drain payload normalization. */
export interface DrainBounds {
  readonly maxCallbacks?: number;
}

/** Normalized log entry. */
export interface LogEntry {
  level: string;
  text: string;
}

/** Normalized log-drain result. */
export interface LogPayload {
  entries: LogEntry[];
  dropped: number;
}

/** Resource limits applied while normalizing guest bridge payloads. */
export interface NormalizeLimits {
  readonly maxResultDepth: number;
  readonly maxResultEntries: number;
  readonly maxStringLength: number;
  readonly maxLogEntries: number;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
function isRecordValue(value: unknown): value is object {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !types.isProxy(value)
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
function readOwn(target: unknown, key: string) {
  if (typeof target !== "object" || target === null || types.isProxy(target)) {
    return { safe: false, found: false, value: undefined };
  }

  let descriptor: PropertyDescriptor | undefined;

  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return { safe: false, found: false, value: undefined };
  }

  if (!descriptor) {
    return { safe: true, found: false, value: undefined };
  }

  if (!("value" in descriptor)) {
    return { safe: false, found: false, value: undefined };
  }

  return { safe: true, found: true, value: descriptor.value };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
function readOwnIndex(target: unknown, index: number) {
  if (typeof target !== "object" || target === null || types.isProxy(target)) {
    return { safe: false, found: false, value: undefined };
  }

  let descriptor: PropertyDescriptor | undefined;

  try {
    descriptor = Object.getOwnPropertyDescriptor(target, String(index));
  } catch {
    return { safe: false, found: false, value: undefined };
  }

  if (!descriptor) {
    return { safe: true, found: false, value: undefined };
  }

  if (!("value" in descriptor)) {
    return { safe: false, found: false, value: undefined };
  }

  return { safe: true, found: true, value: descriptor.value };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
function arrayLengthOf(value: unknown) {
  if (!Array.isArray(value) || types.isProxy(value)) {
    return { safe: false, length: 0 };
  }

  const lengthField = readOwn(value, "length");

  if (
    !lengthField.safe ||
    !lengthField.found ||
    typeof lengthField.value !== "number" ||
    !Number.isInteger(lengthField.value) ||
    lengthField.value < 0
  ) {
    return { safe: false, length: 0 };
  }

  return { safe: true, length: lengthField.value };
}

function resolveLimits(limits: Partial<NormalizeLimits> = {}) {
  return {
    maxResultDepth: toLimit(
      limits.maxResultDepth,
      DEFAULT_LIMITS.maxResultDepth
    ),
    maxResultEntries: toLimit(
      limits.maxResultEntries,
      DEFAULT_LIMITS.maxResultEntries
    ),
    maxStringLength: toLimit(
      limits.maxStringLength,
      DEFAULT_LIMITS.maxStringLength
    ),
    maxLogEntries: toLimit(limits.maxLogEntries, DEFAULT_LIMITS.maxLogEntries),
  };
}

function toLimit(value: number | undefined, fallback: number) {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }

  return Math.max(0, Math.floor(value));
}

/** Upper bound accepted for guest-reported drain counters. */
export const MAX_DRAIN_COUNT = 1_000_000;

function drainFallback() {
  return { fired: 0, truncated: true, pending: 0 };
}

function resolveDrainLimit(bounds: number | DrainBounds | undefined) {
  let maxCallbacks: unknown;

  if (bounds === undefined) {
    maxCallbacks = undefined;
  } else if (typeof bounds === "number") {
    maxCallbacks = bounds;
  } else if (typeof bounds === "object" && bounds !== null) {
    const field = readOwn(bounds, "maxCallbacks");

    if (!field.safe) {
      return null;
    }

    maxCallbacks = field.found ? field.value : undefined;
  } else {
    return null;
  }

  if (maxCallbacks === undefined) {
    return MAX_DRAIN_COUNT;
  }

  if (
    typeof maxCallbacks !== "number" ||
    !Number.isSafeInteger(maxCallbacks) ||
    maxCallbacks < 0
  ) {
    return null;
  }

  return Math.min(maxCallbacks, MAX_DRAIN_COUNT);
}

function logFallback() {
  return { entries: [], dropped: 1 };
}

/** 把 guest 的定时器排空结果收敛为固定形状。 */
export function normalizeDrainPayload(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
  payload: unknown,
  bounds?: number | DrainBounds
) {
  try {
    if (!isRecordValue(payload)) {
      return drainFallback();
    }

    const firedLimit = resolveDrainLimit(bounds);

    if (firedLimit === null) {
      return drainFallback();
    }

    const truncated = readOwn(payload, "truncated");
    const fired = readOwn(payload, "fired");
    const pending = readOwn(payload, "pending");

    if (
      !truncated.safe ||
      !truncated.found ||
      typeof truncated.value !== "boolean" ||
      !fired.safe ||
      !fired.found ||
      typeof fired.value !== "number" ||
      !Number.isSafeInteger(fired.value) ||
      fired.value < 0 ||
      !pending.safe ||
      !pending.found ||
      typeof pending.value !== "number" ||
      !Number.isSafeInteger(pending.value) ||
      pending.value < 0
    ) {
      return drainFallback();
    }

    let nextTruncated = truncated.value;
    let nextFired = fired.value;
    let nextPending = pending.value;

    if (nextFired > firedLimit) {
      nextFired = firedLimit;
      nextTruncated = true;
    }

    if (nextPending > MAX_DRAIN_COUNT) {
      nextPending = MAX_DRAIN_COUNT;
      nextTruncated = true;
    }

    return {
      fired: nextFired,
      truncated: nextTruncated,
      pending: nextPending,
    };
  } catch {
    return drainFallback();
  }
}

function boundLogText(value: string, maxStringLength: number) {
  if (value.length <= maxStringLength) {
    return value;
  }

  if (maxStringLength <= 0) {
    return "";
  }

  return `${value.slice(0, maxStringLength - 1)}…`;
}

/** 把 guest 的日志排空结果收敛为固定形状。 */
export function normalizeLogs(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
  payload: unknown,
  limits: Partial<NormalizeLimits> = {}
) {
  const resolved = resolveLimits(limits);

  try {
    if (!isRecordValue(payload)) {
      return logFallback();
    }

    const entriesField = readOwn(payload, "entries");
    const droppedField = readOwn(payload, "dropped");

    if (
      !entriesField.safe ||
      !entriesField.found ||
      !Array.isArray(entriesField.value) ||
      types.isProxy(entriesField.value) ||
      !droppedField.safe ||
      !droppedField.found ||
      typeof droppedField.value !== "number" ||
      !Number.isFinite(droppedField.value) ||
      droppedField.value < 0
    ) {
      return logFallback();
    }

    const lengthInfo = arrayLengthOf(entriesField.value);

    if (!lengthInfo.safe) {
      return logFallback();
    }

    let dropped = Math.floor(droppedField.value);
    const count = Math.min(lengthInfo.length, resolved.maxLogEntries);
    const extraDropped = lengthInfo.length - count;
    dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + extraDropped);
    const entries: LogEntry[] = [];

    for (let index = 0; index < count; index++) {
      const entryField = readOwnIndex(entriesField.value, index);

      if (
        !entryField.safe ||
        !entryField.found ||
        !isRecordValue(entryField.value)
      ) {
        dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + 1);
        continue;
      }

      const levelField = readOwn(entryField.value, "level");
      const textField = readOwn(entryField.value, "text");

      if (
        !levelField.safe ||
        !levelField.found ||
        typeof levelField.value !== "string" ||
        !textField.safe ||
        !textField.found ||
        typeof textField.value !== "string"
      ) {
        dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + 1);
        continue;
      }

      entries.push({
        level: boundLogText(levelField.value, resolved.maxStringLength),
        text: boundLogText(textField.value, resolved.maxStringLength),
      });
    }

    return { entries, dropped };
  } catch {
    return logFallback();
  }
}

const INVALID_RESULT = Object.freeze({
  value: undefined,
  truncated: true,
});

/** 在两个运行时中按相同顺序解码序列化树与截断标记。 */
export function normalizeResultPayload(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge payloads are parsed here
  payload: unknown,
  limits: Partial<NormalizeLimits> = {}
) {
  try {
    if (!isRecordValue(payload)) {
      return INVALID_RESULT;
    }

    const truncated = readOwn(payload, "truncated");

    if (
      !truncated.safe ||
      !truncated.found ||
      typeof truncated.value !== "boolean"
    ) {
      return INVALID_RESULT;
    }

    const node = readOwn(payload, "node");

    if (!node.safe || !node.found) {
      return INVALID_RESULT;
    }

    const decoded = decodeSerializedNode(node.value, resolveLimits(limits));

    return {
      value: decoded.value,
      truncated: truncated.value || decoded.truncated,
    };
  } catch {
    return INVALID_RESULT;
  }
}
