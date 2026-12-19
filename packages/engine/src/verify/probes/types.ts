import type { JsonObject, JsonSerializable } from "../../hash.js";
import { describeValue } from "../../runtime/serialize.js";
import type { DecodedValue } from "../../runtime/serialize.js";

/** Guest value crossing the probe evidence boundary. */
export type ProbeValue = DecodedValue;

/** 探针可见的时钟配置。 */
export interface ProbeClockConfig extends JsonObject {
  readonly mode?: string;
  readonly startEpochMs?: number;
  readonly performanceOriginMs?: number;
  readonly timezoneOffsetMinutes: number;
  readonly timezoneId: string;
  readonly timezoneName: string;
}

/** 探针可见的 document 配置。 */
export interface ProbeDocumentConfig extends JsonObject {
  readonly readyState: string;
  readonly title: string;
  readonly characterSet: string;
}

/** 探针可见的 screen 配置。 */
export interface ProbeScreenConfig extends JsonObject {
  readonly devicePixelRatio: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly width: number;
  readonly height: number;
  readonly availWidth: number;
  readonly colorDepth: number;
  readonly orientation: { readonly type: string };
}

/** 探针可见的 location 配置。 */
export interface ProbeLocationConfig extends JsonObject {
  readonly protocol: string;
  readonly href: string;
  readonly origin: string;
}

/** 探针可见的 navigator 配置。 */
export interface ProbeNavigatorConfig extends JsonObject {
  readonly userAgent: string;
  readonly platform: string;
  readonly language: string;
  readonly languages: readonly string[];
  readonly hardwareConcurrency: number;
  readonly productSub?: string;
  readonly plugins?: readonly string[];
}

/** 探针执行时可见的完整配置。 */
export interface ProbeConfig extends JsonObject {
  readonly seed: number;
  readonly profile: string;
  readonly locale?: string;
  readonly clock: ProbeClockConfig;
  readonly document: ProbeDocumentConfig;
  readonly screen: ProbeScreenConfig;
  readonly location: ProbeLocationConfig;
  readonly navigator: ProbeNavigatorConfig;
}

/** 探针的一步：代码与可选的虚拟时钟推进。 */
export interface ProbeStep {
  readonly code: string;
  readonly advanceMs?: number;
}

/** 传给探针检查函数的观测上下文。 */
export interface ProbeContext {
  readonly config: ProbeConfig;
  readonly runtime: string;
  readonly values: readonly ProbeValue[];
  readonly logs: readonly JsonSerializable[];
  readonly last: { readonly value: ProbeValue };
}

/** 一条可执行的 V&V 探针。 */
export interface Probe {
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly code?: string;
  readonly steps?: readonly ProbeStep[];
  readonly expected?: string;
  check: (value: ProbeValue, context: ProbeContext) => boolean;
}

/** Narrow a guest value to a plain JSON object. */
export function isRecord(
  value: ProbeValue
): value is Readonly<Record<string, ProbeValue>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

function isSpecialValue(value: ProbeValue) {
  return (
    value instanceof Map || value instanceof Set || ArrayBuffer.isView(value)
  );
}

function containsSpecialValue(value: ProbeValue, seen: Set<object>): boolean {
  if (isSpecialValue(value)) {
    return true;
  }

  if (value === null || typeof value !== "object") {
    return false;
  }

  if (seen.has(value)) {
    return false;
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (containsSpecialValue(value[index], seen)) {
          return true;
        }
      }
      return false;
    }

    if (isRecord(value)) {
      for (const key of Object.keys(value)) {
        if (containsSpecialValue(value[key], seen)) {
          return true;
        }
      }
    }

    return false;
  } finally {
    seen.delete(value);
  }
}

function renderSpecialMap(value: Map<DecodedValue, DecodedValue>) {
  const entries: string[] = [];

  for (const [key, item] of value) {
    entries.push(`${describeProbeValue(key)} => ${describeProbeValue(item)}`);
  }

  return `Map(${entries.join(", ")})`;
}

function renderSpecialSet(value: Set<DecodedValue>) {
  const items: string[] = [];

  for (const item of value) {
    items.push(describeProbeValue(item));
  }

  return `Set(${items.join(", ")})`;
}

function renderTypedArray(value: ProbeValue & ArrayBufferView) {
  if (value instanceof DataView) {
    const bytes: string[] = [];

    for (let index = 0; index < value.byteLength; index++) {
      bytes.push(String(value.getUint8(index)));
    }

    return `DataView([${bytes.join(", ")}])`;
  }

  const tag = Object.prototype.toString.call(value).slice(8, -1);
  const items: string[] = [];

  for (const key of Object.keys(value)) {
    const element = Reflect.get(value, key);

    if (typeof element === "number" || typeof element === "bigint") {
      items.push(describeValue(element));
    }
  }

  return `${tag}([${items.join(", ")}])`;
}

function renderSpecialValue(value: ProbeValue, seen: Set<object>): string {
  if (value === null || typeof value !== "object") {
    return describeValue(value);
  }

  if (isSpecialValue(value)) {
    if (value instanceof Map) {
      return renderSpecialMap(value);
    }
    if (value instanceof Set) {
      return renderSpecialSet(value);
    }
    // SAFETY: isSpecialValue() established that value is an ArrayBuffer view.
    return renderTypedArray(value as ProbeValue & ArrayBufferView);
  }

  if (value instanceof Date || value instanceof RegExp) {
    return describeValue(value);
  }

  if (seen.has(value)) {
    return "[Circular]";
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let index = 0; index < value.length; index++) {
        const item = value[index];
        parts.push(
          index in value && item !== undefined
            ? renderSpecialValue(item, seen)
            : "null"
        );
      }
      return `[${parts.join(",")}]`;
    }

    if (isRecord(value)) {
      const parts: string[] = [];
      for (const key of Object.keys(value)) {
        const item = value[key];
        if (item === undefined) {
          continue;
        }
        parts.push(`${JSON.stringify(key)}:${renderSpecialValue(item, seen)}`);
      }
      return `{${parts.join(",")}}`;
    }

    return describeValue(value);
  } finally {
    seen.delete(value);
  }
}

/**
 * Extend the host value description with stable Map / Set / typed-array
 * content so probe evidence hashes and `actual` strings do not collapse them.
 */
export function describeProbeValue(value: ProbeValue) {
  if (!containsSpecialValue(value, new Set())) {
    return describeValue(value);
  }

  return renderSpecialValue(value, new Set());
}
