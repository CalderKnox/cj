import type { NodePath } from "@babel/traverse";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import type { LiteralData } from "./literal-data.js";
import { getStaticPropertyKey, isReadUse } from "./literal-lookup.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";

const HAS_OWN = Object.hasOwn;
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/** 原型上是否存在可被数组空洞读取继承的数字下标属性。 */
export function hasArrayIndexPrototypeTaint(
  taint: { readonly prototypeTainted?: ReadonlySet<string> } | null | undefined
) {
  for (const key of taint?.prototypeTainted ?? []) {
    if (ARRAY_INDEX.test(key)) {
      return true;
    }
  }

  return false;
}

/** 结果数组之后的静态成员链。 */
export interface ResultChain {
  readonly outermost: NodePath;
  readonly keys: string[];
}

/**
 * 结果数组后面的静态成员链；没有继续读取（数组整体暴露）时返回 null。
 *
 */
export function collectResultChain(callPath: NodePath) {
  let current: NodePath = callPath;
  let outermost: NodePath = callPath;
  const keys: string[] = [];

  while (true) {
    const parent = current.parentPath;

    if (parent?.isMemberExpression() && parent.node.object === current.node) {
      const key = getStaticPropertyKey(parent.node);

      if (key == null) {
        return null;
      }

      keys.push(key);
      current = parent;
      outermost = parent;
      continue;
    }

    break;
  }

  const chain: ResultChain = { outermost, keys };

  return keys.length > 0 ? chain : null;
}

/**
 * 沿宿主值逐级读取静态成员链，终点必须是原始值。
 *
 * 数组支持 `length` 与规范数字下标；普通对象要求自有属性；字符串 /
 * 数字等原始值上继续读取则拒绝（原型读取不可保守证明）。对象 / 数组 /
 * 函数终点返回失败：它们的身份与后续 mutation 可观测，不能替换成字面量。
 *
 *   `allowObject` 为 true 时允许终点是对象 / 数组（仅在调用方会立即消费它、
 *   不暴露身份时使用，例如作为 `JSON.stringify` 的实参）。
 */
export type StaticPathReadResult = { ok: true; value: unknown } | { ok: false };

/** 沿静态键链读取宿主值，并在终点仍暴露身份时失败关闭。 */
export function readStaticPath(
  value: LiteralData,
  keys: readonly string[],
  options: { allowObject?: boolean } = {}
) {
  let current = value;

  for (const key of keys) {
    if (current === null || current === undefined) {
      return { ok: false };
    }

    if (Array.isArray(current)) {
      if (key === "length") {
        current = current.length;
        continue;
      }

      const index = arrayIndex(key);

      if (
        index == null ||
        index >= current.length ||
        !HAS_OWN(current, String(index))
      ) {
        return { ok: false };
      }

      current = current[index];
      continue;
    }

    if (typeof current === "object") {
      if (!HAS_OWN(current, key)) {
        return { ok: false };
      }

      current = Reflect.get(current, key);
      continue;
    }

    return { ok: false };
  }

  if (
    !options.allowObject &&
    current !== null &&
    (typeof current === "object" || typeof current === "function")
  ) {
    return { ok: false };
  }

  return { ok: true, value: current };
}

function arrayIndex(key: string) {
  if (!ARRAY_INDEX.test(key)) {
    return null;
  }

  const index = Number(key);

  return Number.isSafeInteger(index) ? index : null;
}

/** 只替换只读、原始值终点，避免引入指令序言。 */
export function replaceStaticProjection(
  callPath: NodePath,
  value: LiteralData
) {
  const chain = collectResultChain(callPath);

  if (!chain || !isReadUse(chain.outermost)) {
    return;
  }

  const resolved = readStaticPath(value, chain.keys);

  if (!resolved.ok || !isLiteralValue(resolved.value)) {
    return;
  }

  const replacement = toLiteralNode(resolved.value);

  if (!replacement) {
    return;
  }

  if (!canReplaceWithStringLiteral(chain.outermost, replacement)) {
    return;
  }

  chain.outermost.replaceWith(replacement);
}

function isLiteralValue(value: unknown): value is LiteralValue {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  );
}
