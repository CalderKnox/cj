import { boundText, formatBoundedBigInt } from "./result.js";
import { DECODE_NODE_BYTES, resolveLimits } from "./serialize-limits.js";
import type { DecodeLimits } from "./serialize-limits.js";
import type { DecodedValue } from "./serialize.js";

const DESCRIBE_TRUNCATED_MARKER = "<truncated>";

const DESCRIBE_BUDGET_EXCEEDED = Symbol("describeBudgetExceeded");

function createJsonReplacer(
  maxStringLength: number,
  limits: ReturnType<typeof resolveLimits>
) {
  let nodes = 0;
  let stringChars = 0;
  let bytes = 0;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON replacer receives arbitrary decoded values
  return function replaceValue(key: string, item: unknown) {
    stringChars += key.length;
    bytes += key.length * 2;

    if (typeof item === "string") {
      stringChars += item.length;
      bytes += item.length * 2;
    }

    if (typeof item === "bigint") {
      return formatBoundedBigInt(item, maxStringLength, "n");
    }

    if (item !== null && typeof item === "object") {
      nodes += 1;
      bytes += DECODE_NODE_BYTES;
      const width = Array.isArray(item)
        ? item.length
        : Object.keys(item).length;

      if (width > limits.maxResultEntries) {
        throw DESCRIBE_BUDGET_EXCEEDED;
      }
    }

    if (
      nodes > limits.maxNodes ||
      stringChars > limits.maxStringChars ||
      bytes > limits.maxBytes
    ) {
      throw DESCRIBE_BUDGET_EXCEEDED;
    }

    return item;
  };
}

/** 把序列化结果转成稳定的可比较 JSON。 */
export function describeValue(
  value: DecodedValue,
  limits: Partial<DecodeLimits> = {}
) {
  let resolved: ReturnType<typeof resolveLimits>;

  try {
    resolved = resolveLimits(limits);
  } catch {
    return DESCRIBE_TRUNCATED_MARKER;
  }

  if (value === undefined) {
    return "undefined";
  }

  if (typeof value === "bigint") {
    return formatBoundedBigInt(value, resolved.maxStringLength, "n");
  }

  if (typeof value === "symbol") {
    return boundText(
      `Symbol(${value.description ?? ""})`,
      resolved.maxStringLength
    ).text;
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

  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? "Date(Invalid)"
      : `Date(${value.toISOString()})`;
  }

  if (value instanceof RegExp) {
    return `RegExp(${value.source}/${value.flags})`;
  }

  if (value instanceof Map) {
    return `Map(${value.size})`;
  }

  if (value instanceof Set) {
    return `Set(${value.size})`;
  }

  try {
    const serialized = JSON.stringify(
      value,
      createJsonReplacer(resolved.maxStringLength, resolved)
    );

    return serialized ?? safeFallback(value, resolved.maxStringLength);
  } catch (error) {
    return error === DESCRIBE_BUDGET_EXCEEDED
      ? DESCRIBE_TRUNCATED_MARKER
      : safeFallback(value, resolved.maxStringLength);
  }
}

function safeFallback(value: DecodedValue, maxStringLength: number) {
  if (Array.isArray(value)) {
    return `Array(${value.length})`;
  }

  if (value !== null && typeof value === "object") {
    const descriptor = Object.getOwnPropertyDescriptor(value, "$type");
    const tag =
      descriptor && "value" in descriptor ? descriptor.value : undefined;

    return typeof tag === "string" ? `{ $type: "${tag}" }` : "[object Object]";
  }

  if (typeof value === "bigint") {
    return formatBoundedBigInt(value, maxStringLength, "n");
  }

  return boundText(String(value), maxStringLength).text;
}
