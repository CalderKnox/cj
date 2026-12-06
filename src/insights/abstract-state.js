import { UNKNOWN, constantValue, joinValues, valuesEqual } from "./lattice.js";

/**
 * 抽象解释的抽象状态层。
 *
 * 状态是 `Map<bindingKey, AbstractValue>`；内部额外用一个 `REACHABLE`
 * 符号键区分“可达但没有绑定信息”和“该点不可达”。符号键只在模块内部
 * 参与 join / 相等判定，导出前会被剥离，因此对外仍是纯绑定映射。
 */

/** 内部状态里的可达性标记，不对外暴露。 */
export const REACHABLE = Symbol("abstract.reachable");

export function createEntryState() {
  const state = new Map();
  state.set(REACHABLE, constantValue(true));

  return state;
}

export function createBottomState() {
  const state = new Map();
  state.set(REACHABLE, constantValue(false));

  return state;
}

export function isBottomState(state) {
  const marker = state?.get?.(REACHABLE);

  return marker?.kind === "constant" && marker.value === false;
}

function isReachableState(state) {
  const marker = state?.get?.(REACHABLE);

  return marker?.kind === "constant" ? marker.value === true : true;
}

export function cloneState(state) {
  return new Map(state);
}

export function joinStates(left, right) {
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

  const keys = new Set();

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

  const next = new Map();
  next.set(REACHABLE, constantValue(true));

  for (const key of [...keys].sort()) {
    const a = left.has(key) ? left.get(key) : UNKNOWN;
    const b = right.has(key) ? right.get(key) : UNKNOWN;
    next.set(key, joinValues(a, b));
  }

  return next;
}

export function sameState(left, right) {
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
    if (!right.has(key) || !valuesEqual(left.get(key), right.get(key))) {
      return false;
    }
  }

  return true;
}

/** 剥离内部标记，得到只含绑定 key 的稳定状态。 */
export function exportState(state) {
  const out = new Map();

  if (!state) {
    return out;
  }

  const keys = [...state.keys()]
    .filter((key) => typeof key === "string")
    .sort();

  for (const key of keys) {
    out.set(key, state.get(key));
  }

  return out;
}

export function lookupRaw(state, key) {
  return state.has(key) ? state.get(key) : UNKNOWN;
}

/** 循环节点多次访问后把非常量区间 / 字符串前缀退化为 unknown。 */
export function widenState(state) {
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

export function makeResolver(path, table) {
  return (identifier) => {
    if (!identifier || identifier.type !== "Identifier") {
      return null;
    }

    const binding = path?.scope?.getBinding?.(identifier.name) ?? null;

    return table.keyOf(binding, identifier.name);
  };
}

export function bindingKeyFor(path, name, table) {
  const binding = path?.scope?.getBinding?.(name) ?? null;

  return table.keyOf(binding, name);
}

export function nodeContext(node, table, options) {
  const path = node?.path ?? null;

  return {
    table,
    options,
    path,
    capturedKeys: options?.capturedKeys ?? null,
    resolveKey: makeResolver(path, table),
    keyFor: (name) => bindingKeyFor(path, name, table),
  };
}

export function resolveIdentifierKey(identifier, state, options) {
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

export function lookupIdentifier(identifier, state, options) {
  const key = resolveIdentifierKey(identifier, state, options);

  if (key == null || !state?.has?.(key)) {
    return UNKNOWN;
  }

  return state.get(key) ?? UNKNOWN;
}

export function collectPatternIdentifiers(pattern, target = []) {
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
