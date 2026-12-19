/* oxlint-disable anti-slop/no-unknown-parameters -- guest observations cross the vm realm boundary as arbitrary values */

import vm from "node:vm";

import { safeStringify } from "./errors.js";

/** 显式调用程序后的可观察结果。 */
export type ProgramObservation =
  | { readonly status: "value"; readonly value: string }
  | {
      readonly status: "throw";
      readonly errorName: string;
      readonly errorMessage: string;
    };

function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return typeof value === "bigint" ? `${value.toString()}n` : String(value);
  }

  if (typeof value === "symbol") {
    return value.toString();
  }

  if (typeof value === "function") {
    return `[function ${value.name || "anonymous"}]`;
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => describeValue(entry)).join(",")}]`;
  }

  const entries = Object.keys(value)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${describeValue(Reflect.get(value, key))}`
    );

  return `{${entries.join(",")}}`;
}

function errorNameOf(error: unknown) {
  if (typeof error === "object" && error !== null) {
    const name = Reflect.get(error, "name");

    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }

  return "Error";
}

function errorMessageOf(error: unknown) {
  if (typeof error === "object" && error !== null) {
    const message = Reflect.get(error, "message");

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
  try {
    const script = `(() => {\n${source}\n; return (${callExpression});\n})()`;
    const context = vm.createContext(Object.create(null));
    const value = vm.runInContext(script, context, { timeout: timeoutMs });

    return {
      status: "value" as const,
      value: describeValue(value),
    };
  } catch (error) {
    return {
      status: "throw" as const,
      errorName: errorNameOf(error),
      errorMessage: errorMessageOf(error),
    };
  }
}

/** 比较原程序与候选程序的观测；不同则返回可观察差异。 */
export function observationDiff(
  label: string,
  original: ProgramObservation,
  candidate: ProgramObservation
) {
  const originalText = safeStringify(original);
  const candidateText = safeStringify(candidate);

  return originalText === candidateText
    ? null
    : `${label}: original ${originalText} != candidate ${candidateText}`;
}
