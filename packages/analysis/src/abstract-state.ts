import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { UNKNOWN, constantValue, joinValues, valuesEqual } from "./lattice.js";
import type { AbstractValue } from "./lattice.js";
import type { BindingTable } from "./op-symbol.js";

/**
 * 抽象解释的抽象状态层。
 *
 * 状态是 `Map<bindingKey, AbstractValue>`；内部额外用一个 `REACHABLE`
 * 符号键区分“可达但没有绑定信息”和“该点不可达”。符号键只在模块内部
 * 参与 join / 相等判定，导出前会被剥离，因此对外仍是纯绑定映射。
 */

/** 内部状态里的可达性标记，不对外暴露。 */
export const REACHABLE = Symbol("abstract.reachable");

/** 抽象状态以稳定绑定 key 与内部可达性标记索引。 */
export type AbstractState = Map<string | symbol, AbstractValue>;

/** 创建程序入口状态：标记可达且不含绑定信息。 */
export function createEntryState() {
  const state: AbstractState = new Map();
  state.set(REACHABLE, constantValue(true));

  return state;
}

/** 创建不可达（bottom）状态。 */
export function createBottomState() {
  const state: AbstractState = new Map();
  state.set(REACHABLE, constantValue(false));

  return state;
}

/** 状态是否代表不可达。 */
export function isBottomState(
  state: ReadonlyMap<string | symbol, AbstractValue> | null | undefined
) {
  const marker = state?.get?.(REACHABLE);

  return marker?.kind === "constant" && marker.value === false;
}

function isReachableState(
  state: ReadonlyMap<string | symbol, AbstractValue> | null | undefined
) {
  const marker = state?.get?.(REACHABLE);

  return marker?.kind === "constant" ? marker.value === true : true;
}

/** 浅拷贝状态 Map。 */
export function cloneState(state: ReadonlyMap<string | symbol, AbstractValue>) {
  return new Map(state);
}

/** 合并两个状态：绑定键取并集，同键按格 join。 */
export function joinStates(left: AbstractState, right: AbstractState) {
  if (left === right) {
    return left;
  }

  const leftReachable = isReachableState(left);
  const rightReachable = isReachableState(right);

  if (!leftReachable && !rightReachable) {
    return createBottomState();
  }

  if (!leftReachable) {
    return right;
  }

  if (!rightReachable) {
    return left;
  }

  const keys = new Set<string>();

  for (const key of left.keys()) {
    if (typeof key === "string") {
      keys.add(key);
    }
  }

  for (const key of right.keys()) {
    if (typeof key === "string") {
      keys.add(key);
    }
  }

  const next: AbstractState = new Map();
  next.set(REACHABLE, constantValue(true));

  for (const key of [...keys].sort()) {
    const a = left.get(key) ?? UNKNOWN;
    const b = right.get(key) ?? UNKNOWN;
    next.set(key, joinValues(a, b));
  }

  return next;
}

/** 按绑定键与抽象值判断两个状态是否等价。 */
export function sameState(
  left: AbstractState | null | undefined,
  right: AbstractState | null | undefined
) {
  if (left === right) {
    return true;
  }

  if (!left || !right) {
    return false;
  }

  const leftReachable = isReachableState(left);

  if (leftReachable !== isReachableState(right)) {
    return false;
  }

  if (!leftReachable) {
    return true;
  }

  const leftKeys = [...left.keys()].filter((key) => typeof key === "string");
  const rightKeys = [...right.keys()].filter((key) => typeof key === "string");

  if (leftKeys.length !== rightKeys.length) {
    return false;
  }

  for (const key of leftKeys) {
    if (
      !right.has(key) ||
      !valuesEqual(left.get(key) ?? UNKNOWN, right.get(key) ?? UNKNOWN)
    ) {
      return false;
    }
  }

  return true;
}

/** 剥离内部标记，得到只含绑定 key 的稳定状态。 */
export function exportState(
  state: ReadonlyMap<string | symbol, AbstractValue> | null | undefined
) {
  const out = new Map<string, AbstractValue>();

  if (!state) {
    return out;
  }

  const keys = [...state.keys()]
    .filter((key) => typeof key === "string")
    .sort();

  for (const key of keys) {
    const value = state.get(key);

    if (value) {
      out.set(key, value);
    }
  }

  return out;
}

/** 读取键对应的抽象值；缺失时返回 UNKNOWN。 */
export function lookupRaw(
  state: ReadonlyMap<string | symbol, AbstractValue>,
  key: string | symbol
) {
  return state.get(key) ?? UNKNOWN;
}

/** 并行作废全部绑定（用于 eval / with / 装饰器等失败关闭边界）。 */
export function degradeAllBindings(state: AbstractState) {
  const next = cloneState(state);

  for (const key of next.keys()) {
    if (typeof key === "string") {
      next.set(key, UNKNOWN);
    }
  }

  return next;
}

/** 循环节点多次访问后把非常量区间 / 字符串前缀退化为 unknown。 */
export function widenState(state: AbstractState) {
  const next = cloneState(state);

  for (const [key, value] of next) {
    if (typeof key !== "string") {
      continue;
    }

    if (value.kind === "interval" || value.kind === "string") {
      next.set(key, UNKNOWN);
    }
  }

  return next;
}

// ---------------------------------------------------------------------------
// 绑定与作用域
// ---------------------------------------------------------------------------

/** 基于作用域绑定生成“标识符 → 绑定 key”的解析器。 */
export function makeResolver(
  path: NodePath<t.Node> | null | undefined,
  table: BindingTable
) {
  return (identifier: t.Node | null | undefined) => {
    if (!identifier || identifier.type !== "Identifier") {
      return null;
    }

    const binding = path?.scope.getBinding(identifier.name) ?? null;

    return table.keyOf(binding, identifier.name);
  };
}

/** 解析名字在当前作用域中的绑定 key。 */
export function bindingKeyFor(
  path: NodePath<t.Node> | null | undefined,
  name: string,
  table: BindingTable
) {
  const binding = path?.scope.getBinding(name) ?? null;

  return table.keyOf(binding, name);
}

/** 为节点构造抽象求值上下文（作用域解析与 key 查找）。 */
export function nodeContext(
  node: { readonly path?: NodePath<t.Node> | null } | null | undefined,
  table: BindingTable,
  options?: {
    readonly capturedKeys?: ReadonlySet<string> | null;
    readonly resolveKey?: (identifier: t.Identifier) => string | null;
  }
) {
  const path = node?.path ?? null;

  return {
    table,
    options,
    path,
    capturedKeys: options?.capturedKeys ?? null,
    resolveKey: makeResolver(path, table),
    keyFor: (name: string) => bindingKeyFor(path, name, table),
  };
}

/** 解析标识符对应的状态 key，优先使用调用方的 resolveKey。 */
export function resolveIdentifierKey(
  identifier: t.Identifier,
  state: ReadonlyMap<string | symbol, AbstractValue> | null | undefined,
  options?: {
    readonly resolveKey?: (identifier: t.Identifier) => string | null;
  }
) {
  if (typeof options?.resolveKey === "function") {
    const key = options.resolveKey(identifier);

    if (key != null) {
      return key;
    }
  }

  const { name } = identifier;

  if (state?.has?.(`global:${name}`)) {
    return `global:${name}`;
  }

  if (state?.has?.(name)) {
    return name;
  }

  return null;
}

/** 从状态中读取标识符的抽象值；未知时返回 UNKNOWN。 */
export function lookupIdentifier(
  identifier: t.Identifier,
  state: ReadonlyMap<string | symbol, AbstractValue> | null | undefined,
  options?: {
    readonly resolveKey?: (identifier: t.Identifier) => string | null;
  }
) {
  const key = resolveIdentifierKey(identifier, state, options);

  if (key == null || !state?.has?.(key)) {
    return UNKNOWN;
  }

  return state.get(key) ?? UNKNOWN;
}

/** 收集解构模式中绑定的所有标识符名。 */
export function collectPatternIdentifiers(
  pattern: t.Node | null | undefined,
  target: string[] = []
): string[] {
  if (!pattern) {
    return target;
  }

  switch (pattern.type) {
    case "Identifier": {
      target.push(pattern.name);
      break;
    }

    case "AssignmentPattern": {
      collectPatternIdentifiers(pattern.left, target);
      break;
    }

    case "RestElement": {
      collectPatternIdentifiers(pattern.argument, target);
      break;
    }

    case "ArrayPattern": {
      for (const element of pattern.elements) {
        collectPatternIdentifiers(element, target);
      }
      break;
    }

    case "ObjectPattern": {
      for (const property of pattern.properties) {
        if (property.type === "RestElement") {
          collectPatternIdentifiers(property.argument, target);
        } else {
          collectPatternIdentifiers(property.value, target);
        }
      }

      break;
    }

    default: {
      break;
    }
  }

  return target;
}
