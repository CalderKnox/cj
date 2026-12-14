import { decodeValue } from "./serialize.js";

/** Normalized timer-drain result. */
export interface DrainPayload {
  fired: number;
  truncated: boolean;
  pending: number;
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

/** Runtime guard for guest data crossing the WASM bridge. */
function isObject<T>(value: T): value is T & object {
  return Boolean(value) && typeof value === "object";
}

/** 把 guest 的定时器排空结果收敛为固定形状。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge data is parsed here
export function normalizeDrainPayload(payload: unknown) {
  if (!isObject(payload)) {
    const fallback: DrainPayload = { fired: 0, truncated: true, pending: 0 };

    return fallback;
  }

  const normalized: DrainPayload = {
    fired: Math.max(0, Math.floor(Number(Reflect.get(payload, "fired")) || 0)),
    truncated: Boolean(Reflect.get(payload, "truncated")),
    pending: Math.max(
      0,
      Math.floor(Number(Reflect.get(payload, "pending")) || 0)
    ),
  };

  return normalized;
}

/** 把 guest 的日志排空结果收敛为固定形状。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge data is parsed here
export function normalizeLogs(payload: unknown) {
  if (!isObject(payload)) {
    const empty: LogPayload = { entries: [], dropped: 0 };

    return empty;
  }

  const rawEntries = Reflect.get(payload, "entries");

  if (!Array.isArray(rawEntries)) {
    const empty: LogPayload = { entries: [], dropped: 0 };

    return empty;
  }

  const entries: LogEntry[] = [];

  for (const entry of rawEntries) {
    if (!isObject(entry)) {
      continue;
    }

    // SAFETY: isObject() established the non-null object shape above; optional
    // fields are still read through the guest bridge and normalized with String().
    entries.push({
      level: String(Reflect.get(entry, "level")),
      text: String(Reflect.get(entry, "text")),
    });
  }

  const normalized: LogPayload = {
    entries,
    dropped: Number(Reflect.get(payload, "dropped")) || 0,
  };

  return normalized;
}

const INVALID_RESULT = Object.freeze({
  value: undefined,
  truncated: true,
});

function isSerializedNode(value: unknown): value is object {
  return (
    isObject(value) &&
    !Array.isArray(value) &&
    typeof Reflect.get(value, "type") === "string"
  );
}

/** 在两个运行时中按相同顺序解码序列化树与截断标记。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guest bridge data is parsed here
export function normalizeResultPayload(payload: unknown) {
  try {
    if (!isObject(payload) || Array.isArray(payload)) {
      return INVALID_RESULT;
    }

    const truncated = Reflect.get(payload, "truncated");

    if (typeof truncated !== "boolean") {
      return INVALID_RESULT;
    }

    const node = Reflect.get(payload, "node");

    if (!isSerializedNode(node)) {
      return INVALID_RESULT;
    }

    return { value: decodeValue(node), truncated };
  } catch {
    return INVALID_RESULT;
  }
}
