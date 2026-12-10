import type { JsonObject, JsonSerializable } from "../../hash.js";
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
}

/** 探针执行时可见的完整配置。 */
export interface ProbeConfig extends JsonObject {
  readonly seed: number;
  readonly profile: string;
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
