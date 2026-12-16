import { types } from "node:util";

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
function safeText(value: unknown) {
  if (typeof value === "string") {
    return value;
  }

  if (value === null || value === undefined) {
    return "";
  }

  const kind = typeof value;

  if (
    kind === "number" ||
    kind === "bigint" ||
    kind === "boolean" ||
    kind === "symbol"
  ) {
    return String(value);
  }

  if (!isObjectLike(value) || types.isProxy(value)) {
    return "";
  }

  const nameLookup = lookupDataProperty(value, "name");
  const messageLookup = lookupDataProperty(value, "message");
  const name = typeof nameLookup.value === "string" ? nameLookup.value : "";
  const message =
    typeof messageLookup.value === "string" ? messageLookup.value : "";

  if (message.length === 0) {
    return name;
  }

  return name.length > 0 ? `${name}: ${message}` : message;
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

/** 去除运行时错误消息 / 堆栈中的宿主痕迹。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- throw values are parsed at this boundary
export function sanitizeMessage(message: unknown, maxStringLength?: number) {
  const lines = safeText(message)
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

  if (maxStringLength === undefined) {
    return lines;
  }

  return boundText(lines, maxStringLength).text;
}

/** Sanitize and bound a thrown description using the runtime string limit. */
export function boundThrownDescription(
  description: ThrownDescription,
  maxStringLength: number | undefined
) {
  const rawName = sanitizeMessage(description.name ?? "Error") || "Error";
  const rawMessage = sanitizeMessage(description.message ?? "");
  const rawCode =
    description.code === null || description.code === undefined
      ? null
      : sanitizeMessage(description.code);

  if (maxStringLength === undefined) {
    return {
      description: { name: rawName, message: rawMessage, code: rawCode },
      truncated: false,
    };
  }

  const name = boundText(rawName, maxStringLength);
  const message = boundText(rawMessage, maxStringLength);
  const code =
    rawCode === null
      ? { text: null, truncated: false }
      : boundCode(rawCode, maxStringLength);

  return {
    description: {
      name: name.text || "Error",
      message: message.text,
      code: code.text,
    },
    truncated: name.truncated || message.truncated || code.truncated,
  };
}

function boundCode(value: string, maxLength: number) {
  const bounded = boundText(value, maxLength);

  return { text: bounded.text, truncated: bounded.truncated };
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
  const rawName = sanitizeMessage(name || "SandboxError") || "SandboxError";
  const rawMessage = sanitizeMessage(message);
  const rawCode =
    typeof options.code === "string" ? sanitizeMessage(options.code) : null;
  const limit = options.maxStringLength;

  let errorName = rawName;
  let errorMessage = rawMessage;
  let errorCode = rawCode;
  let truncatedByLength = false;

  if (limit !== undefined) {
    const boundedName = boundText(rawName, limit);
    const boundedMessage = boundText(rawMessage, limit);
    const boundedCode = rawCode === null ? null : boundText(rawCode, limit);

    errorName = boundedName.text || "SandboxError";
    errorMessage = boundedMessage.text;
    errorCode = boundedCode?.text ?? null;
    truncatedByLength =
      boundedName.truncated ||
      boundedMessage.truncated ||
      (boundedCode?.truncated ?? false);
  }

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
    return `${value}n`;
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
