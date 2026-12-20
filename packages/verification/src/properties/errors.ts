/* oxlint-disable max-classes-per-file, anti-slop/no-unknown-parameters, jsdoc-js/require-jsdoc -- property runner exposes structured failure types and serializes arbitrary generated counterexamples verbatim */

import type { PropertyFailureReport } from "./harness.js";

function canonicalNumber(value: number) {
  if (Number.isNaN(value)) {
    return "number:NaN";
  }

  if (value === Number.POSITIVE_INFINITY) {
    return "number:Infinity";
  }

  if (value === Number.NEGATIVE_INFINITY) {
    return "number:-Infinity";
  }

  if (Object.is(value, -0)) {
    return "number:-0";
  }

  return `number:${String(value)}`;
}

function encodeCanonical(value: unknown, stack: Set<object>): string {
  if (value === undefined) {
    return "undefined";
  }

  if (value === null) {
    return "null";
  }

  if (typeof value === "number") {
    return canonicalNumber(value);
  }

  if (typeof value === "string") {
    return `string:${JSON.stringify(value)}`;
  }

  if (typeof value === "boolean") {
    return `boolean:${String(value)}`;
  }

  if (typeof value === "bigint") {
    return `bigint:${value.toString()}n`;
  }

  if (typeof value === "symbol") {
    return `symbol:${value.toString()}`;
  }

  if (typeof value === "function") {
    return `function:${String(value)}`;
  }

  // SAFETY: undefined/null and primitive types returned above; remaining value is an object and all later reads validate its shape or fail closed.
  const object = value as object;

  if (stack.has(object)) {
    return "circular";
  }

  stack.add(object);

  try {
    if (Array.isArray(object)) {
      const parts: string[] = [];

      for (let index = 0; index < object.length; index++) {
        parts.push(
          index in object
            ? encodeCanonical(Reflect.get(object, index), stack)
            : "hole"
        );
      }

      return `array[${parts.join(",")}]`;
    }

    const tag = Object.prototype.toString.call(object);

    if (tag === "[object Date]") {
      const time = Date.prototype.getTime.call(object);

      return Number.isNaN(time) ? "date:invalid" : `date:${String(time)}`;
    }

    if (tag === "[object RegExp]") {
      const source = Reflect.get(object, "source");
      const flags = Reflect.get(object, "flags");

      return `regexp:${String(source)}/${String(flags)}`;
    }

    const keys = Object.keys(object).sort();

    return `object${tag}{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${encodeCanonical(
            Reflect.get(object, key),
            stack
          )}`
      )
      .join(",")}}`;
  } finally {
    stack.delete(object);
  }
}

/**
 * 生成类型敏感、可比较的规范文本（区分 undefined / null / 稀疏数组）。
 * 与报告展示用的 `safeStringify` 分离，观察比较不以可读文本是否相同为准。
 */
export function canonicalValueText(value: unknown) {
  return encodeCanonical(value, new Set());
}

/** 将任意值稳定序列化为报告文本；无法序列化时返回可读回退。 */
export function safeStringify(value: unknown) {
  try {
    const serialized = JSON.stringify(value, (_key, nested: unknown) => {
      if (typeof nested === "bigint") {
        return `${nested.toString()}n`;
      }

      if (typeof nested === "number") {
        if (Number.isNaN(nested)) {
          return "NaN";
        }

        if (!Number.isFinite(nested)) {
          return nested > 0 ? "Infinity" : "-Infinity";
        }

        if (Object.is(nested, -0)) {
          return "-0";
        }
      }

      return nested;
    });

    if (serialized === undefined) {
      return String(value);
    }

    return serialized;
  } catch (error) {
    void error;

    try {
      return String(value);
    } catch {
      return "<unserializable>";
    }
  }
}

/** 单样本超出资源预算时抛出；由性质运行器显式报告。 */
export class PropertyBudgetExceededError extends Error {
  readonly timeoutMs: number;
  readonly label: string;
  readonly input: unknown;

  constructor(label: string, timeoutMs: number, input: unknown) {
    super(
      `sample exceeded ${String(timeoutMs)}ms budget for ${label}: ${safeStringify(input)}`
    );
    this.name = "PropertyBudgetExceededError";
    this.timeoutMs = timeoutMs;
    this.label = label;
    this.input = input;
  }
}

/** 性质被外部 AbortSignal 中止时抛出；由性质运行器显式报告为 interrupted。 */
export class PropertyAbortedError extends Error {
  readonly label: string;
  readonly input: unknown;

  constructor(label: string, input: unknown) {
    super(`property ${label} aborted: ${safeStringify(input)}`);
    this.name = "PropertyAbortedError";
    this.label = label;
    this.input = input;
  }
}

/** 性质失败时携带结构化报告抛出。 */
export class PropertyFailureError<T> extends Error {
  readonly report: PropertyFailureReport<T>;

  constructor(report: PropertyFailureReport<T>) {
    super(
      `property ${JSON.stringify(report.property)} failed (${report.kind})\n${safeStringify(report)}\nobservable diff: ${report.difference}`
    );
    this.name = "PropertyFailureError";
    this.report = report;
  }
}
