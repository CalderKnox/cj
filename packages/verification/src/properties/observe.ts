/* oxlint-disable anti-slop/no-unknown-parameters -- guest observations cross the vm realm boundary as arbitrary values */

import vm from "node:vm";

import {
  canonicalValueText,
  mapOwnProperties,
  safeStringify,
} from "./errors.js";

/** 显式调用程序后的可观察结果。 */
export type ProgramObservation =
  | { readonly status: "unserializable" }
  | { readonly status: "value"; readonly value: string }
  | {
      readonly status: "throw";
      readonly errorName: string;
      readonly errorMessage: string;
    };

function readField(value: unknown, key: string | number) {
  if (typeof value !== "object" || value === null) {
    return { ok: false as const, value: undefined };
  }

  try {
    return { ok: true as const, value: Reflect.get(value, key) };
  } catch {
    return { ok: false as const, value: undefined };
  }
}

function objectTag(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return "";
  }

  try {
    return Object.prototype.toString.call(value);
  } catch {
    return "";
  }
}

function describeOwnEntries(value: unknown, seen: Set<object>) {
  if (typeof value !== "object" || value === null) {
    return "";
  }

  const keys = Object.keys(value).sort();

  return keys
    .map((key) => {
      const entry = readField(value, key);

      return `${JSON.stringify(key)}:${
        entry.ok ? describeValue(entry.value, seen) : "[throws]"
      }`;
    })
    .join(",");
}

function mapEntriesOf(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  try {
    return Map.prototype.entries.call(value);
  } catch {
    return null;
  }
}

function setValuesOf(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  try {
    return Set.prototype.values.call(value);
  } catch {
    return null;
  }
}

function describeSpecialObject(value: unknown, tag: string, seen: Set<object>) {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  const object = value;

  if (tag === "[object Date]") {
    try {
      const time: number = Date.prototype.getTime.call(object);

      return Number.isNaN(time) ? "date:invalid" : `date:${String(time)}`;
    } catch {
      return null;
    }
  }

  if (tag === "[object RegExp]") {
    const source = readField(object, "source");
    const flags = readField(object, "flags");

    if (source.ok && flags.ok) {
      return `regexp:${String(source.value)}/${String(flags.value)}`;
    }

    return null;
  }

  if (tag === "[object Map]") {
    const entries = mapEntriesOf(object);

    if (!entries) {
      return null;
    }

    const parts: string[] = [];

    for (const [key, entry] of entries) {
      parts.push(`${describeValue(key, seen)}=>${describeValue(entry, seen)}`);
    }

    const properties = mapOwnProperties(object, (entry) =>
      describeValue(entry, seen)
    );
    return `map{${parts.join(",")}}${properties}`;
  }

  if (tag === "[object Set]") {
    const values = setValuesOf(object);

    if (!values) {
      return null;
    }

    const parts: string[] = [];

    for (const entry of values) {
      parts.push(describeValue(entry, seen));
    }

    return `set{${parts.join(",")}}`;
  }

  if (tag === "[object Number]" || tag === "[object String]") {
    try {
      if (tag === "[object Number]") {
        const primitive: number = Number.prototype.valueOf.call(object);

        return `boxed-number:${
          Object.is(primitive, -0) ? "-0" : String(primitive)
        }`;
      }

      const primitive: string = String.prototype.valueOf.call(object);

      return `boxed-string:${JSON.stringify(primitive)}`;
    } catch {
      return null;
    }
  }

  if (tag === "[object Boolean]") {
    try {
      const primitive: boolean = Boolean.prototype.valueOf.call(object);

      return `boxed-boolean:${String(primitive)}`;
    } catch {
      return null;
    }
  }

  if (tag === "[object Error]") {
    const name = readField(object, "name");
    const message = readField(object, "message");

    if (!name.ok || !message.ok) {
      return null;
    }

    return `error:${JSON.stringify(String(name.value))}:${JSON.stringify(
      String(message.value)
    )}{${describeOwnEntries(object, seen)}}`;
  }

  return null;
}

function describeValue(value: unknown, seen = new Set<object>()): string {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "number") {
    return Object.is(value, -0) ? "-0" : String(value);
  }

  if (typeof value === "boolean") {
    return String(value);
  }

  if (typeof value === "bigint") {
    return `${value.toString()}n`;
  }

  if (typeof value === "symbol") {
    return value.toString();
  }

  if (typeof value === "function") {
    return `[function ${value.name || "anonymous"}]`;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const entries: string[] = [];

      for (let index = 0; index < value.length; index++) {
        if (!(index in value)) {
          entries.push("<hole>");
          continue;
        }

        const entry = readField(value, index);

        entries.push(entry.ok ? describeValue(entry.value, seen) : "[throws]");
      }

      return `[${entries.join(",")}]`;
    }

    const tag = objectTag(value);

    if (tag.length > 0) {
      const special = describeSpecialObject(value, tag, seen);

      if (special !== null) {
        return special;
      }
    }

    return `{${describeOwnEntries(value, seen)}}`;
  } finally {
    seen.delete(value);
  }
}

function errorNameOf(error: unknown) {
  if (typeof error === "object" && error !== null) {
    const name = readField(error, "name").value;

    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }

  return "Error";
}

function errorMessageOf(error: unknown) {
  if (typeof error === "object" && error !== null) {
    const message = readField(error, "message").value;

    if (typeof message === "string") {
      return message;
    }
  }

  try {
    return String(error);
  } catch {
    return "<unprintable error>";
  }
}

/**
 * 在隔离 vm 上下文中执行程序并显式调用指定表达式。
 *
 * 结果只保留返回值（或异常名称与消息），不读取宿主状态；超时与解析
 * 失败都作为可比较的异常观测返回。
 */
export function observeProgram(
  source: string,
  callExpression: string,
  timeoutMs = 500
) {
  let value: unknown;
  try {
    const script = `(() => {\n${source}\n; return (${callExpression});\n})()`;
    const context = vm.createContext(Object.create(null));
    value = vm.runInContext(script, context, { timeout: timeoutMs });
  } catch (error) {
    return {
      status: "throw" as const,
      errorName: errorNameOf(error),
      errorMessage: errorMessageOf(error),
    };
  }
  try {
    return { status: "value" as const, value: describeValue(value) };
  } catch {
    return { status: "unserializable" as const };
  }
}

/** 比较原程序与候选程序的观测；不同则返回可观察差异。 */
export function observationDiff(
  label: string,
  original: ProgramObservation,
  candidate: ProgramObservation
) {
  if (
    original.status === "unserializable" ||
    candidate.status === "unserializable"
  ) {
    return `${label}: unable to compare observations (unserializable value)`;
  }
  let originalKey: string;
  let candidateKey: string;

  try {
    originalKey = canonicalValueText(original);
    candidateKey = canonicalValueText(candidate);
  } catch {
    return `${label}: unable to compare observations (unserializable value)`;
  }

  if (originalKey === candidateKey) {
    return null;
  }

  return `${label}: original ${safeStringify(original)} != candidate ${safeStringify(candidate)}`;
}
