/* oxlint-disable max-classes-per-file, anti-slop/no-unknown-parameters, jsdoc-js/require-jsdoc -- property runner exposes structured failure types and serializes arbitrary generated counterexamples verbatim */

import type { PropertyFailureReport } from "./harness.js";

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
