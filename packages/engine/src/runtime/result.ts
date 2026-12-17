import { types } from "node:util";

import { DEFAULT_LIMITS, MAX_LIMIT_VALUES } from "./limits.js";

/** Primitive values that guest code can throw directly. */
export type ThrownPrimitive =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined;

interface ErrorLike {
  readonly name?: string;
  readonly message?: string;
  readonly code?: string;
}

/** Callable guest value with optional error fields. */
type CallableError = ((...args: never[]) => void) & ErrorLike;

/** Any value observed at the runtime throw boundary. */
export type ThrownValue =
  | ThrownPrimitive
  | ErrorLike
  | CallableError
  | readonly ThrownValue[];

/** Normalized thrown value used in runtime evidence. */
export interface ThrownDescription {
  name: string;
  message: string;
  code: string | null;
}

/** Failure options for engine-side refusal before guest execution. */
export interface FailureOptions {
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  sourceHash?: string | null;
  code?: string;
  maxStringLength?: number;
}

/** Stable sandbox failure result. */
export interface SandboxFailure {
  ok: false;
  value: undefined;
  truncated: boolean;
  logs: [];
  droppedLogs: 0;
  error: {
    name: string;
    message: string;
    code: string | null;
  };
  timedOut: boolean;
  durationMs: number;
  sourceHash: string | null;
}

const MAX_PROTOTYPE_WALK = 32;

const STACK_LINE_PATTERN = /^[ \t]*at(?:[ \t]|$)/;

const MAX_BIGINT_BITS = 65_536;
const MAX_BIGINT_THRESHOLD_CACHE = 8;
const BIGINT_TRUNCATED_MARKER = "<bigint>";

const bigintThresholds = new Map<number, bigint>();

function resolveTextLimit(maxStringLength: number | undefined) {
  if (
    typeof maxStringLength !== "number" ||
    !Number.isFinite(maxStringLength) ||
    maxStringLength < 0
  ) {
    return DEFAULT_LIMITS.maxStringLength;
  }

  return Math.min(
    Math.floor(maxStringLength),
    MAX_LIMIT_VALUES.maxStringLength
  );
}

/** Maximum decimal-conversion bit budget derived from the string limit. */
function bigintBitBudget(maxStringLength: number | undefined) {
  const digits = Math.max(1, resolveTextLimit(maxStringLength));
  const bitBudget = Math.floor((digits - 1) / Math.log10(2));

  return Math.max(1, Math.min(MAX_BIGINT_BITS, bitBudget));
}

/** Maximum bit length accepted when decoding a guest bigint string. */
export function maxBigIntBitsFor(maxStringLength: number | undefined) {
  return bigintBitBudget(maxStringLength);
}

function bigintThreshold(bits: number) {
  let threshold = bigintThresholds.get(bits);

  if (threshold !== undefined) {
    return threshold;
  }

  threshold = 1n << BigInt(bits);

  if (bigintThresholds.size >= MAX_BIGINT_THRESHOLD_CACHE) {
    bigintThresholds.clear();
  }

  bigintThresholds.set(bits, threshold);

  return threshold;
}

/** Format a bigint within a text budget without converting oversized limbs. */
export function boundBigIntText(
  value: bigint,
  maxStringLength: number | undefined,
  suffix = ""
) {
  const limit = resolveTextLimit(maxStringLength);
  const threshold = bigintThreshold(bigintBitBudget(limit));
  const tooLarge = value >= 0n ? value >= threshold : value <= -threshold;

  if (tooLarge) {
    return boundText(BIGINT_TRUNCATED_MARKER, limit);
  }

  try {
    return boundText(`${value}${suffix}`, limit);
  } catch {
    return boundText(BIGINT_TRUNCATED_MARKER, limit);
  }
}

/** Format a bigint bounded by the resolved runtime string limit. */
export function formatBoundedBigInt(
  value: bigint,
  maxStringLength: number | undefined,
  suffix = ""
) {
  return boundBigIntText(value, maxStringLength, suffix).text;
}

/** Marker used when a bigint exceeds the conversion budget. */
export const BIGINT_BUDGET_MARKER = BIGINT_TRUNCATED_MARKER;

function isObjectLike(value: unknown): value is object {
  return (
    value !== null && (typeof value === "object" || typeof value === "function")
  );
}

/**
 * Read a string property without invoking getters or Proxy traps.
 *
 * Traverses the prototype chain with own-property descriptors so native
 * errors (`name` on `Error.prototype`) stay observable while guest accessors
 * and prototype getters are never executed at the host boundary.
 */
// oxlint-disable-next-line anti-slop/no-object-parameters -- external guest values are parsed at this boundary
function lookupDataProperty(target: object, key: string) {
  if (types.isProxy(target)) {
    return { found: false, value: undefined };
  }

  let current: object | null = target;

  for (let depth = 0; current !== null && depth < MAX_PROTOTYPE_WALK; depth++) {
    let descriptor: PropertyDescriptor | undefined;

    try {
      descriptor = Object.getOwnPropertyDescriptor(current, key);
    } catch {
      return { found: false, value: undefined };
    }

    if (descriptor) {
      if (!("value" in descriptor)) {
        return { found: false, value: undefined };
      }

      return { found: true, value: descriptor.value };
    }

    let prototype: object | null;

    try {
      prototype = Object.getPrototypeOf(current);
    } catch {
      return { found: false, value: undefined };
    }

    if (prototype === null || types.isProxy(prototype)) {
      return { found: false, value: undefined };
    }

    current = prototype;
  }

  return { found: false, value: undefined };
}

/** Read an own data property string without invoking accessors. */
// oxlint-disable-next-line anti-slop/no-object-parameters -- external guest values are parsed at this boundary
function ownDataString(target: object, key: string) {
  if (types.isProxy(target)) {
    return null;
  }

  let descriptor: PropertyDescriptor | undefined;

  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return null;
  }

  if (!descriptor || !("value" in descriptor)) {
    return null;
  }

  return typeof descriptor.value === "string" ? descriptor.value : null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
function safeText(value: unknown, maxLength: number) {
  if (typeof value === "string") {
    return boundText(value, maxLength);
  }

  if (value === null || value === undefined) {
    return { text: "", truncated: false };
  }

  if (typeof value === "bigint") {
    return boundBigIntText(value, maxLength);
  }

  const kind = typeof value;

  if (kind === "number" || kind === "boolean" || kind === "symbol") {
    return boundText(String(value), maxLength);
  }

  if (!isObjectLike(value) || types.isProxy(value)) {
    return { text: "", truncated: false };
  }

  const nameLookup = lookupDataProperty(value, "name");
  const messageLookup = lookupDataProperty(value, "message");
  const rawName = typeof nameLookup.value === "string" ? nameLookup.value : "";
  const rawMessage =
    typeof messageLookup.value === "string" ? messageLookup.value : "";
  const name = boundText(rawName, maxLength);
  const message = boundText(rawMessage, maxLength);

  if (message.text.length === 0) {
    return { text: name.text, truncated: name.truncated || message.truncated };
  }

  const combined = boundText(
    name.text.length > 0 ? `${name.text}: ${message.text}` : message.text,
    maxLength
  );

  return {
    text: combined.text,
    truncated: name.truncated || message.truncated || combined.truncated,
  };
}

/** Clip text to a non-negative length, reporting whether truncation happened. */
export function boundText(value: string, maxLength: number) {
  const limit = Number.isFinite(maxLength)
    ? Math.max(0, Math.floor(maxLength))
    : value.length;

  if (value.length <= limit) {
    return { text: value, truncated: false };
  }

  return { text: value.slice(0, limit), truncated: true };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
function sanitizeMessageDetailed(message: unknown, maxStringLength?: number) {
  const limit = resolveTextLimit(maxStringLength);
  const scanLimit = limit + 1;
  const raw = safeText(message, scanLimit);
  const rawTruncated = raw.truncated || raw.text.length > limit;
  const lines = raw.text
    .replaceAll(/\bfile:\/\/[^\s)'"]*/g, "<path>")
    .replaceAll(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s)'"]*/g, "<path>")
    .replaceAll(
      /\/(?:Users|home|root|private|tmp|var|opt|workspace|srv|mnt|Volumes)\/[^\s)'"]*/g,
      "<path>"
    )
    .replaceAll(/\bnode:[\w/.-]+/g, "<node>")
    .replaceAll(/\binternal\/[\w/.-]+/g, "<engine>")
    .replaceAll(/cj-engine/gi, "<engine>")
    .replaceAll(/\bquickjs\w*/gi, "<engine>")
    .split(/\r?\n/)
    .filter((line) => !STACK_LINE_PATTERN.test(line))
    .join("\n");
  const bounded = boundText(lines, limit);

  return {
    text: bounded.text,
    truncated: rawTruncated || bounded.truncated,
  };
}

/** 去除运行时错误消息 / 堆栈中的宿主痕迹。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export function sanitizeMessage(message: unknown, maxStringLength?: number) {
  return sanitizeMessageDetailed(message, maxStringLength).text;
}

/** Sanitize and bound a thrown description using the runtime string limit. */
export function boundThrownDescription(
  description: ThrownDescription,
  maxStringLength: number | undefined
) {
  const name = sanitizeMessageDetailed(
    description.name ?? "Error",
    maxStringLength
  );
  const message = sanitizeMessageDetailed(
    description.message ?? "",
    maxStringLength
  );
  const code =
    description.code === null || description.code === undefined
      ? null
      : sanitizeMessageDetailed(description.code, maxStringLength);

  return {
    description: {
      name: name.text || "Error",
      message: message.text,
      code: code?.text ?? null,
    },
    truncated: name.truncated || message.truncated || Boolean(code?.truncated),
  };
}

type DescribeThrown = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
  error: unknown
) => ThrownDescription;

/** 归一化任意抛出值，并区分原始值、错误对象与数组。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export const describeThrown: DescribeThrown = (error) => {
  if (error === null) {
    return { name: "Throw:null", message: "null", code: null };
  }

  if (isThrownPrimitive(error)) {
    return {
      name: `Throw:${typeof error}`,
      message: formatThrownPrimitive(error),
      code: null,
    };
  }

  if (!isObjectLike(error)) {
    return { name: "Throw:object", message: "", code: null };
  }

  if (types.isProxy(error)) {
    return { name: "Throw:object", message: "", code: null };
  }

  if (typeof error === "function") {
    return { name: "Throw:function", message: "", code: null };
  }

  if (Array.isArray(error)) {
    const length = lookupDataProperty(error, "length");
    const count =
      typeof length.value === "number" && Number.isFinite(length.value)
        ? Math.floor(length.value)
        : 0;

    return { name: "Throw:array", message: `length=${count}`, code: null };
  }

  if (types.isNativeError(error)) {
    const nameLookup = lookupDataProperty(error, "name");
    const messageLookup = lookupDataProperty(error, "message");
    const codeLookup = lookupDataProperty(error, "code");
    const name =
      typeof nameLookup.value === "string" && nameLookup.value.length > 0
        ? nameLookup.value
        : "Error";
    const message =
      typeof messageLookup.value === "string" ? messageLookup.value : "";
    const code =
      typeof codeLookup.value === "string"
        ? codeLookup.value
        : typeof codeLookup.value === "number"
          ? String(codeLookup.value)
          : null;

    return { name, message, code };
  }

  return {
    name: "Throw:object",
    message: describeThrownObject(error),
    code: null,
  };
};

/** 判断 vm 是否因执行超时而中断。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export function isVmTimeout(error: unknown) {
  if (
    !isObjectLike(error) ||
    types.isProxy(error) ||
    !types.isNativeError(error)
  ) {
    return false;
  }

  return (
    lookupDataProperty(error, "code").value === "ERR_SCRIPT_EXECUTION_TIMEOUT"
  );
}

/** 统一构造失败结果。 */
export function buildFailure(
  name: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
  message: unknown,
  options: FailureOptions = {}
) {
  const limit = options.maxStringLength;
  const nameDetails = sanitizeMessageDetailed(name || "SandboxError", limit);
  const messageDetails = sanitizeMessageDetailed(message, limit);
  const codeDetails =
    typeof options.code === "string"
      ? sanitizeMessageDetailed(options.code, limit)
      : null;
  const errorName = nameDetails.text || "SandboxError";
  const errorMessage = messageDetails.text;
  const errorCode = codeDetails?.text ?? null;
  const truncatedByLength =
    nameDetails.truncated ||
    messageDetails.truncated ||
    Boolean(codeDetails?.truncated);

  const failure: SandboxFailure = {
    ok: false,
    value: undefined,
    // 引擎拒绝执行时没有观测到任何行为；只有显式 truncated 才 fail closed。
    truncated: Boolean(options.truncated) || truncatedByLength,
    logs: [],
    droppedLogs: 0,
    error: {
      name: errorName,
      message: errorMessage,
      code: errorCode,
    },
    timedOut: Boolean(options.timedOut),
    durationMs: options.durationMs ?? 0,
    sourceHash: options.sourceHash ?? null,
  };

  return failure;
}

function isThrownPrimitive(value: unknown): value is ThrownPrimitive {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    typeof value === "symbol"
  );
}

function formatThrownPrimitive(value: ThrownPrimitive) {
  if (typeof value === "string") {
    return value;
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

  if (typeof value === "bigint") {
    return formatBoundedBigInt(value, undefined, "n");
  }

  if (typeof value === "symbol") {
    return `Symbol(${value.description ?? ""})`;
  }

  if (value === undefined) {
    return "undefined";
  }

  return String(value);
}

/**
 * 读取非 Error 抛出对象的 `name` / `message` 数据属性（不触发 getter）。
 * 只作为类型之外的补充，未知属性不在观测范围内。
 */
// oxlint-disable-next-line anti-slop/no-object-parameters -- external guest values are parsed at this boundary
function describeThrownObject(target: object) {
  const parts: string[] = [];
  const name = ownDataString(target, "name");
  const message = ownDataString(target, "message");

  if (name !== null) {
    parts.push(`name=${name}`);
  }

  if (message !== null) {
    parts.push(`message=${message}`);
  }

  return parts.join(";");
}
