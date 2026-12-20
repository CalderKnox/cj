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

function encodeOwnEntries(value: unknown, stack: Set<object>) {
  if (typeof value !== "object" || value === null) {
    return "";
  }

  const keys = Object.keys(value).sort();

  return keys
    .map(
      (key) =>
        `${JSON.stringify(key)}:${encodeCanonical(
          Reflect.get(value, key),
          stack
        )}`
    )
    .join(",");
}

/** 保留 Map 自有的可枚举数据属性，拒绝无法可靠比较的键和访问器。 */
export function mapOwnProperties(
  object: unknown,
  encode: (entry: unknown) => string
) {
  if (typeof object !== "object" || object === null) {
    throw new TypeError("Expected a Map object");
  }
  const keys: string[] = [];
  for (const key of Reflect.ownKeys(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor?.enumerable) continue;
    if (typeof key !== "string" || !("value" in descriptor)) {
      throw new TypeError("Unsupported enumerable Map property");
    }
    keys.push(key);
  }
  if (keys.length === 0) return "";
  const fields = keys
    .sort()
    .map((key) => `${JSON.stringify(key)}:${encode(Reflect.get(object, key))}`);
  return `{${fields.join(",")}}`;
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

function encodeSpecialObject(value: unknown, tag: string, stack: Set<object>) {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  const object = value;

  if (tag === "[object Map]") {
    const entries = mapEntriesOf(object);

    if (!entries) {
      return null;
    }

    const parts: string[] = [];

    for (const [key, entry] of entries) {
      parts.push(
        `${encodeCanonical(key, stack)}=>${encodeCanonical(entry, stack)}`
      );
    }

    const properties = mapOwnProperties(object, (entry) =>
      encodeCanonical(entry, stack)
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
      parts.push(encodeCanonical(entry, stack));
    }

    return `set{${parts.join(",")}}`;
  }

  if (
    tag === "[object Number]" ||
    tag === "[object String]" ||
    tag === "[object Boolean]"
  ) {
    try {
      if (tag === "[object Number]") {
        const primitive: number = Number.prototype.valueOf.call(object);

        return `boxed-number:${canonicalNumber(primitive)}`;
      }

      if (tag === "[object String]") {
        const primitive: string = String.prototype.valueOf.call(object);

        return `boxed-string:${JSON.stringify(primitive)}`;
      }

      const primitive: boolean = Boolean.prototype.valueOf.call(object);

      return `boxed-boolean:${String(primitive)}`;
    } catch {
      return null;
    }
  }

  if (tag === "[object Error]") {
    let name: unknown;
    let message: unknown;

    try {
      name = Reflect.get(object, "name");
      message = Reflect.get(object, "message");
    } catch {
      return null;
    }

    return `error:${encodeCanonical(name, stack)}:${encodeCanonical(
      message,
      stack
    )}{${encodeOwnEntries(object, stack)}}`;
  }

  return null;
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

    const special = encodeSpecialObject(object, tag, stack);

    if (special !== null) {
      return special;
    }

    return `object${tag}{${encodeOwnEntries(object, stack)}}`;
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
