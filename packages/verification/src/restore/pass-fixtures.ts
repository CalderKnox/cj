import type { InputOptions, PluginObject } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import type { DecisionEntry, DecisionLog } from "@cj/restore/model/decision.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import type { rebuildBundle } from "@cj/restore/rebuild.js";
import { expect } from "vitest";

/** 要求夹具至少包含一个条目。 */
export function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one item");
  }

  return first;
}

/** 读取指定位置的夹具条目。 */
export function nthOf<T>(items: readonly T[], index: number) {
  const value = items[index];

  if (value === undefined) {
    throw new Error(`expected item at index ${index}`);
  }

  return value;
}

/** 要求夹具至少包含一个条目。 */
export function firstDecision<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one decision");
  }

  return first;
}

/** 适配 Babel 8 插件对象与 PluginItem 声明。 */
export function asPluginItem(plugin: { name?: string; visitor?: unknown }) {
  // SAFETY: Babel accepts plugin objects at runtime; the published
  // `PluginItem` union simply omits `PluginObject` in Babel 8.
  return () => plugin as PluginObject;
}

/** 读取裁决条目的数值范围。 */
export function spanOf(entry: DecisionEntry) {
  const { start, end } = entry;

  if (start === null || end === null) {
    throw new Error("expected a numeric decision span");
  }

  const span: readonly [number, number] = [start, end];

  return span;
}

/** 获取 pass 的裁决记录。 */
export function decisions(stats: TransformStats) {
  return stats.decisions.entries;
}

/** 投影供比较的裁决字段。 */
export function describeDecision(entry: DecisionEntry) {
  return {
    anchorId: entry.anchorId,
    verdict: entry.verdict,
    check: entry.check,
    code: entry.code,
  };
}

/** 读取重建结果的非枚举裁决日志。 */
export function decisionLogOf(result: ReturnType<typeof rebuildBundle>) {
  // SAFETY: rebuildBundle attaches a non-enumerable `decisionLog` at runtime.
  return (
    result as ReturnType<typeof rebuildBundle> & { decisionLog: DecisionLog }
  ).decisionLog;
}

type DecisionValue =
  | DecisionEntry
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly DecisionValue[]
  | { readonly [key: string]: DecisionValue };

/** 取得 Babel 转换输出。 */
export function transformCode(code: string, options: InputOptions) {
  const result = transformSync(code, options);

  if (result === null || typeof result.code !== "string") {
    throw new Error("babel transform produced no code");
  }

  return result.code;
}

/** 裁决必须是纯数据：不得包含 AST 节点、NodePath 或 statements 数组。 */
export function assertPureDecision(
  value: DecisionValue,
  extraFields: readonly string[] = [],
  path = "decision"
) {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertPureDecision(item, extraFields, `${path}[${index}]`)
    );

    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  for (const forbidden of [
    "type",
    "node",
    "parentPath",
    "statements",
    ...extraFields,
  ]) {
    expect(
      Object.hasOwn(value, forbidden),
      `${path} must not contain AST/NodePath field ${forbidden}`
    ).toBe(false);
  }

  for (const [key, child] of Object.entries(value)) {
    assertPureDecision(child, extraFields, `${path}.${key}`);
  }
}
